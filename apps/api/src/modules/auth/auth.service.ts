import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import type {
  AuthUser,
  ForgotPasswordInput,
  LoginInput,
  RegisterInput,
  ResendVerificationInput,
  ResetPasswordInput,
  VerifyEmailInput,
} from '@rustfs-cloud/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import { signAccessToken } from '../../common/guards/jwt-auth.guard';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { DRIZZLE_DB, type DrizzleDb } from '../../infrastructure/database/database.module';
import { authSessions, authTokens, plans, users } from '../../infrastructure/database/schema';
import { MAIL_PROVIDER, type MailProvider } from '../../infrastructure/mail/mail.interface';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { buildTenantIamPolicy } from '../../infrastructure/rustfs/policy-builder';
import { RustfsAdminService } from '../../infrastructure/rustfs/rustfs-admin.client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';

export type { AuthUser };

export interface ClientMeta {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface RefreshResult {
  accessToken: string;
  setCookieToken: string | null;
}

export const REFRESH_COOKIE_NAME = 'refresh_token';
export const REFRESH_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_PASSWORD_TTL_MS = 15 * 60 * 1000;
const MAIL_RATE_LIMIT_TTL_SECONDS = 60;
const LOGIN_FAIL_WINDOW_SECONDS = 15 * 60;
const LOGIN_FAIL_MAX_ATTEMPTS = 10;
const JWT_BLACKLIST_TTL_SECONDS = 15 * 60;
const REFRESH_GRACE_WINDOW_MS = 5_000;

const DUMMY_ARGON2_HASH_PROMISE = hash('timing-safe-dummy-password-placeholder');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeIp(rawIp?: string | null): string | null {
  if (!rawIp) {
    return null;
  }
  const trimmed = rawIp.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4Candidate = trimmed.slice(7);
    if (isIP(v4Candidate) === 4) {
      return v4Candidate;
    }
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

export function normalizeUserAgent(rawUa?: string | null): string | null {
  if (!rawUa) {
    return null;
  }
  const trimmed = rawUa.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1024) : null;
}

function isPgUniqueViolation(err: unknown, constraintSubstr?: string): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgErr = err as { code?: string; constraint?: string };
  if (pgErr.code !== '23505') {
    return false;
  }
  if (!constraintSubstr) {
    return true;
  }
  return typeof pgErr.constraint === 'string' && pgErr.constraint.includes(constraintSubstr);
}

