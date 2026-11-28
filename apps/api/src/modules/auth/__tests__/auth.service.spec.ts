import 'reflect-metadata';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Controller, Get, UseGuards } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CurrentUser, JwtAuthGuard, signAccessToken } from '../../../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../../../common/guards/roles.guard';
import { ConfigModule, type EnvConfig, loadEnv } from '../../../config/env';
import {
  DRIZZLE_DB,
  DatabaseModule,
  type DrizzleDb,
} from '../../../infrastructure/database/database.module';
import {
  auditLogs,
  authSessions,
  authTokens,
  plans,
  users,
} from '../../../infrastructure/database/schema';
import { MAIL_PROVIDER, type MailProvider } from '../../../infrastructure/mail/mail.interface';
import { MailModule } from '../../../infrastructure/mail/mail.module';
import { ResendMailProvider } from '../../../infrastructure/mail/resend-mail.provider';
import { RedisModule } from '../../../infrastructure/redis/redis.module';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { buildTenantIamPolicy } from '../../../infrastructure/rustfs/policy-builder';
import { RustfsAdminService } from '../../../infrastructure/rustfs/rustfs-admin.client';
import { RustfsModule } from '../../../infrastructure/rustfs/rustfs.module';
import { StorageDomainError } from '../../../infrastructure/rustfs/storage.errors';
import { buildFastifyAdapter, configureFastifyApp } from '../../../main';
import { AuthModule } from '../auth.module';
import { AuthService, type AuthUser } from '../auth.service';

interface MailpitListResponse {
  messages?: Array<{
    ID: string;
    Subject: string;
    To?: Array<{ Address: string }>;
  }>;
}

interface MailpitMessageDetail {
  ID: string;
  Text?: string;
  HTML?: string;
}

@Controller('api/test-rbac')
@UseGuards(JwtAuthGuard, RolesGuard)
class RbacProbeController {
  @Get('admin-only')
  @Roles('super_admin')
  adminOnly(@CurrentUser() user: AuthUser) {
    return { userId: user.userId, role: user.role };
  }
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const header of list) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(header);
    if (match?.[1] !== undefined) {
      return decodeURIComponent(match[1]);
    }
  }
  return '';
}

function extractRawCookieHeader(
  setCookieHeader: string | string[] | undefined,
  name: string,
): string | undefined {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  return list.find((item) => item.startsWith(`${name}=`));
}

