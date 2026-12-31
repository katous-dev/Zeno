import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { hash } from '@node-rs/argon2';
import type { AuditLogDto, PaginatedResponse } from '@rustfs-cloud/shared';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../../app.module';
import { signAccessToken } from '../../../common/guards/jwt-auth.guard';
import { type EnvConfig, loadEnv } from '../../../config/env';
import { DRIZZLE_DB, type DrizzleDb } from '../../../infrastructure/database/database.module';
import { auditLogs, authSessions, plans, users } from '../../../infrastructure/database/schema';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { buildFastifyAdapter, configureFastifyApp } from '../../../main';
import { AuditLogsService } from '../audit-logs.service';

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

describe('AuditLogsModule — record, cursor pagination, RBAC & token reuse audit', () => {
  let app: NestFastifyApplication;
  let db: DrizzleDb;
  let redis: RedisService;
  let auditLogsService: AuditLogsService;
  let env: EnvConfig;
  let freePlanId: string;
  let superAdminToken: string;
  let regularUserToken: string;
  const createdUserIds: string[] = [];

  async function createTestUser(role: 'user' | 'super_admin' = 'user') {
    const suffix = randomBytes(4).toString('hex');
    const passwordHash = await hash('StrongPassword123!');
    const [inserted] = await db
      .insert(users)
      .values({
        email: `audit-${suffix}@test.local`,
        passwordHash,
        fullName: `Audit Test ${suffix}`,
        role,
        status: 'active',
        planId: freePlanId,
        rustfsIamUser: `u_${suffix}`,
        bucketPrefix: `u${suffix}-`,
        iamProvisionedAt: new Date(),
      })
      .returning();

    if (!inserted) {
      throw new Error('Failed to create test user');
    }
    createdUserIds.push(inserted.id);
    return inserted;
  }

  beforeAll(async () => {
    env = loadEnv();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(buildFastifyAdapter());
    await configureFastifyApp(app, env);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    db = moduleRef.get<DrizzleDb>(DRIZZLE_DB);
    redis = moduleRef.get<RedisService>(RedisService);
    auditLogsService = moduleRef.get<AuditLogsService>(AuditLogsService);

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

    const freePlan = await db.query.plans.findFirst({
      where: eq(plans.code, 'free'),
    });
    if (!freePlan) {
      throw new Error('Expected free plan to exist');
    }
    freePlanId = freePlan.id;

    const superAdmin = await createTestUser('super_admin');
    const regularUser = await createTestUser('user');

    superAdminToken = signAccessToken(
      {
        userId: superAdmin.id,
        email: superAdmin.email,
        role: 'super_admin',
        bucketPrefix: superAdmin.bucketPrefix,
      },
      env.JWT_ACCESS_SECRET,
    );

    regularUserToken = signAccessToken(
      {
        userId: regularUser.id,
        email: regularUser.email,
        role: 'user',
        bucketPrefix: regularUser.bucketPrefix,
      },
      env.JWT_ACCESS_SECRET,
    );
  });

  afterAll(async () => {
    if (db && createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        await redis.del(`jwt:bl:${uid}`);
      }
      await db.delete(auditLogs).where(inArray(auditLogs.targetUserId, createdUserIds));
      await db.delete(auditLogs).where(inArray(auditLogs.actorUserId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    if (app) {
      await app.close();
    }
  });

  it('inserts 3 logs, returns newest first with stringified bigint ids, and paginates strictly older rows (id < BigInt(cursor)) with no duplicates', async () => {
    const tenant = await createTestUser('user');

    await auditLogsService.record({
      actorUserId: tenant.id,
      targetUserId: tenant.id,
      action: 'bucket.created',
      resourceType: 'bucket',
      resourceId: 'bkt-1',
      metadata: { seq: 1 },
      ipAddress: '203.0.113.1',
      userAgent: 'AuditSpec/1.0',
    });
    await auditLogsService.record({
      actorUserId: tenant.id,
      targetUserId: tenant.id,
      action: 'bucket.quota_updated',
      resourceType: 'bucket',
      resourceId: 'bkt-1',
      metadata: { seq: 2 },
      ipAddress: '::ffff:203.0.113.2',
      userAgent: 'AuditSpec/1.0',
    });
    await auditLogsService.record({
      actorUserId: tenant.id,
      targetUserId: tenant.id,
      action: 'bucket.deleted',
      resourceType: 'bucket',
      resourceId: 'bkt-1',
      metadata: { seq: 3 },
      ipAddress: '203.0.113.3',
      userAgent: 'AuditSpec/1.0',
    });

    // Page 1 (limit=2) -> newest 2 items (seq 3, seq 2) + nextCursor === seq 2's id
    const page1Res = await app.inject({
      method: 'GET',
      url: `/api/admin/audit-logs?limit=2&targetUserId=${tenant.id}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json() as PaginatedResponse<AuditLogDto>;
    expect(page1.data).toHaveLength(2);

    const [first, second] = page1.data;
    if (!first || !second) {
      throw new Error('Expected 2 audit log entries on page 1');
    }

    expect(typeof first.id).toBe('string');
    expect(typeof second.id).toBe('string');
    expect(first.action).toBe('bucket.deleted');
    expect(first.metadata).toEqual({ seq: 3 });
    expect(second.action).toBe('bucket.quota_updated');
    expect(second.metadata).toEqual({ seq: 2 });
    expect(second.ipAddress).toBe('203.0.113.2');
    expect(BigInt(first.id) > BigInt(second.id)).toBe(true);
    expect(page1.nextCursor).toBe(second.id);

    // Page 2 (cursor = page1.nextCursor, limit=2) -> strictly older rows (id < BigInt(cursor)), no duplicates, nextCursor === null
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/admin/audit-logs?cursor=${page1.nextCursor}&limit=2&targetUserId=${tenant.id}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = page2Res.json() as PaginatedResponse<AuditLogDto>;
    expect(page2.data).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();

    const [third] = page2.data;
    if (!third) {
      throw new Error('Expected 1 audit log entry on page 2');
    }
    expect(typeof third.id).toBe('string');
    expect(third.action).toBe('bucket.created');
    expect(third.metadata).toEqual({ seq: 1 });
    expect(BigInt(third.id) < BigInt(page1.nextCursor as string)).toBe(true);

    const allIds = [...page1.data.map((d) => d.id), ...page2.data.map((d) => d.id)];
    expect(new Set(allIds).size).toBe(3);
  });

  it('filters by action and targetUserId, enforces super_admin RBAC, and rejects malformed cursors with 400 VALIDATION_ERROR', async () => {
    const tenantA = await createTestUser('user');
    const tenantB = await createTestUser('user');

    await auditLogsService.record({
      actorUserId: tenantA.id,
      targetUserId: tenantA.id,
      action: 'access_key.created',
      resourceType: 'access_key',
      resourceId: 'ak-1',
    });
    await auditLogsService.record({
      actorUserId: tenantB.id,
      targetUserId: tenantB.id,
      action: 'access_key.revoked',
      resourceType: 'access_key',
      resourceId: 'ak-2',
    });

    // Filter by action + targetUserId
    const filteredRes = await app.inject({
      method: 'GET',
      url: `/api/admin/audit-logs?action=access_key.created&targetUserId=${tenantA.id}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(filteredRes.statusCode).toBe(200);
    const filtered = filteredRes.json() as PaginatedResponse<AuditLogDto>;
    expect(filtered.data).toHaveLength(1);
    expect(filtered.data[0]?.action).toBe('access_key.created');
    expect(filtered.data[0]?.targetUserId).toBe(tenantA.id);
    expect(filtered.nextCursor).toBeNull();

    // Unauthenticated -> 401 UNAUTHORIZED
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs',
    });
    expect(unauthRes.statusCode).toBe(401);
    expect(unauthRes.json().error.code).toBe('UNAUTHORIZED');

    // Regular user -> 403 FORBIDDEN
    const forbiddenRes = await app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs',
      headers: { authorization: `Bearer ${regularUserToken}` },
    });
    expect(forbiddenRes.statusCode).toBe(403);
    expect(forbiddenRes.json().error.code).toBe('FORBIDDEN');

    // Invalid cursors -> 400 VALIDATION_ERROR
    for (const badCursor of ['abc', '-5', '0', '12.34', '99999999999999999999999', '']) {
      const badRes = await app.inject({
        method: 'GET',
        url: `/api/admin/audit-logs?cursor=${encodeURIComponent(badCursor)}`,
        headers: { authorization: `Bearer ${superAdminToken}` },
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json().error.code).toBe('VALIDATION_ERROR');
    }

    // Invalid limit / targetUserId -> 400 VALIDATION_ERROR
    const badLimitRes = await app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs?limit=0',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(badLimitRes.statusCode).toBe(400);
    expect(badLimitRes.json().error.code).toBe('VALIDATION_ERROR');

    const badUuidRes = await app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs?targetUserId=not-a-uuid',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(badUuidRes.statusCode).toBe(400);
    expect(badUuidRes.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('records auth.token_reuse_detected in audit_logs when a revoked refresh token is replayed outside the 5s grace window or from another IP', async () => {
    const victim = await createTestUser('user');
    const legitIp = '203.0.113.50';
    const attackerIp = '198.51.100.99';
    const userAgent = 'Mozilla/5.0 AuditReuseSpec/1.0';

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: legitIp,
      headers: { 'user-agent': userAgent },
      payload: { email: victim.email, password: 'StrongPassword123!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const t1 = extractCookieValue(loginRes.headers['set-cookie'], 'refresh_token');
    expect(t1).toBeTruthy();

    // Rotate T1 -> T2
    const rotateRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: legitIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(rotateRes.statusCode).toBe(200);

    // Within 5s grace window from same IP & UA -> should NOT log auth.token_reuse_detected
    const graceRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: legitIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': userAgent,
      },
    });
    expect(graceRes.statusCode).toBe(200);

    const beforeAttackRes = await app.inject({
      method: 'GET',
      url: `/api/admin/audit-logs?action=auth.token_reuse_detected&targetUserId=${victim.id}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(beforeAttackRes.statusCode).toBe(200);
    expect((beforeAttackRes.json() as PaginatedResponse<AuditLogDto>).data).toHaveLength(0);

    // Replay T1 from attacker IP -> 401 TOKEN_REUSE_DETECTED + audit log written
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      remoteAddress: attackerIp,
      headers: {
        origin: env.APP_URL,
        cookie: `refresh_token=${t1}`,
        'user-agent': 'AttackerCurl/8.0',
      },
    });
    expect(reuseRes.statusCode).toBe(401);
    expect(reuseRes.json().error.code).toBe('TOKEN_REUSE_DETECTED');

    const t1Session = await db.query.authSessions.findFirst({
      where: eq(authSessions.refreshTokenHash, sha256Hex(t1)),
    });
    expect(t1Session).toBeDefined();

    const afterAttackRes = await app.inject({
      method: 'GET',
      url: `/api/admin/audit-logs?action=auth.token_reuse_detected&targetUserId=${victim.id}`,
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(afterAttackRes.statusCode).toBe(200);
    const afterAttack = afterAttackRes.json() as PaginatedResponse<AuditLogDto>;
    expect(afterAttack.data).toHaveLength(1);

    const reuseLog = afterAttack.data[0];
    expect(reuseLog).toMatchObject({
      actorUserId: victim.id,
      targetUserId: victim.id,
      action: 'auth.token_reuse_detected',
      resourceType: 'auth_session',
      resourceId: t1Session?.id,
      ipAddress: attackerIp,
      userAgent: 'AttackerCurl/8.0',
    });
    expect(JSON.stringify(reuseLog)).not.toContain(t1);
  });
});