@Injectable()
export class AuthService {
  private readonly appUrl: string;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(RustfsAdminService)
    private readonly rustfsAdmin: RustfsAdminService,
    @Inject(MAIL_PROVIDER) private readonly mailProvider: MailProvider,
    @Inject(ENV_CONFIG) private readonly env: EnvConfig,
    @Inject(AuditLogsService) private readonly auditLogsService: AuditLogsService,
  ) {
    this.appUrl = env.APP_URL.replace(/\/+$/, '');
  }

  async register(input: RegisterInput) {
    const email = input.email.trim().toLowerCase();

    const existing = await this.db.query.users.findFirst({
      where: eq(users.email, email),
    });
    if (existing) {
      throw new AppError('CONFLICT', 409, 'Email is already registered');
    }

    const rateLimitKey = `auth:mail_rl:${email}`;
    const allowed = await this.redis.setNxEx(rateLimitKey, MAIL_RATE_LIMIT_TTL_SECONDS, '1');
    if (!allowed) {
      throw new AppError(
        'RATE_LIMITED',
        429,
        'Please wait 60 seconds before requesting another email',
      );
    }

    let createdUser: typeof users.$inferSelect | undefined;
    try {
      const freePlan = await this.db.query.plans.findFirst({
        where: eq(plans.code, 'free'),
      });
      if (!freePlan) {
        throw new AppError('INTERNAL_ERROR', 500, 'Default free plan is not configured');
      }

      const passwordHash = await hash(input.password);
      const rawVerifyToken = randomBytes(32).toString('hex');
      const tokenHash = sha256Hex(rawVerifyToken);
      const expiresAt = new Date(Date.now() + VERIFY_EMAIL_TTL_MS);

      for (let attempt = 0; attempt < 5; attempt++) {
        const hex8 = randomBytes(4).toString('hex');
        const rustfsIamUser = `u_${hex8}`;
        const bucketPrefix = `u${hex8}-`;

        try {
          createdUser = await this.db.transaction(async (tx) => {
            const [inserted] = await tx
              .insert(users)
              .values({
                email,
                passwordHash,
                fullName: input.fullName.trim(),
                role: 'user',
                status: 'pending',
                planId: freePlan.id,
                rustfsIamUser,
                bucketPrefix,
                iamProvisionedAt: null,
              })
              .returning();

            if (!inserted) {
              throw new AppError('INTERNAL_ERROR', 500, 'Failed to create user record');
            }

            await tx.insert(authTokens).values({
              userId: inserted.id,
              type: 'verify_email',
              tokenHash,
              expiresAt,
            });

            return inserted;
          });
          break;
        } catch (err) {
          if (isPgUniqueViolation(err, 'email')) {
            throw new AppError('CONFLICT', 409, 'Email is already registered');
          }
          if (isPgUniqueViolation(err) && attempt < 4) {
            continue;
          }
          throw err;
        }
      }

      if (!createdUser) {
        throw new AppError('INTERNAL_ERROR', 500, 'Failed to allocate unique tenant identifier');
      }

      await this.sendVerificationEmail(email, createdUser.fullName, rawVerifyToken);

      return {
        user: {
          id: createdUser.id,
          email: createdUser.email,
          fullName: createdUser.fullName,
          role: createdUser.role,
          status: createdUser.status,
          bucketPrefix: createdUser.bucketPrefix,
        },
        message: 'Registration successful. Please verify your email address.',
      };
    } catch (err) {
      if (createdUser) {
        await this.db
          .delete(users)
          .where(eq(users.id, createdUser.id))
          .catch(() => undefined);
      }
      await this.redis.del(rateLimitKey).catch(() => undefined);
      throw err;
    }
  }

  async verifyEmail(input: VerifyEmailInput) {
    const tokenHash = sha256Hex(input.token.trim());
    const tokenRow = await this.db.query.authTokens.findFirst({
      where: and(eq(authTokens.tokenHash, tokenHash), eq(authTokens.type, 'verify_email')),
    });

    if (!tokenRow) {
      throw new AppError('UNAUTHORIZED', 401, 'Invalid verification token');
    }

    const now = new Date();
    if (tokenRow.usedAt !== null || tokenRow.expiresAt.getTime() <= now.getTime()) {
      throw new AppError(
        'TOKEN_EXPIRED',
        401,
        'Verification token has expired or already been used',
      );
    }

    const user = await this.db.query.users.findFirst({
      where: eq(users.id, tokenRow.userId),
    });
    if (!user) {
      throw new AppError('UNAUTHORIZED', 401, 'Invalid verification token');
    }
    if (user.status === 'suspended') {
      throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
    }

    if (!user.iamProvisionedAt) {
      const iamSecret = randomBytes(32).toString('hex');
      await this.rustfsAdmin.upsertIamUser(user.rustfsIamUser, iamSecret);
      await this.rustfsAdmin.attachUserPolicy(
        user.rustfsIamUser,
        `tenant-${user.rustfsIamUser}`,
        buildTenantIamPolicy(user.bucketPrefix),
      );
    }

    const completedAt = new Date();
    await this.db.transaction(async (tx) => {
      const [markedToken] = await tx
        .update(authTokens)
        .set({ usedAt: completedAt })
        .where(and(eq(authTokens.id, tokenRow.id), isNull(authTokens.usedAt)))
        .returning();

      if (!markedToken) {
        throw new AppError(
          'TOKEN_EXPIRED',
          401,
          'Verification token has expired or already been used',
        );
      }

      await tx
        .update(users)
        .set({
          status: 'active',
          iamProvisionedAt: user.iamProvisionedAt ?? completedAt,
          updatedAt: completedAt,
        })
        .where(eq(users.id, user.id));
    });

    return {
      verified: true,
      message: 'Email verified successfully',
    };
  }

  async resendVerification(input: ResendVerificationInput) {
    const email = input.email.trim().toLowerCase();
    const rateLimitKey = `auth:mail_rl:${email}`;
    const allowed = await this.redis.setNxEx(rateLimitKey, MAIL_RATE_LIMIT_TTL_SECONDS, '1');
    if (!allowed) {
      throw new AppError(
        'RATE_LIMITED',
        429,
        'Please wait 60 seconds before requesting another email',
      );
    }

    const user = await this.db.query.users.findFirst({
      where: eq(users.email, email),
    });

    if (!user || user.status !== 'pending') {
      return {
        message:
          'If an unverified account exists for this email, a verification link has been sent.',
      };
    }

    const rawVerifyToken = randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(rawVerifyToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + VERIFY_EMAIL_TTL_MS);

    try {
      await this.db.transaction(async (tx) => {
        await tx
          .update(authTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(authTokens.userId, user.id),
              eq(authTokens.type, 'verify_email'),
              isNull(authTokens.usedAt),
            ),
          );

        await tx.insert(authTokens).values({
          userId: user.id,
          type: 'verify_email',
          tokenHash,
          expiresAt,
        });
      });

      await this.sendVerificationEmail(email, user.fullName, rawVerifyToken);
    } catch (err) {
      await this.redis.del(rateLimitKey).catch(() => undefined);
      throw err;
    }

    return {
      message: 'If an unverified account exists for this email, a verification link has been sent.',
    };
  }

  async login(input: LoginInput, meta: ClientMeta) {
    const email = input.email.trim().toLowerCase();
    const normalizedIp = normalizeIp(meta.ipAddress);
    const loginFailKey = `auth:login_fail:${normalizedIp ?? 'unknown'}:${email}`;
    const rawFailCount = await this.redis.get(loginFailKey);
    if (rawFailCount !== null && Number(rawFailCount) >= LOGIN_FAIL_MAX_ATTEMPTS) {
      throw new AppError(
        'RATE_LIMITED',
        429,
        'Too many failed sign-in attempts. Please try again later.',
      );
    }

    const user = await this.db.query.users.findFirst({
      where: eq(users.email, email),
    });

    if (!user) {
      const dummyHash = await DUMMY_ARGON2_HASH_PROMISE;
      await verify(dummyHash, input.password).catch(() => false);
      await this.redis.incrementRateLimit(loginFailKey, LOGIN_FAIL_WINDOW_SECONDS);
      throw new AppError('INVALID_CREDENTIALS', 401, 'Invalid email or password');
    }

    const passwordValid = await verify(user.passwordHash, input.password).catch(() => false);
    if (!passwordValid) {
      await this.redis.incrementRateLimit(loginFailKey, LOGIN_FAIL_WINDOW_SECONDS);
      throw new AppError('INVALID_CREDENTIALS', 401, 'Invalid email or password');
    }

    await this.redis.del(loginFailKey);

    if (user.status === 'pending') {
      throw new AppError(
        'EMAIL_NOT_VERIFIED',
        403,
        'Please verify your email address before signing in',
      );
    }

    if (user.status === 'suspended') {
      throw new AppError('ACCOUNT_SUSPENDED', 403, 'Your account has been suspended');
    }

    const rawRefreshToken = randomBytes(32).toString('hex');
    const refreshTokenHash = sha256Hex(rawRefreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_SESSION_TTL_SECONDS * 1000);

    await this.db.insert(authSessions).values({
      userId: user.id,
      refreshTokenHash,
      ipAddress: normalizeIp(meta.ipAddress),
      userAgent: normalizeUserAgent(meta.userAgent),
      expiresAt,
    });

    const authUser: AuthUser = {
      userId: user.id,
      email: user.email,
      role: user.role,
      bucketPrefix: user.bucketPrefix,
    };
    const issuedAtMs = await this.nextPostCutoffMs(user.id);
    const accessToken = signAccessToken(authUser, this.env.JWT_ACCESS_SECRET, issuedAtMs);

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        status: user.status,
        bucketPrefix: user.bucketPrefix,
      },
    };
  }

  async refresh(rawRefreshToken: string | undefined, meta: ClientMeta): Promise<RefreshResult> {
    if (!rawRefreshToken || !rawRefreshToken.trim()) {
      throw new AppError('UNAUTHORIZED', 401, 'Missing refresh token');
    }

    const tokenHash = sha256Hex(rawRefreshToken.trim());
    const session = await this.db.query.authSessions.findFirst({
      where: eq(authSessions.refreshTokenHash, tokenHash),
    });

    if (!session) {
      throw new AppError('UNAUTHORIZED', 401, 'Invalid refresh token');
    }

    const currentIp = normalizeIp(meta.ipAddress);
    const currentUa = normalizeUserAgent(meta.userAgent);

    if (session.revokedAt !== null) {
      return this.handleRevokedSessionReuse(session, currentIp, currentUa);
    }

    const now = new Date();
    if (session.expiresAt.getTime() <= now.getTime()) {
      throw new AppError('TOKEN_EXPIRED', 401, 'Refresh token has expired');
    }

    const user = await this.requireActiveSessionUser(session.userId);
    const issuedAtMs = await this.nextPostCutoffMs(user.id);
    const rotatedAt = new Date(issuedAtMs);
    const newRawRefreshToken = randomBytes(32).toString('hex');
    const newRefreshTokenHash = sha256Hex(newRawRefreshToken);
    const newExpiresAt = new Date(issuedAtMs + REFRESH_SESSION_TTL_SECONDS * 1000);

    const rotated = await this.db.transaction(async (tx) => {
      const [revokedRow] = await tx
        .update(authSessions)
        .set({ revokedAt: rotatedAt })
        .where(and(eq(authSessions.id, session.id), isNull(authSessions.revokedAt)))
        .returning();

      if (!revokedRow) {
        return false;
      }

      await tx.insert(authSessions).values({
        userId: user.id,
        refreshTokenHash: newRefreshTokenHash,
        ipAddress: currentIp,
        userAgent: currentUa,
        expiresAt: newExpiresAt,
      });

      return true;
    });

    if (!rotated) {
      const latestSession = await this.db.query.authSessions.findFirst({
        where: eq(authSessions.id, session.id),
      });
      if (latestSession && latestSession.revokedAt !== null) {
        return this.handleRevokedSessionReuse(latestSession, currentIp, currentUa);
      }
      throw new AppError('UNAUTHORIZED', 401, 'Session state changed concurrently');
    }

    const accessToken = signAccessToken(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        bucketPrefix: user.bucketPrefix,
      },
      this.env.JWT_ACCESS_SECRET,
      issuedAtMs,
    );

    return {
      accessToken,
      setCookieToken: newRawRefreshToken,
    };
  }

  private async handleRevokedSessionReuse(
    session: typeof authSessions.$inferSelect,
    currentIp: string | null,
    currentUa: string | null,
  ): Promise<RefreshResult> {
    const nowMs = Date.now();
    const revokedMs = session.revokedAt ? session.revokedAt.getTime() : 0;
    const withinGraceWindow = revokedMs >= nowMs - REFRESH_GRACE_WINDOW_MS;
    const sameIp = session.ipAddress === currentIp;
    const sameUa = session.userAgent === currentUa;
    const notExpired = session.expiresAt.getTime() > nowMs;

    if (withinGraceWindow && sameIp && sameUa && notExpired) {
      const blValue = await this.redis.get(`jwt:bl:${session.userId}`);
      let graceIssueMs = nowMs;
      if (blValue !== null) {
        if (blValue === '1' || blValue === 'suspended' || !/^\d{13,}$/.test(blValue)) {
          throw new AppError('UNAUTHORIZED', 401, 'Session has been revoked');
        }
        const cutoffMs = Number(blValue);
        if (revokedMs <= cutoffMs) {
          throw new AppError('UNAUTHORIZED', 401, 'Session has been revoked');
        }
        if (cutoffMs >= 1_000_000_000_000) {
          graceIssueMs = Math.max(nowMs, cutoffMs + 1);
        }
      }

      const user = await this.requireActiveSessionUser(session.userId);
      const accessToken = signAccessToken(
        {
          userId: user.id,
          email: user.email,
          role: user.role,
          bucketPrefix: user.bucketPrefix,
        },
        this.env.JWT_ACCESS_SECRET,
        graceIssueMs,
      );

      return {
        accessToken,
        setCookieToken: null,
      };
    }

    await this.db
      .update(authSessions)
      .set({ revokedAt: new Date(nowMs) })
      .where(and(eq(authSessions.userId, session.userId), isNull(authSessions.revokedAt)));

    await this.setJwtRevocationCutoff(session.userId, nowMs);

    await this.auditLogsService.record({
      actorUserId: session.userId,
      targetUserId: session.userId,
      action: 'auth.token_reuse_detected',
      resourceType: 'auth_session',
      resourceId: session.id,
      metadata: {
        sessionIpAddress: session.ipAddress,
        revokedAt: session.revokedAt?.toISOString() ?? null,
      },
      ipAddress: currentIp ?? undefined,
      userAgent: currentUa ?? undefined,
    });

    throw new AppError(
      'TOKEN_REUSE_DETECTED',
      401,
      'Refresh token reuse detected. All active sessions have been revoked.',
    );
  }

  async logout(rawRefreshToken: string | undefined): Promise<{ ok: true }> {
    if (rawRefreshToken?.trim()) {
      const tokenHash = sha256Hex(rawRefreshToken.trim());
      await this.db
        .delete(authSessions)
        .where(and(eq(authSessions.refreshTokenHash, tokenHash), isNull(authSessions.revokedAt)));
    }
    return { ok: true };
  }

  async forgotPassword(input: ForgotPasswordInput) {
    const email = input.email.trim().toLowerCase();
    const rateLimitKey = `auth:mail_rl:${email}`;
    const allowed = await this.redis.setNxEx(rateLimitKey, MAIL_RATE_LIMIT_TTL_SECONDS, '1');
    if (!allowed) {
      throw new AppError(
        'RATE_LIMITED',
        429,
        'Please wait 60 seconds before requesting another email',
      );
    }

    const user = await this.db.query.users.findFirst({
      where: eq(users.email, email),
    });

    if (!user || user.status !== 'active') {
      return {
        message: 'If an account exists for this email, a password reset link has been sent.',
      };
    }

    const rawResetToken = randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(rawResetToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + RESET_PASSWORD_TTL_MS);

    try {
      await this.db.transaction(async (tx) => {
        await tx
          .update(authTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(authTokens.userId, user.id),
              eq(authTokens.type, 'reset_password'),
              isNull(authTokens.usedAt),
            ),
          );

        await tx.insert(authTokens).values({
          userId: user.id,
          type: 'reset_password',
          tokenHash,
          expiresAt,
        });
      });

      await this.sendPasswordResetEmail(email, user.fullName, rawResetToken);
    } catch (err) {
      await this.redis.del(rateLimitKey).catch(() => undefined);
      throw err;
    }

    return {
      message: 'If an account exists for this email, a password reset link has been sent.',
    };
  }

  async resetPassword(input: ResetPasswordInput) {
    const tokenHash = sha256Hex(input.token.trim());
    const tokenRow = await this.db.query.authTokens.findFirst({
      where: and(eq(authTokens.tokenHash, tokenHash), eq(authTokens.type, 'reset_password')),
    });

    if (!tokenRow) {
      throw new AppError('UNAUTHORIZED', 401, 'Invalid password reset token');
    }

    const now = new Date();
    if (tokenRow.usedAt !== null || tokenRow.expiresAt.getTime() <= now.getTime()) {
      throw new AppError(
        'TOKEN_EXPIRED',
        401,
        'Password reset token has expired or already been used',
      );
    }

    const user = await this.db.query.users.findFirst({
      where: eq(users.id, tokenRow.userId),
    });
    if (!user) {
      throw new AppError('UNAUTHORIZED', 401, 'Invalid password reset token');
    }
    if (user.status === 'suspended') {
      throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
    }

    const newPasswordHash = await hash(input.newPassword);

    await this.db.transaction(async (tx) => {
      const [markedToken] = await tx
        .update(authTokens)
        .set({ usedAt: now })
        .where(and(eq(authTokens.id, tokenRow.id), isNull(authTokens.usedAt)))
        .returning();

      if (!markedToken) {
        throw new AppError(
          'TOKEN_EXPIRED',
          401,
          'Password reset token has expired or already been used',
        );
      }

      await tx
        .update(users)
        .set({ passwordHash: newPasswordHash, updatedAt: now })
        .where(eq(users.id, user.id));

      await tx
        .delete(authSessions)
        .where(and(eq(authSessions.userId, user.id), isNull(authSessions.revokedAt)));
    });

    await this.setJwtRevocationCutoff(user.id);

    return {
      message: 'Password has been reset successfully',
    };
  }

  private async nextPostCutoffMs(userId: string): Promise<number> {
    const blValue = await this.redis.get(`jwt:bl:${userId}`);
    const nowMs = Date.now();
    if (blValue !== null && /^\d{13,}$/.test(blValue)) {
      const cutoffMs = Number(blValue);
      if (cutoffMs >= 1_000_000_000_000) {
        return Math.max(nowMs, cutoffMs + 1);
      }
    }
    return nowMs;
  }

  private async setJwtRevocationCutoff(userId: string, nowMs = Date.now()): Promise<void> {
    const blKey = `jwt:bl:${userId}`;
    const existing = await this.redis.get(blKey);
    if (existing === '1' || existing === 'suspended') {
      return;
    }
    const prevCutoffMs = existing !== null && /^\d{13,}$/.test(existing) ? Number(existing) : 0;
    const cutoffMs = prevCutoffMs > 0 ? Math.max(nowMs, prevCutoffMs + 1) : nowMs;
    await this.redis.setEx(blKey, JWT_BLACKLIST_TTL_SECONDS, String(cutoffMs));
  }

  async getMe(authUser: AuthUser) {
    const user = await this.db.query.users.findFirst({
      where: eq(users.id, authUser.userId),
    });
    if (!user) {
      throw new AppError('UNAUTHORIZED', 401, 'User account not found');
    }
    if (user.status === 'suspended') {
      throw new AppError('ACCOUNT_SUSPENDED', 403, 'Your account has been suspended');
    }
    if (user.status !== 'active') {
      throw new AppError('UNAUTHORIZED', 401, 'Account is not active');
    }

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      status: user.status,
      bucketPrefix: user.bucketPrefix,
      planId: user.planId,
      customStorageBytes: user.customStorageBytes,
      isOverQuota: user.isOverQuota,
      createdAt: user.createdAt,
    };
  }

  private async requireActiveSessionUser(userId: string) {
    const user = await this.db.query.users.findFirst({
      where: eq(users.id, userId),
    });
    if (!user) {
      throw new AppError('UNAUTHORIZED', 401, 'User account not found');
    }
    if (user.status === 'suspended') {
      throw new AppError('ACCOUNT_SUSPENDED', 403, 'Your account has been suspended');
    }
    if (user.status !== 'active') {
      throw new AppError('UNAUTHORIZED', 401, 'Account is not active');
    }
    return user;
  }

  private async sendVerificationEmail(
    email: string,
    fullName: string,
    rawToken: string,
  ): Promise<void> {
    const verifyUrl = `${this.appUrl}/verify-email?token=${encodeURIComponent(rawToken)}`;
    const safeName = escapeHtml(fullName);
    await this.mailProvider.sendMail({
      to: email,
      subject: 'Verify your RustFS Cloud Admin account',
      text: `Hello ${fullName},\n\nVerify your email address by visiting:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
      html: `<p>Hello ${safeName},</p><p>Verify your email address by clicking <a href="${verifyUrl}">Verify Email</a>.</p><p>Or copy this link: <code>${verifyUrl}</code></p><p>This link expires in 24 hours.</p>`,
    });
  }

  private async sendPasswordResetEmail(
    email: string,
    fullName: string,
    rawToken: string,
  ): Promise<void> {
    const resetUrl = `${this.appUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;
    const safeName = escapeHtml(fullName);
    await this.mailProvider.sendMail({
      to: email,
      subject: 'Reset your RustFS Cloud Admin password',
      text: `Hello ${fullName},\n\nReset your password by visiting:\n${resetUrl}\n\nThis link expires in 15 minutes.`,
      html: `<p>Hello ${safeName},</p><p>Reset your password by clicking <a href="${resetUrl}">Reset Password</a>.</p><p>Or copy this link: <code>${resetUrl}</code></p><p>This link expires in 15 minutes.</p>`,
    });
  }
}