async function waitForMailpitToken(
  recipientEmail: string,
  subjectIncludes?: string,
): Promise<string> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const listRes = await fetch(
      `http://127.0.0.1:8025/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`,
    );
    if (listRes.ok) {
      const listJson = (await listRes.json()) as MailpitListResponse;
      const matching = (listJson.messages ?? []).find((msg) =>
        subjectIncludes ? msg.Subject.includes(subjectIncludes) : true,
      );
      if (matching?.ID) {
        const msgRes = await fetch(`http://127.0.0.1:8025/api/v1/message/${matching.ID}`);
        if (msgRes.ok) {
          const detail = (await msgRes.json()) as MailpitMessageDetail;
          const body = `${detail.Text ?? ''}\n${detail.HTML ?? ''}`;
          const tokenMatch = /token=([0-9a-f]{64})/i.exec(body);
          if (tokenMatch?.[1]) {
            return tokenMatch[1];
          }
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for Mailpit email to ${recipientEmail}`);
}

describe('AuthModule, MailModule, Guards & 5s Grace Reuse Detection', () => {
  let app: NestFastifyApplication;
  let db: DrizzleDb;
  let redis: RedisService;
  let authService: AuthService;
  let rustfsAdmin: RustfsAdminService;
  let mailProvider: MailProvider;
  let env: EnvConfig;
  const createdEmails: string[] = [];

  beforeAll(async () => {
    env = loadEnv();

    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule, DatabaseModule, RedisModule, RustfsModule, MailModule, AuthModule],
      controllers: [RbacProbeController],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(buildFastifyAdapter());
    await configureFastifyApp(app, env);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    db = moduleRef.get<DrizzleDb>(DRIZZLE_DB);
    redis = moduleRef.get<RedisService>(RedisService);
    authService = moduleRef.get<AuthService>(AuthService);
    rustfsAdmin = moduleRef.get<RustfsAdminService>(RustfsAdminService);
    mailProvider = moduleRef.get<MailProvider>(MAIL_PROVIDER);

    await db
      .insert(plans)
      .values({
        code: 'free',
        name: 'Free',
        maxStorageBytes: 5 * 1024 * 1024 * 1024,
        maxBuckets: 3,
        maxAccessKeys: 2,
        maxFileSizeBytes: 100 * 1024 * 1024,
        isActive: true,
      })
      .onConflictDoNothing({ target: plans.code });
  });

  afterAll(async () => {
    if (db && createdEmails.length > 0) {
      for (const email of createdEmails) {
        const existing = await db.query.users.findFirst({
          where: eq(users.email, email),
        });
        if (existing) {
          await redis.del(`jwt:bl:${existing.id}`, `auth:mail_rl:${email}`);
          await db.delete(auditLogs).where(eq(auditLogs.targetUserId, existing.id));
          await db.delete(users).where(eq(users.id, existing.id));
        }
      }
    }
    if (app) {
      await app.close();
    }
  });

  it('delays RustFS IAM provisioning until verifyEmail, delivers via Mailpit, and retries idempotently if iamProvisionedAt is null', async () => {
    const suffix = randomBytes(4).toString('hex');
    const rawEmail = `  Alice.${suffix}@Test.Local  `;
    const normalizedEmail = `alice.${suffix}@test.local`;
    createdEmails.push(normalizedEmail);

    const upsertSpy = vi.spyOn(rustfsAdmin, 'upsertIamUser');
    const attachSpy = vi.spyOn(rustfsAdmin, 'attachUserPolicy');

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: rawEmail,
          password: 'StrongPassword123!',
          fullName: 'Alice Tenant',
        },
      });

      expect(regRes.statusCode).toBe(201);
      const regBody = regRes.json();
      expect(regBody.user.email).toBe(normalizedEmail);
      expect(regBody.user.status).toBe('pending');
      expect(regBody.user.bucketPrefix).toMatch(/^u[0-9a-f]{8}-$/);
      expect(regBody.user.passwordHash).toBeUndefined();

      expect(upsertSpy).not.toHaveBeenCalled();
      expect(attachSpy).not.toHaveBeenCalled();

      const userBeforeVerify = await db.query.users.findFirst({
        where: eq(users.email, normalizedEmail),
      });
      expect(userBeforeVerify).toBeDefined();
      expect(userBeforeVerify?.status).toBe('pending');
      expect(userBeforeVerify?.iamProvisionedAt).toBeNull();
      expect(userBeforeVerify?.passwordHash).toContain('$argon2id$');
      expect(userBeforeVerify?.rustfsIamUser).toBe(
        `u_${userBeforeVerify?.bucketPrefix.slice(1, 9)}`,
      );

      // Unverified login must be rejected with 403 EMAIL_NOT_VERIFIED
      const earlyLoginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: normalizedEmail, password: 'StrongPassword123!' },
      });
      expect(earlyLoginRes.statusCode).toBe(403);
      expect(earlyLoginRes.json().error.code).toBe('EMAIL_NOT_VERIFIED');

      // Immediate resend-verification within 60s hits Redis rate-limit (TTL <= 60s)
      const mailRlTtl = Number(
        await redis.eval('return redis.call("TTL", KEYS[1])', 1, `auth:mail_rl:${normalizedEmail}`),
      );
      expect(mailRlTtl).toBeGreaterThan(0);
      expect(mailRlTtl).toBeLessThanOrEqual(60);

      const rateLimitedResend = await app.inject({
        method: 'POST',
        url: '/api/auth/resend-verification',
        payload: { email: normalizedEmail },
      });
      expect(rateLimitedResend.statusCode).toBe(429);
      expect(rateLimitedResend.json().error.code).toBe('RATE_LIMITED');

      // Read real verification token delivered to Mailpit over SMTP (127.0.0.1:1025)
      const rawVerifyToken = await waitForMailpitToken(normalizedEmail);
      const storedTokenRow = await db.query.authTokens.findFirst({
        where: eq(authTokens.tokenHash, sha256Hex(rawVerifyToken)),
      });
      expect(storedTokenRow).toBeDefined();
      expect(storedTokenRow?.usedAt).toBeNull();

      // Simulate transient RustFS failure on attachUserPolicy during first verifyEmail call
      upsertSpy.mockResolvedValueOnce(undefined);
      attachSpy.mockRejectedValueOnce(
        new StorageDomainError('STORAGE_UNAVAILABLE', 'Simulated RustFS timeout'),
      );

      const failedVerifyRes = await app.inject({
        method: 'POST',
        url: '/api/auth/verify-email',
        payload: { token: rawVerifyToken },
      });
      expect(failedVerifyRes.statusCode).toBe(502);
      expect(failedVerifyRes.json().error.code).toBe('STORAGE_UNAVAILABLE');

      const userAfterFailedVerify = await db.query.users.findFirst({
        where: eq(users.email, normalizedEmail),
      });
      expect(userAfterFailedVerify?.status).toBe('pending');
      expect(userAfterFailedVerify?.iamProvisionedAt).toBeNull();

      // Restore real RustFS calls (or clean spies) and retry verifyEmail idempotently with same token
      upsertSpy.mockRestore();
      attachSpy.mockRestore();

      const realUpsertSpy = vi.spyOn(rustfsAdmin, 'upsertIamUser');
      const realAttachSpy = vi.spyOn(rustfsAdmin, 'attachUserPolicy');

      const okVerifyRes = await app.inject({
        method: 'POST',
        url: '/api/auth/verify-email',
        payload: { token: rawVerifyToken },
      });
      expect(okVerifyRes.statusCode).toBe(200);

      if (!userBeforeVerify) {
        throw new Error('Expected userBeforeVerify to exist');
      }
      const iamUser = userBeforeVerify.rustfsIamUser;
      const bucketPrefix = userBeforeVerify.bucketPrefix;
      expect(realUpsertSpy).toHaveBeenCalledTimes(1);
      expect(realUpsertSpy.mock.calls[0]?.[0]).toBe(iamUser);
      expect(realUpsertSpy.mock.calls[0]?.[1]).toHaveLength(64);
      expect(realAttachSpy).toHaveBeenCalledWith(
        iamUser,
        `tenant-${iamUser}`,
        buildTenantIamPolicy(bucketPrefix),
      );

      const userAfterVerify = await db.query.users.findFirst({
        where: eq(users.email, normalizedEmail),
      });
      expect(userAfterVerify?.status).toBe('active');
      expect(userAfterVerify?.iamProvisionedAt).toBeInstanceOf(Date);

      const tokenAfterVerify = await db.query.authTokens.findFirst({
        where: eq(authTokens.tokenHash, sha256Hex(rawVerifyToken)),
      });
      expect(tokenAfterVerify?.usedAt).toBeInstanceOf(Date);

      // Replaying already-used verify_email token is rejected
      const replayVerifyRes = await app.inject({
        method: 'POST',
        url: '/api/auth/verify-email',
        payload: { token: rawVerifyToken },
      });
      expect(replayVerifyRes.statusCode).toBe(401);
      expect(replayVerifyRes.json().error.code).toBe('TOKEN_EXPIRED');

      realUpsertSpy.mockRestore();
      realAttachSpy.mockRestore();
    } finally {
      upsertSpy.mockRestore();
      attachSpy.mockRestore();
    }
  });

  it('returns only a new accessToken without rotating cookie when refresh token is reused within 5s from same IP and User-Agent', async () => {
    const suffix = randomBytes(4).toString('hex');
    const email = `grace-${suffix}@test.local`;
    createdEmails.push(email);

    await authService.register({
      email,
      password: 'StrongPassword123!',
      fullName: 'Grace User',
    });
    const verifyToken = await waitForMailpitToken(email);
    await authService.verifyEmail({ token: verifyToken });

    const clientIp = '203.0.113.10';
    const userAgent = 'Mozilla/5.0 MultiTabTest/1.0';

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: clientIp,
      headers: {
        origin: env.APP_URL,
        'user-agent': userAgent,
      },
      payload: { email, password: 'StrongPassword123!' },
    });

    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.headers['access-control-allow-origin']).toBe(env.APP_URL);
    expect(loginRes.headers['access-control-allow-credentials']).toBe('true');
    const rawCookieHeader = extractRawCookieHeader(loginRes.headers['set-cookie'], 'refresh_token');
    expect(rawCookieHeader).toContain('Path=/api/auth');
    expect(rawCookieHeader).toContain('HttpOnly');
    expect(rawCookieHeader).toContain('SameSite=Lax');

    const t1 = extractCookieValue(loginRes.headers['set-cookie'], 'refresh_token');
    expect(t1.length).toBeGreaterThanOrEqual(64);

    // Enforce OriginCsrfGuard on /api/auth/refresh
    const missingOriginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(missingOriginRes.statusCode).toBe(403);
    expect(missingOriginRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

    const wrongOriginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        origin: 'https://evil.example.com',
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(wrongOriginRes.statusCode).toBe(403);
    expect(wrongOriginRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // First refresh rotates T1 -> T2 and sets revokedAt = now() on T1
    const firstRefreshRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(firstRefreshRes.statusCode).toBe(200);
    const t2 = extractCookieValue(firstRefreshRes.headers['set-cookie'], 'refresh_token');
    expect(t2.length).toBeGreaterThanOrEqual(64);
    expect(t2).not.toBe(t1);

    // Direct service check within 5s grace window -> setCookieToken === null
    const serviceGraceResult = await authService.refresh(t1, {
      ipAddress: clientIp,
      userAgent,
    });
    expect(serviceGraceResult.accessToken).toEqual(expect.any(String));
    expect(serviceGraceResult.setCookieToken).toBeNull();

    // HTTP check within 5s grace window from same IP & UA -> no Set-Cookie header, T2 still active
    const secondRefreshRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(secondRefreshRes.statusCode).toBe(200);
    expect(secondRefreshRes.json()).toEqual({
      accessToken: expect.any(String),
    });
    expect(secondRefreshRes.headers['set-cookie']).toBeUndefined();

    const t2Row = await db.query.authSessions.findFirst({
      where: eq(authSessions.refreshTokenHash, sha256Hex(t2)),
    });
    expect(t2Row?.revokedAt).toBeNull();
  });

  it('revokes all sessions and blacklists JWT in Redis when revoked refresh token is reused after 5s or from different IP', async () => {
    const suffix = randomBytes(4).toString('hex');
    const email = `reuse-${suffix}@test.local`;
    createdEmails.push(email);

    await authService.register({
      email,
      password: 'StrongPassword123!',
      fullName: 'Reuse User',
    });
    const verifyToken = await waitForMailpitToken(email);
    await authService.verifyEmail({ token: verifyToken });

    const clientIp = '203.0.113.20';
    const attackerIp = '198.51.100.77';
    const userAgent = 'Mozilla/5.0 LegitBrowser/1.0';

    // Scenario A: Reuse within 5s from DIFFERENT IP
    const loginA = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: clientIp,
      headers: { 'user-agent': userAgent },
      payload: { email, password: 'StrongPassword123!' },
    });
    const accessTokenA = loginA.json().accessToken as string;
    const t1 = extractCookieValue(loginA.headers['set-cookie'], 'refresh_token');

    // Verify GET /api/auth/me works before reuse detection and RolesGuard blocks non-super_admin
    const meOkRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessTokenA}` },
    });
    expect(meOkRes.statusCode).toBe(200);
    expect(meOkRes.json().email).toBe(email);

    const adminForbiddenRes = await app.inject({
      method: 'GET',
      url: '/api/test-rbac/admin-only',
      headers: { authorization: `Bearer ${accessTokenA}` },
    });
    expect(adminForbiddenRes.statusCode).toBe(403);
    expect(adminForbiddenRes.json().error.code).toBe('FORBIDDEN');

    const superAdminToken = signAccessToken(
      {
        userId: randomBytes(16).toString('hex'),
        email: 'admin@rustfs.local',
        role: 'super_admin',
        bucketPrefix: 'u00000000-',
      },
      env.JWT_ACCESS_SECRET,
    );
    const adminAllowedRes = await app.inject({
      method: 'GET',
      url: '/api/test-rbac/admin-only',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(adminAllowedRes.statusCode).toBe(200);
    expect(adminAllowedRes.json().role).toBe('super_admin');

    // Legit tab rotates T1 -> T2
    const rotateRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(rotateRes.statusCode).toBe(200);
    const t2 = extractCookieValue(rotateRes.headers['set-cookie'], 'refresh_token');
    expect(t2).toBeTruthy();

    // Attacker replays T1 from different IP within 5s -> 401 TOKEN_REUSE_DETECTED
    const reuseDiffIpRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: attackerIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(reuseDiffIpRes.statusCode).toBe(401);
    expect(reuseDiffIpRes.json().error.code).toBe('TOKEN_REUSE_DETECTED');

    const userRow = await db.query.users.findFirst({
      where: eq(users.email, email),
    });
    if (!userRow) {
      throw new Error('Expected userRow to exist');
    }

    // All active sessions (including T2) must be revoked
    const remainingActive = await db.query.authSessions.findMany({
      where: and(eq(authSessions.userId, userRow.id), isNull(authSessions.revokedAt)),
    });
    expect(remainingActive).toHaveLength(0);

    // Redis JWT blacklist key must hold millisecond cutoff with ~900s TTL and block pre-cutoff JWT immediately
    const blVal = await redis.get(`jwt:bl:${userRow.id}`);
    expect(blVal).toMatch(/^\d{13,}$/);
    const blTtl = Number(
      await redis.eval('return redis.call("TTL", KEYS[1])', 1, `jwt:bl:${userRow.id}`),
    );
    expect(blTtl).toBeGreaterThan(850);
    expect(blTtl).toBeLessThanOrEqual(900);

    const meAfterReuseRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessTokenA}` },
    });
    expect(meAfterReuseRes.statusCode).toBe(401);
    expect(meAfterReuseRes.json().error.code).toBe('UNAUTHORIZED');

    // Scenario B: Immediate re-login works WITHOUT deleting jwt:bl:<userId>, then reuse AFTER 5s revokes again
    const loginB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: clientIp,
      headers: { 'user-agent': userAgent },
      payload: { email, password: 'StrongPassword123!' },
    });
    expect(loginB.statusCode).toBe(200);
    const accessTokenB = loginB.json().accessToken as string;
    const t3 = extractCookieValue(loginB.headers['set-cookie'], 'refresh_token');

    // Blacklist cutoff is still active in Redis, old token stays 401, fresh re-login token succeeds 200
    expect(await redis.get(`jwt:bl:${userRow.id}`)).toBe(blVal);
    const meWithOldTokenRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessTokenA}` },
    });
    expect(meWithOldTokenRes.statusCode).toBe(401);

    const meAfterReloginRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessTokenB}` },
    });
    expect(meAfterReloginRes.statusCode).toBe(200);
    expect(meAfterReloginRes.json().email).toBe(email);

    const rotateB = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t3}`,
        'user-agent': userAgent,
      },
    });
    expect(rotateB.statusCode).toBe(200);

    // Backdate T3's revokedAt to 6 seconds ago (> 5s grace window)
    await db
      .update(authSessions)
      .set({ revokedAt: new Date(Date.now() - 6_000) })
      .where(eq(authSessions.refreshTokenHash, sha256Hex(t3)));

    const reuseAfter5sRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: clientIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t3}`,
        'user-agent': userAgent,
      },
    });
    expect(reuseAfter5sRes.statusCode).toBe(401);
    expect(reuseAfter5sRes.json().error.code).toBe('TOKEN_REUSE_DETECTED');
    expect(await redis.get(`jwt:bl:${userRow.id}`)).toMatch(/^\d{13,}$/);

    const meWithTokenBAfterSecondReuse = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessTokenB}` },
    });
    expect(meWithTokenBAfterSecondReuse.statusCode).toBe(401);

    // Unconditional suspension markers ('1' set by AdminService.suspendTenant, or 'suspended') block even future-dated JWTs
    await redis.setEx(`jwt:bl:${userRow.id}`, 900, '1');
    const futureDatedToken = signAccessToken(
      {
        userId: userRow.id,
        email: userRow.email,
        role: userRow.role,
        bucketPrefix: userRow.bucketPrefix,
      },
      env.JWT_ACCESS_SECRET,
      Date.now() + 5_000,
    );
    const suspendedBlockRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${futureDatedToken}` },
    });
    expect(suspendedBlockRes.statusCode).toBe(401);
    expect(suspendedBlockRes.json().error.code).toBe('UNAUTHORIZED');
  });

  it('supports logout CSRF protection, forgot/reset password via Mailpit, expired JWT detection, and ResendMailProvider', async () => {
    const suffix = randomBytes(4).toString('hex');
    const email = `reset-${suffix}@test.local`;
    createdEmails.push(email);

    await authService.register({
      email,
      password: 'InitialPassword123!',
      fullName: 'Reset User',
    });
    const verifyToken = await waitForMailpitToken(email);
    await authService.verifyEmail({ token: verifyToken });
    await redis.del(`auth:mail_rl:${email}`);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.55',
      headers: {
        origin: env.APP_URL,
        'user-agent': 'LogoutTestAgent/1.0',
      },
      payload: { email, password: 'InitialPassword123!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const refreshCookie = extractCookieValue(loginRes.headers['set-cookie'], 'refresh_token');

    // Second concurrent device session should remain unaffected by Device 1's logout
    const otherDeviceLoginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.88',
      headers: {
        origin: env.APP_URL,
        'user-agent': 'SecondDeviceAgent/1.0',
      },
      payload: { email, password: 'InitialPassword123!' },
    });
    expect(otherDeviceLoginRes.statusCode).toBe(200);
    const preResetAccessToken = otherDeviceLoginRes.json().accessToken as string;
    const otherDeviceCookie = extractCookieValue(
      otherDeviceLoginRes.headers['set-cookie'],
      'refresh_token',
    );

    // Logout without Origin is blocked by OriginCsrfGuard
    const badLogoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: `refresh_token=${refreshCookie}` },
    });
    expect(badLogoutRes.statusCode).toBe(403);
    expect(badLogoutRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Valid logout deletes session and clears cookie
    const okLogoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      remoteAddress: '203.0.113.55',
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${refreshCookie}`,
        'user-agent': 'LogoutTestAgent/1.0',
      },
    });
    expect(okLogoutRes.statusCode).toBe(200);
    const clearedHeader = extractRawCookieHeader(
      okLogoutRes.headers['set-cookie'],
      'refresh_token',
    );
    expect(clearedHeader).toContain('Path=/api/auth');
    expect(clearedHeader).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);

    // Refreshing immediately (<5s) with logged-out cookie from same IP & UA must fail 401 UNAUTHORIZED
    // without minting an accessToken and without revoking other devices
    const refreshAfterLogoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: '203.0.113.55',
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${refreshCookie}`,
        'user-agent': 'LogoutTestAgent/1.0',
      },
    });
    expect(refreshAfterLogoutRes.statusCode).toBe(401);
    expect(refreshAfterLogoutRes.json().error.code).toBe('UNAUTHORIZED');

    const otherDeviceSession = await db.query.authSessions.findFirst({
      where: eq(authSessions.refreshTokenHash, sha256Hex(otherDeviceCookie)),
    });
    expect(otherDeviceSession?.revokedAt).toBeNull();

    // Forgot password -> Mailpit -> Reset password
    const forgotRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      payload: { email },
    });
    expect(forgotRes.statusCode).toBe(200);

    const resetToken = await waitForMailpitToken(email, 'Reset your RustFS Cloud Admin password');
    expect(resetToken).not.toBe(verifyToken);

    const resetSearchRes = await fetch(
      `http://127.0.0.1:8025/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`,
    );
    const resetSearchJson = (await resetSearchRes.json()) as MailpitListResponse;
    const resetMailSummary = resetSearchJson.messages?.find((m) =>
      m.Subject.includes('Reset your RustFS Cloud Admin password'),
    );
    expect(resetMailSummary?.ID).toBeDefined();
    const resetMsgDetailRes = await fetch(
      `http://127.0.0.1:8025/api/v1/message/${resetMailSummary?.ID}`,
    );
    const resetMsgDetail = (await resetMsgDetailRes.json()) as MailpitMessageDetail;
    expect(resetMsgDetail.Text).toContain('This link expires in 15 minutes.');
    expect(resetMsgDetail.HTML).toContain('This link expires in 15 minutes.');

    const resetTokenRow = await db.query.authTokens.findFirst({
      where: eq(authTokens.tokenHash, sha256Hex(resetToken)),
    });
    expect(resetTokenRow).toBeDefined();
    if (!resetTokenRow) {
      throw new Error('Expected resetTokenRow to exist');
    }
    const resetTtlMs = resetTokenRow.expiresAt.getTime() - resetTokenRow.createdAt.getTime();
    expect(resetTtlMs).toBeGreaterThan(14 * 60 * 1000);
    expect(resetTtlMs).toBeLessThanOrEqual(15 * 60 * 1000 + 2_000);

    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: {
        token: resetToken,
        newPassword: 'UpdatedPassword456!',
      },
    });
    expect(resetRes.statusCode).toBe(200);

    // Pre-reset 15m JWT must be immediately revoked upon password reset
    const preResetMeRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${preResetAccessToken}` },
    });
    expect(preResetMeRes.statusCode).toBe(401);
    expect(preResetMeRes.json().error.code).toBe('UNAUTHORIZED');

    // Old password fails, new password succeeds and its fresh JWT immediately works on /api/auth/me
    const oldLoginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'InitialPassword123!' },
    });
    expect(oldLoginRes.statusCode).toBe(401);
    expect(oldLoginRes.json().error.code).toBe('INVALID_CREDENTIALS');

    const newLoginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'UpdatedPassword456!' },
    });
    expect(newLoginRes.statusCode).toBe(200);

    const postResetMeRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${newLoginRes.json().accessToken as string}` },
    });
    expect(postResetMeRes.statusCode).toBe(200);
    expect(postResetMeRes.json().email).toBe(email);

    // Craft expired HS256 JWT and verify JwtAuthGuard rejects with 401 TOKEN_EXPIRED
    const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
      'base64url',
    );
    const payloadB64 = Buffer.from(
      JSON.stringify({
        sub: newLoginRes.json().user.id,
        email,
        role: 'user',
        bucketPrefix: newLoginRes.json().user.bucketPrefix,
        iat: Math.floor(Date.now() / 1000) - 1000,
        exp: Math.floor(Date.now() / 1000) - 10,
      }),
    ).toString('base64url');
    const sig = createHmac('sha256', env.JWT_ACCESS_SECRET)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');
    const expiredJwt = `${headerB64}.${payloadB64}.${sig}`;

    const expiredMeRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${expiredJwt}` },
    });
    expect(expiredMeRes.statusCode).toBe(401);
    expect(expiredMeRes.json().error.code).toBe('TOKEN_EXPIRED');

    // Unit-verify ResendMailProvider HTTP contract
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 're_123' }), { status: 200 }));
    try {
      const resendProvider = new ResendMailProvider({
        ...env,
        MAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_test_key',
      });
      await resendProvider.sendMail({
        to: email,
        subject: 'Test Subject',
        html: '<p>Hello</p>',
        text: 'Hello',
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.resend.com/emails',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer re_test_key',
          }),
        }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns deterministic TOKEN_EXPIRED on multi-tab refresh of expired unrevoked sessions and rolls back register on transient mail failure', async () => {
    const suffix = randomBytes(4).toString('hex');
    const retryEmail = `mailfail-${suffix}@test.local`;
    const expEmail = `expired-${suffix}@test.local`;
    createdEmails.push(retryEmail, expEmail);

    // 1. Transient mail failure during register() rolls back created user & rate-limit so retry succeeds
    const sendMailSpy = vi
      .spyOn(mailProvider, 'sendMail')
      .mockRejectedValueOnce(new Error('Simulated transient SMTP failure'));

    try {
      const failedRegRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: retryEmail,
          password: 'StrongPassword123!',
          fullName: 'Retryable Tenant',
        },
      });
      expect(failedRegRes.statusCode).toBe(500);

      const strandedUser = await db.query.users.findFirst({
        where: eq(users.email, retryEmail),
      });
      expect(strandedUser).toBeUndefined();
      expect(await redis.get(`auth:mail_rl:${retryEmail}`)).toBeNull();

      const retryRegRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: retryEmail,
          password: 'StrongPassword123!',
          fullName: 'Retryable Tenant',
        },
      });
      expect(retryRegRes.statusCode).toBe(201);
    } finally {
      sendMailSpy.mockRestore();
    }

    // 2. Multi-tab refresh of an unrevoked expired session returns TOKEN_EXPIRED repeatedly without revoking other active devices
    await authService.register({
      email: expEmail,
      password: 'StrongPassword123!',
      fullName: 'Expired Session User',
    });
    const expVerifyToken = await waitForMailpitToken(expEmail);
    await authService.verifyEmail({ token: expVerifyToken });

    const activeDeviceRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.90',
      headers: { 'user-agent': 'ActiveDesktop/1.0' },
      payload: { email: expEmail, password: 'StrongPassword123!' },
    });
    const activeDeviceCookie = extractCookieValue(
      activeDeviceRes.headers['set-cookie'],
      'refresh_token',
    );

    const expiringDeviceRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.91',
      headers: { 'user-agent': 'LaptopMultiTab/1.0' },
      payload: { email: expEmail, password: 'StrongPassword123!' },
    });
    const expiredCookie = extractCookieValue(
      expiringDeviceRes.headers['set-cookie'],
      'refresh_token',
    );

    // Expire Laptop session while keeping revokedAt === null
    await db
      .update(authSessions)
      .set({ expiresAt: new Date(Date.now() - 10_000) })
      .where(eq(authSessions.refreshTokenHash, sha256Hex(expiredCookie)));

    // Tab 1 refreshes expired session -> 401 TOKEN_EXPIRED
    const tab1ExpiredRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: '203.0.113.91',
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${expiredCookie}`,
        'user-agent': 'LaptopMultiTab/1.0',
      },
    });
    expect(tab1ExpiredRes.statusCode).toBe(401);
    expect(tab1ExpiredRes.json().error.code).toBe('TOKEN_EXPIRED');

    // Tab 2 refreshes same expired session -> still 401 TOKEN_EXPIRED (NOT TOKEN_REUSE_DETECTED)
    const tab2ExpiredRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: '203.0.113.91',
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${expiredCookie}`,
        'user-agent': 'LaptopMultiTab/1.0',
      },
    });
    expect(tab2ExpiredRes.statusCode).toBe(401);
    expect(tab2ExpiredRes.json().error.code).toBe('TOKEN_EXPIRED');

    const expUserRow = await db.query.users.findFirst({ where: eq(users.email, expEmail) });
    if (!expUserRow) {
      throw new Error('Expected expUserRow to exist');
    }
    expect(await redis.get(`jwt:bl:${expUserRow.id}`)).toBeNull();

    const activeDeviceRow = await db.query.authSessions.findFirst({
      where: eq(authSessions.refreshTokenHash, sha256Hex(activeDeviceCookie)),
    });
    expect(activeDeviceRow?.revokedAt).toBeNull();
  });

  it('enforces per-IP rate limiting on /api/auth/* and failed-login throttling per (ip, email)', async () => {
    const suffix = randomBytes(4).toString('hex');
    const targetEmail = `ratelimit-${suffix}@test.local`;
    createdEmails.push(targetEmail);

    const attackerIp = '198.51.100.201';
    const otherIp = '198.51.100.202';
    const regSpamIp = '198.51.100.203';
    const cleanupKeys = [
      `rl:auth_login_ip:${attackerIp}`,
      `rl:auth_login_ip:${otherIp}`,
      `rl:auth_register:${regSpamIp}`,
      `auth:login_fail:${attackerIp}:${targetEmail}`,
      `auth:login_fail:${otherIp}:${targetEmail}`,
    ];

    await redis.del(...cleanupKeys);

    try {
      await authService.register({
        email: targetEmail,
        password: 'StrongPassword123!',
        fullName: 'Rate Limit User',
      });
      const verifyToken = await waitForMailpitToken(targetEmail);
      await authService.verifyEmail({ token: verifyToken });

      for (let i = 0; i < 10; i++) {
        const wrongRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '127.0.0.1',
          headers: { 'x-forwarded-for': attackerIp },
          payload: { email: targetEmail, password: 'WrongPassword123!' },
        });
        expect(wrongRes.statusCode).toBe(401);
        expect(wrongRes.json().error.code).toBe('INVALID_CREDENTIALS');
      }

      // 11th attempt from attackerIp for same email -> 429 RATE_LIMITED
      const blockedLoginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': attackerIp },
        payload: { email: targetEmail, password: 'StrongPassword123!' },
      });
      expect(blockedLoginRes.statusCode).toBe(429);
      expect(blockedLoginRes.json().error.code).toBe('RATE_LIMITED');

      // Different IP still succeeds and clears its own failed counter if any
      const legitWrongOnce = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': otherIp },
        payload: { email: targetEmail, password: 'WrongPassword123!' },
      });
      expect(legitWrongOnce.statusCode).toBe(401);

      const legitSuccessRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': otherIp },
        payload: { email: targetEmail, password: 'StrongPassword123!' },
      });
      expect(legitSuccessRes.statusCode).toBe(200);
      expect(await redis.get(`auth:login_fail:${otherIp}:${targetEmail}`)).toBeNull();

      // Per-IP rate limit on /api/auth/register (15 allowed / 300s, 16th -> 429 + Retry-After)
      for (let i = 0; i < 15; i++) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          remoteAddress: '127.0.0.1',
          headers: { 'x-forwarded-for': regSpamIp },
          payload: { email: 'not-an-email', password: 'short', fullName: '' },
        });
        expect(r.statusCode).toBe(400);
      }

      const regBlockedRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': regSpamIp },
        payload: { email: 'not-an-email', password: 'short', fullName: '' },
      });
      expect(regBlockedRes.statusCode).toBe(429);
      expect(regBlockedRes.json().error.code).toBe('RATE_LIMITED');
      expect(Number(regBlockedRes.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await redis.del(...cleanupKeys);
    }
  });
});
