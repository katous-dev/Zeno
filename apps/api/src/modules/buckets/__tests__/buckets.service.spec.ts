import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../common/errors/app.error';
import { signAccessToken } from '../../../common/guards/jwt-auth.guard';
import { ConfigModule, type EnvConfig, loadEnv } from '../../../config/env';
import {
  DRIZZLE_DB,
  DatabaseModule,
  type DrizzleDb,
} from '../../../infrastructure/database/database.module';
import {
  accessKeys,
  auditLogs,
  buckets,
  mediaAssets,
  mediaJobs,
  plans,
  users,
} from '../../../infrastructure/database/schema';
import { RedisModule } from '../../../infrastructure/redis/redis.module';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { RustfsAdminService } from '../../../infrastructure/rustfs/rustfs-admin.client';
import { RustfsS3Service } from '../../../infrastructure/rustfs/rustfs-s3.client';
import { RustfsModule } from '../../../infrastructure/rustfs/rustfs.module';
import { StorageDomainError } from '../../../infrastructure/rustfs/storage.errors';
import { buildFastifyAdapter, configureFastifyApp } from '../../../main';
import { AuditLogsModule } from '../../audit-logs/audit-logs.module';
import { BucketsUsageCron } from '../buckets-usage.cron';
import { BucketsModule } from '../buckets.module';
import { BucketsService } from '../buckets.service';

const GiB = 1024 * 1024 * 1024;

describe('BucketsModule, FOR UPDATE Quota Lock, Soft Delete Key Revocation & Usage Sync', () => {
  let app: NestFastifyApplication;
  let db: DrizzleDb;
  let redis: RedisService;
  let bucketsService: BucketsService;
  let bucketsCron: BucketsUsageCron;
  let rustfsS3: RustfsS3Service;
  let rustfsAdmin: RustfsAdminService;
  let env: EnvConfig;

  const createdPlanIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdRedisKeys: string[] = [];

  async function createTestPlan(overrides?: {
    maxStorageBytes?: number;
    maxBuckets?: number;
    maxAccessKeys?: number;
    maxFileSizeBytes?: number;
  }) {
    const suffix = randomBytes(4).toString('hex');
    const [plan] = await db
      .insert(plans)
      .values({
        code: `bkt_${suffix}`,
        name: `Bucket Test Plan ${suffix}`,
        maxStorageBytes: overrides?.maxStorageBytes ?? 20 * GiB,
        maxBuckets: overrides?.maxBuckets ?? 5,
        maxAccessKeys: overrides?.maxAccessKeys ?? 5,
        maxFileSizeBytes: overrides?.maxFileSizeBytes ?? 1 * GiB,
        isActive: true,
      })
      .returning();

    if (!plan) {
      throw new Error('Failed to create test plan');
    }
    createdPlanIds.push(plan.id);
    return plan;
  }

  async function createTestUser(
    planId: string,
    overrides?: {
      customStorageBytes?: number | null;
      isOverQuota?: boolean;
      status?: 'pending' | 'active' | 'suspended';
    },
  ) {
    const suffix = randomBytes(4).toString('hex');
    const bucketPrefix = `u${suffix}-`;
    const [user] = await db
      .insert(users)
      .values({
        email: `bkt-user-${suffix}@test.local`,
        passwordHash: 'argon2id-test-hash',
        fullName: `Bucket Tenant ${suffix}`,
        role: 'user',
        status: overrides?.status ?? 'active',
        planId,
        customStorageBytes: overrides?.customStorageBytes ?? null,
        isOverQuota: overrides?.isOverQuota ?? false,
        rustfsIamUser: `u_${suffix}`,
        bucketPrefix,
        iamProvisionedAt: new Date(),
      })
      .returning();

    if (!user) {
      throw new Error('Failed to create test user');
    }
    createdUserIds.push(user.id);
    return user;
  }

  beforeAll(async () => {
    env = loadEnv();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule,
        DatabaseModule,
        RedisModule,
        RustfsModule,
        AuditLogsModule,
        BucketsModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(buildFastifyAdapter());
    await configureFastifyApp(app, env);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    db = moduleRef.get<DrizzleDb>(DRIZZLE_DB);
    redis = moduleRef.get<RedisService>(RedisService);
    bucketsService = moduleRef.get<BucketsService>(BucketsService);
    bucketsCron = moduleRef.get<BucketsUsageCron>(BucketsUsageCron);
    rustfsS3 = moduleRef.get<RustfsS3Service>(RustfsS3Service);
    rustfsAdmin = moduleRef.get<RustfsAdminService>(RustfsAdminService);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (redis && createdRedisKeys.length > 0) {
      await redis.del(...createdRedisKeys);
    }
    if (db) {
      for (const uid of createdUserIds) {
        await redis.del(`usage:overview:${uid}`, `usage:sync_rl:${uid}`);
        await db.delete(auditLogs).where(eq(auditLogs.targetUserId, uid));
        await db.delete(accessKeys).where(eq(accessKeys.userId, uid));
        await db.delete(buckets).where(eq(buckets.userId, uid));
        await db.delete(users).where(eq(users.id, uid));
      }
      for (const pid of createdPlanIds) {
        await db.delete(plans).where(eq(plans.id, pid));
      }
    }
    if (app) {
      await app.close();
    }
  });

  it('serializes two concurrent createBucket calls via FOR UPDATE so total quota never exceeds plan limit', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB, maxBuckets: 5 });
    const user = await createTestUser(plan.id);

    const rustfsCreated = new Set<string>();
    vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockImplementation(async (bucketName) => {
      // Verify PostgreSQL users row lock is NOT held across external RustFS HTTP calls
      const probe = await db.execute(
        sql`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE NOWAIT`,
      );
      expect(probe.rows).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      rustfsCreated.add(bucketName);
    });
    vi.spyOn(rustfsS3, 'deleteBucket').mockImplementation(async (bucketName) => {
      rustfsCreated.delete(bucketName);
    });
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);

    const results = await Promise.allSettled([
      bucketsService.createBucket(user.id, {
        displayName: 'alpha-store',
        quotaBytes: 15 * GiB,
      }),
      bucketsService.createBucket(user.id, {
        displayName: 'beta-store',
        quotaBytes: 15 * GiB,
      }),
    ]);

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof bucketsService.createBucket>>> =>
        r.status === 'fulfilled',
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(AppError);
    expect((rejected[0]?.reason as AppError).code).toBe('QUOTA_EXCEEDED');

    expect(rustfsCreated.size).toBe(1);

    const dbBuckets = await db
      .select()
      .from(buckets)
      .where(and(eq(buckets.userId, user.id), isNull(buckets.deletedAt)));
    expect(dbBuckets).toHaveLength(1);
    expect(dbBuckets[0]?.quotaBytes).toBe(15 * GiB);
  });

  it('rolls back RustFS bucket when setting hard quota fails during createBucket', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB });
    const user = await createTestUser(plan.id);
    const expectedRustfsName = `${user.bucketPrefix}rollback-bkt`;

    const createSpy = vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
    const deleteSpy = vi.spyOn(rustfsS3, 'deleteBucket').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockRejectedValue(
      new StorageDomainError('STORAGE_UNAVAILABLE', 'Simulated hard quota failure'),
    );

    await expect(
      bucketsService.createBucket(user.id, {
        displayName: 'rollback-bkt',
        quotaBytes: 5 * GiB,
      }),
    ).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });

    expect(createSpy).toHaveBeenCalledWith(expectedRustfsName);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(expectedRustfsName);

    const rows = await db.select().from(buckets).where(eq(buckets.userId, user.id));
    expect(rows).toHaveLength(0);
  });

  it('revokes all active bucket-scoped access keys before soft-deleting an empty bucket', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB });
    const user = await createTestUser(plan.id);

    vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);

    const b1 = await bucketsService.createBucket(user.id, {
      displayName: 'target-bucket',
      quotaBytes: 5 * GiB,
    });
    const b2 = await bucketsService.createBucket(user.id, {
      displayName: 'other-bucket',
      quotaBytes: 5 * GiB,
    });

    const suffix = randomBytes(4).toString('hex');
    const [k1] = await db
      .insert(accessKeys)
      .values({
        userId: user.id,
        bucketId: b1.id,
        name: 'Scoped Active Key 1',
        accessKeyId: `AKIA_ACTIVE_${suffix}`,
        scope: 'read_write',
        status: 'active',
      })
      .returning();
    const [kRevoked] = await db
      .insert(accessKeys)
      .values({
        userId: user.id,
        bucketId: b1.id,
        name: 'Already Revoked Key',
        accessKeyId: `AKIA_REVOKED_${suffix}`,
        scope: 'read_only',
        status: 'revoked',
        revokedAt: new Date(Date.now() - 60_000),
      })
      .returning();
    const [kOther] = await db
      .insert(accessKeys)
      .values({
        userId: user.id,
        bucketId: b2.id,
        name: 'Other Bucket Key',
        accessKeyId: `AKIA_OTHER_${suffix}`,
        scope: 'read_write',
        status: 'active',
      })
      .returning();

    if (!k1 || !kRevoked || !kOther) {
      throw new Error('Failed to seed access keys');
    }

    // Non-empty bucket must be rejected with 409 BUCKET_NOT_EMPTY without revoking keys
    const isEmptySpy = vi.spyOn(rustfsS3, 'isBucketEmpty').mockResolvedValueOnce(false);
    const deleteSaSpy = vi.spyOn(rustfsAdmin, 'deleteServiceAccount').mockResolvedValue(undefined);
    const deleteBucketSpy = vi.spyOn(rustfsS3, 'deleteBucket').mockResolvedValue(undefined);

    await expect(bucketsService.deleteBucket(user.id, b1.id)).rejects.toMatchObject({
      code: 'BUCKET_NOT_EMPTY',
      status: 409,
    });
    expect(deleteSaSpy).not.toHaveBeenCalled();
    expect(deleteBucketSpy).not.toHaveBeenCalled();

    // If RustFS deleteBucket fails, deletedAt must remain null AND scoped access keys must remain active
    isEmptySpy.mockResolvedValueOnce(true);
    deleteBucketSpy.mockRejectedValueOnce(
      new StorageDomainError('STORAGE_UNAVAILABLE', 'DeleteBucket network error'),
    );
    await expect(bucketsService.deleteBucket(user.id, b1.id)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    const stillActiveRow = await db.query.buckets.findFirst({ where: eq(buckets.id, b1.id) });
    expect(stillActiveRow?.deletedAt).toBeNull();
    const k1StillActive = await db.query.accessKeys.findFirst({ where: eq(accessKeys.id, k1.id) });
    expect(k1StillActive?.status).toBe('active');
    expect(deleteSaSpy).not.toHaveBeenCalled();

    // Insert a second active key k2 on b1 and run clean soft-delete
    const [k2] = await db
      .insert(accessKeys)
      .values({
        userId: user.id,
        bucketId: b1.id,
        name: 'Scoped Active Key 2',
        accessKeyId: `AKIA_ACTIVE2_${suffix}`,
        scope: 'write_only',
        status: 'active',
      })
      .returning();
    if (!k2) {
      throw new Error('Failed to seed k2');
    }

    deleteSaSpy.mockClear();
    deleteBucketSpy.mockClear();
    isEmptySpy.mockResolvedValueOnce(true);
    deleteBucketSpy.mockResolvedValueOnce(undefined);

    const delResult = await bucketsService.deleteBucket(user.id, b1.id);
    expect(delResult).toEqual({ ok: true });

    expect(deleteSaSpy).toHaveBeenCalledWith(k2.accessKeyId);
    expect(deleteSaSpy).not.toHaveBeenCalledWith(kRevoked.accessKeyId);
    expect(deleteSaSpy).not.toHaveBeenCalledWith(kOther.accessKeyId);
    expect(deleteBucketSpy).toHaveBeenCalledWith(b1.rustfsBucketName);

    const k1After = await db.query.accessKeys.findFirst({ where: eq(accessKeys.id, k1.id) });
    const k2After = await db.query.accessKeys.findFirst({ where: eq(accessKeys.id, k2.id) });
    const kOtherAfter = await db.query.accessKeys.findFirst({
      where: eq(accessKeys.id, kOther.id),
    });
    expect(k1After?.status).toBe('revoked');
    expect(k1After?.revokedAt).toBeInstanceOf(Date);
    expect(k2After?.status).toBe('revoked');
    expect(k2After?.revokedAt).toBeInstanceOf(Date);
    expect(kOtherAfter?.status).toBe('active');

    const b1After = await db.query.buckets.findFirst({ where: eq(buckets.id, b1.id) });
    expect(b1After?.deletedAt).toBeInstanceOf(Date);

    // Recreating bucket with the exact same displayName succeeds via partial unique index
    const recreated = await bucketsService.createBucket(user.id, {
      displayName: 'target-bucket',
      quotaBytes: 4 * GiB,
    });
    expect(recreated.rustfsBucketName).toBe(b1.rustfsBucketName);
    expect(recreated.id).not.toBe(b1.id);
  });

  it('caps buckets.quotaBytes within effective_plan_limit before restoring Hard Quota when clearing isOverQuota', async () => {
    // User originally on 100 GiB downgraded to 50 GiB while holding 60 GiB + 40 GiB bucket quotas
    const plan = await createTestPlan({ maxStorageBytes: 50 * GiB, maxBuckets: 5 });
    const user = await createTestUser(plan.id, { isOverQuota: true });

    const [b1] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'media-primary',
        rustfsBucketName: `${user.bucketPrefix}media-primary`,
        quotaBytes: 60 * GiB,
        usedBytesCached: 45 * GiB,
        objectCountCached: 120,
      })
      .returning();
    const [b2] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'media-backup',
        rustfsBucketName: `${user.bucketPrefix}media-backup`,
        quotaBytes: 40 * GiB,
        usedBytesCached: 25 * GiB,
        objectCountCached: 80,
      })
      .returning();

    if (!b1 || !b2) {
      throw new Error('Failed to seed downgraded buckets');
    }

    // User deletes files down to 20 GiB + 10 GiB = 30 GiB (<= 50 GiB effective limit)
    vi.spyOn(rustfsAdmin, 'getBucketUsage').mockImplementation(async (bucketName) => {
      if (bucketName === b1.rustfsBucketName) {
        return { usedBytes: 20 * GiB, objectCount: 50 };
      }
      if (bucketName === b2.rustfsBucketName) {
        return { usedBytes: 10 * GiB, objectCount: 25 };
      }
      return { usedBytes: 0, objectCount: 0 };
    });

    const syncedQuotas: Array<{ bucketName: string; quotaBytes: number }> = [];
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
      async (bucketName, quotaBytes) => {
        // Verify PostgreSQL already persisted shrunk quotas BEFORE calling RustFS,
        // while keeping isOverQuota = true until all setBucketHardQuota calls succeed
        const dbUserMidSync = await db.query.users.findFirst({ where: eq(users.id, user.id) });
        const dbBucketsMidSync = await db
          .select()
          .from(buckets)
          .where(and(eq(buckets.userId, user.id), isNull(buckets.deletedAt)));
        const dbSumMidSync = dbBucketsMidSync.reduce((sum, row) => sum + row.quotaBytes, 0);

        expect(dbUserMidSync?.isOverQuota).toBe(true);
        expect(dbSumMidSync).toBeLessThanOrEqual(50 * GiB);

        syncedQuotas.push({ bucketName, quotaBytes });
      },
    );

    await bucketsService.syncUserUsage(user.id);

    expect(syncedQuotas).toHaveLength(2);
    const totalSyncedQuota = syncedQuotas.reduce((sum, item) => sum + item.quotaBytes, 0);
    expect(totalSyncedQuota).toBeLessThanOrEqual(50 * GiB);

    const b1After = await db.query.buckets.findFirst({ where: eq(buckets.id, b1.id) });
    const b2After = await db.query.buckets.findFirst({ where: eq(buckets.id, b2.id) });
    const userAfter = await db.query.users.findFirst({ where: eq(users.id, user.id) });

    expect(userAfter?.isOverQuota).toBe(false);
    expect(b1After?.usedBytesCached).toBe(20 * GiB);
    expect(b2After?.usedBytesCached).toBe(10 * GiB);
    expect(b1After?.quotaBytes).toBeGreaterThanOrEqual(20 * GiB);
    expect(b2After?.quotaBytes).toBeGreaterThanOrEqual(10 * GiB);
    expect((b1After?.quotaBytes ?? 0) + (b2After?.quotaBytes ?? 0)).toBeLessThanOrEqual(50 * GiB);
  });

  it('enforces HTTP contracts: Idempotency-Key (300s), overview cache (45s), sync-usage rate limit (60s), emptyBucket confirmation, dual ownership check, and cron sync', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 25 * GiB, maxBuckets: 4 });
    const user = await createTestUser(plan.id);
    const otherUser = await createTestUser(plan.id);

    const token = signAccessToken(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        bucketPrefix: user.bucketPrefix,
      },
      env.JWT_ACCESS_SECRET,
    );

    const createSpy = vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);
    const publicPolicySpy = vi.spyOn(rustfsS3, 'setPublicReadPolicy').mockResolvedValue(undefined);
    const emptySpy = vi.spyOn(rustfsS3, 'emptyBucketAll').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'getBucketUsage').mockResolvedValue({
      usedBytes: 2 * GiB,
      objectCount: 14,
    });

    // 1. POST /api/buckets with Idempotency-Key caches for 300s and deduplicates retries
    const idemKey = `idem-${randomBytes(4).toString('hex')}`;
    const idemRedisKey = `idem:bucket:${user.id}:${idemKey}`;
    createdRedisKeys.push(idemRedisKey);

    const firstCreateRes = await app.inject({
      method: 'POST',
      url: '/api/buckets',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': idemKey,
      },
      payload: {
        displayName: 'assets-prod',
        quotaBytes: 8 * GiB,
      },
    });
    expect(firstCreateRes.statusCode).toBe(201);
    const createdDto = firstCreateRes.json();
    expect(createdDto.rustfsBucketName).toBe(`${user.bucketPrefix}assets-prod`);

    const idemTtl = Number(
      await redis.eval('return redis.call("TTL", KEYS[1])', 1, idemRedisKey),
    );
    expect(idemTtl).toBeGreaterThan(250);
    expect(idemTtl).toBeLessThanOrEqual(300);

    const secondCreateRes = await app.inject({
      method: 'POST',
      url: '/api/buckets',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': idemKey,
      },
      payload: {
        displayName: 'assets-prod',
        quotaBytes: 8 * GiB,
      },
    });
    expect(secondCreateRes.statusCode).toBe(201);
    expect(secondCreateRes.json()).toEqual(createdDto);
    expect(createSpy).toHaveBeenCalledTimes(1);

    // 2. Dual ownership check: cross-tenant user and mismatched bucketPrefix must be rejected
    await expect(bucketsService.verifyOwnership(otherUser.id, createdDto.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    const [mismatchedPrefixBucket] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'rogue-prefix',
        rustfsBucketName: 'u00000000-rogue-prefix',
        quotaBytes: 1 * GiB,
      })
      .returning();
    if (!mismatchedPrefixBucket) {
      throw new Error('Failed to insert mismatchedPrefixBucket');
    }
    await expect(
      bucketsService.verifyOwnership(user.id, mismatchedPrefixBucket.id),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await db.delete(buckets).where(eq(buckets.id, mismatchedPrefixBucket.id));

    // 3. GET /api/buckets & GET /api/buckets/overview (45s Redis cache)
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/buckets',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data).toHaveLength(1);

    const overviewRes = await app.inject({
      method: 'GET',
      url: '/api/buckets/overview',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json()).toMatchObject({
      totalAllocatedQuotaBytes: 8 * GiB,
      effectiveStorageLimitBytes: 25 * GiB,
      activeBucketCount: 1,
      bucketPrefix: user.bucketPrefix,
    });

    const overviewTtl = Number(
      await redis.eval('return redis.call("TTL", KEYS[1])', 1, `usage:overview:${user.id}`),
    );
    expect(overviewTtl).toBeGreaterThan(30);
    expect(overviewTtl).toBeLessThanOrEqual(45);

    // 4. PATCH /:bucketId/quota & PATCH /:bucketId/public-access
    const quotaPatchRes = await app.inject({
      method: 'PATCH',
      url: `/api/buckets/${createdDto.id}/quota`,
      headers: { authorization: `Bearer ${token}` },
      payload: { quotaBytes: 12 * GiB },
    });
    expect(quotaPatchRes.statusCode).toBe(200);
    expect(quotaPatchRes.json().quotaBytes).toBe(12 * GiB);

    const overPlanQuotaRes = await app.inject({
      method: 'PATCH',
      url: `/api/buckets/${createdDto.id}/quota`,
      headers: { authorization: `Bearer ${token}` },
      payload: { quotaBytes: 30 * GiB },
    });
    expect(overPlanQuotaRes.statusCode).toBe(403);
    expect(overPlanQuotaRes.json().error.code).toBe('QUOTA_EXCEEDED');

    const publicAccessRes = await app.inject({
      method: 'PATCH',
      url: `/api/buckets/${createdDto.id}/public-access`,
      headers: { authorization: `Bearer ${token}` },
      payload: { isPublicRead: true },
    });
    expect(publicAccessRes.statusCode).toBe(200);
    expect(publicAccessRes.json()).toMatchObject({
      isPublicRead: true,
      publicAccessBlock: false,
    });
    expect(publicPolicySpy).toHaveBeenCalledWith(createdDto.rustfsBucketName, true);

    // 5. POST /api/buckets/sync-usage rate-limited under usage:sync_rl:<userId> (TTL 60s)
    const syncRes = await app.inject({
      method: 'POST',
      url: '/api/buckets/sync-usage',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().totalUsedBytes).toBe(2 * GiB);

    const syncRlTtl = Number(
      await redis.eval('return redis.call("TTL", KEYS[1])', 1, `usage:sync_rl:${user.id}`),
    );
    expect(syncRlTtl).toBeGreaterThan(45);
    expect(syncRlTtl).toBeLessThanOrEqual(60);

    const syncRateLimitedRes = await app.inject({
      method: 'POST',
      url: '/api/buckets/sync-usage',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(syncRateLimitedRes.statusCode).toBe(429);
    expect(syncRateLimitedRes.json().error.code).toBe('RATE_LIMITED');

    // 6. POST /:bucketId/empty validates confirmName === rustfsBucketName and resets cached usage
    const wrongConfirmRes = await app.inject({
      method: 'POST',
      url: `/api/buckets/${createdDto.id}/empty`,
      headers: { authorization: `Bearer ${token}` },
      payload: { confirmName: 'assets-prod' },
    });
    expect(wrongConfirmRes.statusCode).toBe(400);
    expect(wrongConfirmRes.json().error.code).toBe('VALIDATION_ERROR');
    expect(emptySpy).not.toHaveBeenCalled();

    const okEmptyRes = await app.inject({
      method: 'POST',
      url: `/api/buckets/${createdDto.id}/empty`,
      headers: { authorization: `Bearer ${token}` },
      payload: { confirmName: createdDto.rustfsBucketName },
    });
    expect(okEmptyRes.statusCode).toBe(200);
    expect(emptySpy).toHaveBeenCalledWith(createdDto.rustfsBucketName);

    const emptiedRow = await db.query.buckets.findFirst({ where: eq(buckets.id, createdDto.id) });
    expect(emptiedRow?.usedBytesCached).toBe(0);
    expect(emptiedRow?.objectCountCached).toBe(0);

    // 7. BucketsUsageCron refreshes usage across active tenants
    await bucketsCron.handleUsageSync();
    const afterCronRow = await db.query.buckets.findFirst({ where: eq(buckets.id, createdDto.id) });
    expect(afterCronRow?.usedBytesCached).toBe(2 * GiB);
    expect(afterCronRow?.objectCountCached).toBe(14);
  });

  it('serializes concurrent updateBucketQuota calls, enforces BUCKET_LIMIT_REACHED and isOverQuota blocks, and preserves >= 1 byte floor on empty buckets during shrink', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB, maxBuckets: 2 });
    const user = await createTestUser(plan.id);

    vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const b1 = await bucketsService.createBucket(user.id, {
      displayName: 'slot-one',
      quotaBytes: 5 * GiB,
    });
    const b2 = await bucketsService.createBucket(user.id, {
      displayName: 'slot-two',
      quotaBytes: 5 * GiB,
    });

    // 3rd bucket exceeds maxBuckets = 2 -> BUCKET_LIMIT_REACHED
    await expect(
      bucketsService.createBucket(user.id, {
        displayName: 'slot-three',
        quotaBytes: 1 * GiB,
      }),
    ).rejects.toMatchObject({
      code: 'BUCKET_LIMIT_REACHED',
      status: 403,
    });

    // Concurrent quota increases (both trying 5 -> 15 GiB under 20 GiB cap): 1 succeeds (15 + 5 = 20), 1 rejects
    const quotaResults = await Promise.allSettled([
      bucketsService.updateBucketQuota(user.id, b1.id, { quotaBytes: 15 * GiB }),
      bucketsService.updateBucketQuota(user.id, b2.id, { quotaBytes: 15 * GiB }),
    ]);
    const quotaFulfilled = quotaResults.filter((r) => r.status === 'fulfilled');
    const quotaRejected = quotaResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(quotaFulfilled).toHaveLength(1);
    expect(quotaRejected).toHaveLength(1);
    expect((quotaRejected[0]?.reason as AppError).code).toBe('QUOTA_EXCEEDED');

    // Simulate downgrade to customStorageBytes = 8 GiB with isOverQuota = true while b1+b2 allocated = 20 GiB and one bucket has 0 used bytes
    await db
      .update(users)
      .set({ customStorageBytes: 8 * GiB, isOverQuota: true })
      .where(eq(users.id, user.id));

    await expect(
      bucketsService.updateBucketQuota(user.id, b1.id, { quotaBytes: 4 * GiB }),
    ).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
    });

    vi.spyOn(rustfsAdmin, 'getBucketUsage').mockImplementation(async (bucketName) => {
      if (bucketName === b1.rustfsBucketName) {
        return { usedBytes: 3 * GiB, objectCount: 5 };
      }
      return { usedBytes: 0, objectCount: 0 };
    });

    await bucketsService.syncUserUsage(user.id);

    const b1Final = await db.query.buckets.findFirst({ where: eq(buckets.id, b1.id) });
    const b2Final = await db.query.buckets.findFirst({ where: eq(buckets.id, b2.id) });
    expect(b1Final?.quotaBytes).toBeGreaterThanOrEqual(3 * GiB);
    expect(b2Final?.quotaBytes).toBeGreaterThanOrEqual(1);
    expect((b1Final?.quotaBytes ?? 0) + (b2Final?.quotaBytes ?? 0)).toBeLessThanOrEqual(8 * GiB);
  });

  it('recovers idempotently on retry when setBucketHardQuota fails transiently during syncUserUsage', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 50 * GiB, maxBuckets: 5 });
    const user = await createTestUser(plan.id, { isOverQuota: true });

    const [b1] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'retry-bkt-one',
        rustfsBucketName: `${user.bucketPrefix}retry-bkt-one`,
        quotaBytes: 60 * GiB,
        usedBytesCached: 45 * GiB,
        objectCountCached: 90,
      })
      .returning();
    const [b2] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'retry-bkt-two',
        rustfsBucketName: `${user.bucketPrefix}retry-bkt-two`,
        quotaBytes: 40 * GiB,
        usedBytesCached: 25 * GiB,
        objectCountCached: 60,
      })
      .returning();

    if (!b1 || !b2) {
      throw new Error('Failed to seed retry test buckets');
    }

    const getUsageSpy = vi
      .spyOn(rustfsAdmin, 'getBucketUsage')
      .mockImplementation(async (bucketName) => {
        if (bucketName === b1.rustfsBucketName) {
          return { usedBytes: 20 * GiB, objectCount: 40 };
        }
        return { usedBytes: 10 * GiB, objectCount: 20 };
      });

    // Attempt 1: b1 quota update succeeds on RustFS, b2 fails transiently with STORAGE_UNAVAILABLE
    let failSecondBucketOnce = true;
    const rustfsLiveQuotas = new Map<string, number>([
      [b1.rustfsBucketName, 45 * GiB],
      [b2.rustfsBucketName, 25 * GiB],
    ]);

    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
      async (bucketName, quotaBytes) => {
        if (failSecondBucketOnce && bucketName === b2.rustfsBucketName) {
          failSecondBucketOnce = false;
          throw new StorageDomainError('STORAGE_UNAVAILABLE', 'Transient timeout setting quota');
        }
        rustfsLiveQuotas.set(bucketName, quotaBytes);
      },
    );

    await expect(bucketsService.syncUserUsage(user.id)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });

    // DB shrunk quotas are saved, but users.isOverQuota MUST remain true so retry still syncs RustFS
    const userAfterFailedAttempt = await db.query.users.findFirst({ where: eq(users.id, user.id) });
    const b1AfterFailed = await db.query.buckets.findFirst({ where: eq(buckets.id, b1.id) });
    const b2AfterFailed = await db.query.buckets.findFirst({ where: eq(buckets.id, b2.id) });

    expect(userAfterFailedAttempt?.isOverQuota).toBe(true);
    expect((b1AfterFailed?.quotaBytes ?? 0) + (b2AfterFailed?.quotaBytes ?? 0)).toBeLessThanOrEqual(
      50 * GiB,
    );
    expect(rustfsLiveQuotas.get(b2.rustfsBucketName)).toBe(25 * GiB);

    // Attempt 2: retry succeeds, syncs BOTH buckets on RustFS, and flips users.isOverQuota = false
    await bucketsService.syncUserUsage(user.id);

    const userAfterRetry = await db.query.users.findFirst({ where: eq(users.id, user.id) });
    expect(userAfterRetry?.isOverQuota).toBe(false);
    expect(rustfsLiveQuotas.get(b1.rustfsBucketName)).toBe(b1AfterFailed?.quotaBytes);
    expect(rustfsLiveQuotas.get(b2.rustfsBucketName)).toBe(b2AfterFailed?.quotaBytes);

    // Also verify reverse transition (false -> true) recovers idempotently after transient error
    getUsageSpy.mockImplementation(async (bucketName) => {
      if (bucketName === b1.rustfsBucketName) {
        return { usedBytes: 35 * GiB, objectCount: 70 };
      }
      return { usedBytes: 25 * GiB, objectCount: 50 };
    });

    failSecondBucketOnce = true;
    await expect(bucketsService.syncUserUsage(user.id)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    const userMidOverTransition = await db.query.users.findFirst({ where: eq(users.id, user.id) });
    expect(userMidOverTransition?.isOverQuota).toBe(false);

    await bucketsService.syncUserUsage(user.id);
    const userFinalOverTransition = await db.query.users.findFirst({
      where: eq(users.id, user.id),
    });
    expect(userFinalOverTransition?.isOverQuota).toBe(true);
    expect(rustfsLiveQuotas.get(b1.rustfsBucketName)).toBe(35 * GiB);
    expect(rustfsLiveQuotas.get(b2.rustfsBucketName)).toBe(25 * GiB);
  });

  it('rejects pending (unverified) users with 403 EMAIL_NOT_VERIFIED on listBuckets and getOverview', async () => {
    const plan = await createTestPlan();
    const pendingUser = await createTestUser(plan.id, { status: 'pending' });

    await expect(bucketsService.listBuckets(pendingUser.id)).rejects.toMatchObject({
      code: 'EMAIL_NOT_VERIFIED',
      status: 403,
    });
    await expect(bucketsService.getOverview(pendingUser.id)).rejects.toMatchObject({
      code: 'EMAIL_NOT_VERIFIED',
      status: 403,
    });
  });

  it('serializes concurrent createBucket with identical Idempotency-Key inside withUserLock and returns identical BucketDto', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB, maxBuckets: 5 });
    const user = await createTestUser(plan.id);
    const sharedIdemKey = `idem-race-${randomBytes(4).toString('hex')}`;
    createdRedisKeys.push(`idem:bucket:${user.id}:${sharedIdemKey}`);

    vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);

    const [firstDto, secondDto] = await Promise.all([
      bucketsService.createBucket(
        user.id,
        { displayName: 'idem-concurrent', quotaBytes: 2 * GiB },
        { idempotencyKey: sharedIdemKey },
      ),
      bucketsService.createBucket(
        user.id,
        { displayName: 'idem-concurrent', quotaBytes: 2 * GiB },
        { idempotencyKey: sharedIdemKey },
      ),
    ]);

    expect(firstDto.id).toBe(secondDto.id);
    expect(firstDto.rustfsBucketName).toBe(secondDto.rustfsBucketName);
  });

  it('includes derivedBytes in syncUserUsage isOverQuota enforcement and populates media fields on BucketDto & getOverview', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 10 * GiB, maxBuckets: 5 });
    const user = await createTestUser(plan.id, { isOverQuota: false });

    const [b1] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'derived-quota-bkt',
        rustfsBucketName: `${user.bucketPrefix}derived-quota-bkt`,
        quotaBytes: 8 * GiB,
        usedBytesCached: 6 * GiB,
        objectCountCached: 10,
      })
      .returning();
    if (!b1) {
      throw new Error('Failed to insert bucket');
    }

    const activeAssetUuid = '00000000-0000-4000-8000-000000000101';
    const deletedAssetUuid = '00000000-0000-4000-8000-000000000102';

    await db.insert(mediaAssets).values([
      {
        id: activeAssetUuid,
        userId: user.id,
        bucketId: b1.id,
        objectKey: 'videos/demo.mp4',
        kind: 'video',
        sourceSizeBytes: 2 * GiB,
        derivedBucket: env.MEDIA_DERIVED_BUCKET,
        derivedPrefix: `${user.id}/${b1.id}/${activeAssetUuid}/`,
        derivedBytes: 5 * GiB,
        hlsStatus: 'ready',
      },
      {
        id: deletedAssetUuid,
        userId: user.id,
        bucketId: b1.id,
        objectKey: 'videos/old.mp4',
        kind: 'video',
        sourceSizeBytes: 1 * GiB,
        derivedBucket: env.MEDIA_DERIVED_BUCKET,
        derivedPrefix: `${user.id}/${b1.id}/${deletedAssetUuid}/`,
        derivedBytes: 3 * GiB,
        hlsStatus: 'ready',
        deletedAt: new Date(),
      },
    ]);

    const listRes = await bucketsService.listBuckets(user.id);
    expect(listRes.data[0]).toMatchObject({
      id: b1.id,
      autoTranscodeVideo: false,
      uploadCorsOrigins: [],
      cdnCorsOrigins: ['*'],
      cdnEnabled: true,
    });

    const overview = await bucketsService.getOverview(user.id);
    expect(overview.totalDerivedBytes).toBe(5 * GiB);
    expect(overview.cdnEndpoint).toBe(env.CDN_PUBLIC_ENDPOINT);

    // Source usage (6 GiB) <= limit (10 GiB), but 6 GiB + 5 GiB derived = 11 GiB > 10 GiB -> flips isOverQuota = true
    vi.spyOn(rustfsAdmin, 'getBucketUsage').mockResolvedValue({
      usedBytes: 6 * GiB,
      objectCount: 10,
    });
    const hardQuotaSpy = vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);

    await bucketsService.syncUserUsage(user.id);

    const userAfterOver = await db.query.users.findFirst({ where: eq(users.id, user.id) });
    expect(userAfterOver?.isOverQuota).toBe(true);
    expect(hardQuotaSpy).toHaveBeenCalledWith(b1.rustfsBucketName, 6 * GiB);

    // Subsequent sync while source (6 GiB) <= 10 GiB but 6 GiB + 5 GiB > 10 GiB MUST keep isOverQuota = true
    hardQuotaSpy.mockClear();
    await bucketsService.syncUserUsage(user.id);
    const userStillOver = await db.query.users.findFirst({ where: eq(users.id, user.id) });
    expect(userStillOver?.isOverQuota).toBe(true);
    expect(hardQuotaSpy).not.toHaveBeenCalled();

    // Soft-delete the active derived asset -> total (6 GiB + 0) <= 10 GiB -> clears isOverQuota = false
    await db
      .update(mediaAssets)
      .set({ deletedAt: new Date() })
      .where(eq(mediaAssets.id, activeAssetUuid));

    await bucketsService.syncUserUsage(user.id);
    const userRecovered = await db.query.users.findFirst({ where: eq(users.id, user.id) });
    expect(userRecovered?.isOverQuota).toBe(false);
    expect(hardQuotaSpy).toHaveBeenCalledWith(b1.rustfsBucketName, 8 * GiB);
  });

  it('updates bucket media-settings via PATCH, syncs APP_URL + uploadCorsOrigins to RustFS, rejects invalid origins, and invalidates media meta cache', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB });
    const user = await createTestUser(plan.id);
    const token = signAccessToken(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        bucketPrefix: user.bucketPrefix,
      },
      env.JWT_ACCESS_SECRET,
    );

    vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);

    const bucket = await bucketsService.createBucket(user.id, {
      displayName: 'cors-media-bkt',
      quotaBytes: 4 * GiB,
    });

    // Reject wildcard '*' or invalid origins in uploadCorsOrigins with 400
    for (const badOrigin of ['*', 'http://', 'javascript:alert(1)', 'https://app.example.com/path']) {
      const badRes = await app.inject({
        method: 'PATCH',
        url: `/api/buckets/${bucket.id}/media-settings`,
        headers: { authorization: `Bearer ${token}` },
        payload: { uploadCorsOrigins: [badOrigin] },
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json().error.code).toBe('VALIDATION_ERROR');
    }

    // Prime media metadata cache & overview cache
    const metaCacheKey = `media:meta:bucket:${bucket.rustfsBucketName}`;
    createdRedisKeys.push(metaCacheKey);
    await redis.setBucketMediaMetaCache(bucket.rustfsBucketName, JSON.stringify({ stale: true }), 30);
    await redis.setEx(`usage:overview:${user.id}`, 45, JSON.stringify({ stale: true }));

    const syncCorsSpy = vi.spyOn(rustfsS3, 'syncBucketCors').mockResolvedValue(undefined);

    const okRes = await app.inject({
      method: 'PATCH',
      url: `/api/buckets/${bucket.id}/media-settings`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        autoTranscodeVideo: true,
        uploadCorsOrigins: ['https://shop.example.com'],
        cdnCorsOrigins: ['https://cdn-consumer.example.com'],
        cdnEnabled: false,
      },
    });

    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({
      id: bucket.id,
      autoTranscodeVideo: true,
      uploadCorsOrigins: ['https://shop.example.com'],
      cdnCorsOrigins: ['https://cdn-consumer.example.com'],
      cdnEnabled: false,
    });
    expect(syncCorsSpy).toHaveBeenCalledWith(bucket.rustfsBucketName, ['https://shop.example.com']);
    expect(await redis.get(metaCacheKey)).toBeNull();
    expect(await redis.get(`usage:overview:${user.id}`)).toBeNull();

    const mediaSettingsAudit = await db.query.auditLogs.findFirst({
      where: and(eq(auditLogs.resourceId, bucket.id), eq(auditLogs.action, 'bucket.media_settings_update')),
    });
    expect(mediaSettingsAudit).toBeTruthy();

    // Compensating CORS rollback if Phase 3 DB update fails after RustFS PutBucketCors
    syncCorsSpy.mockClear();
    const txSpy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => fn(db as never));
    txSpy.mockRejectedValueOnce(new Error('Simulated DB commit failure'));
    await expect(
      bucketsService.updateBucketMediaSettings(user.id, bucket.id, {
        uploadCorsOrigins: ['https://rollback-test.example.com'],
      }),
    ).rejects.toThrow('Simulated DB commit failure');
    expect(syncCorsSpy).toHaveBeenNthCalledWith(1, bucket.rustfsBucketName, [
      'https://rollback-test.example.com',
    ]);
    expect(syncCorsSpy).toHaveBeenNthCalledWith(2, bucket.rustfsBucketName, [
      'https://shop.example.com',
    ]);
    txSpy.mockRestore();

    // updatePublicAccess also invalidates media metadata cache
    await redis.setBucketMediaMetaCache(bucket.rustfsBucketName, JSON.stringify({ stale: true }), 30);
    vi.spyOn(rustfsS3, 'setPublicReadPolicy').mockResolvedValue(undefined);
    await bucketsService.updateBucketPublicAccess(user.id, bucket.id, { isPublicRead: true });
    expect(await redis.get(metaCacheKey)).toBeNull();
  });

  it('cleans up derived assets, pending/processing media_jobs, and RustFS derived prefixes on emptyBucket and deleteBucket', async () => {
    const plan = await createTestPlan({ maxStorageBytes: 20 * GiB });
    const user = await createTestUser(plan.id);

    vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
    vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);
    vi.spyOn(rustfsS3, 'emptyBucketAll').mockResolvedValue(undefined);
    vi.spyOn(rustfsS3, 'isBucketEmpty').mockResolvedValue(true);
    vi.spyOn(rustfsS3, 'deleteBucket').mockResolvedValue(undefined);
    const deletePrefixSpy = vi.spyOn(rustfsS3, 'deleteObjectsByPrefix').mockResolvedValue(3);

    const bEmpty = await bucketsService.createBucket(user.id, {
      displayName: 'cleanup-empty-bkt',
      quotaBytes: 2 * GiB,
    });
    const bDelete = await bucketsService.createBucket(user.id, {
      displayName: 'cleanup-delete-bkt',
      quotaBytes: 2 * GiB,
    });

    const [assetEmpty] = await db
      .insert(mediaAssets)
      .values({
        userId: user.id,
        bucketId: bEmpty.id,
        objectKey: 'videos/a.mp4',
        kind: 'video',
        sourceSizeBytes: 1024,
        derivedBucket: env.MEDIA_DERIVED_BUCKET,
        derivedPrefix: `${user.id}/${bEmpty.id}/asset-empty/`,
        derivedBytes: 2048,
        hlsStatus: 'processing',
      })
      .returning();
    const [assetDelete] = await db
      .insert(mediaAssets)
      .values({
        userId: user.id,
        bucketId: bDelete.id,
        objectKey: 'videos/b.mp4',
        kind: 'video',
        sourceSizeBytes: 1024,
        derivedBucket: env.MEDIA_DERIVED_BUCKET,
        derivedPrefix: `${user.id}/${bDelete.id}/asset-delete/`,
        derivedBytes: 4096,
        hlsStatus: 'pending',
      })
      .returning();

    if (!assetEmpty || !assetDelete) {
      throw new Error('Failed to seed media assets');
    }

    const [jobEmpty] = await db
      .insert(mediaJobs)
      .values({
        assetId: assetEmpty.id,
        userId: user.id,
        bucketId: bEmpty.id,
        jobType: 'video_hls',
        status: 'processing',
      })
      .returning();
    const [jobDelete] = await db
      .insert(mediaJobs)
      .values({
        assetId: assetDelete.id,
        userId: user.id,
        bucketId: bDelete.id,
        jobType: 'video_hls',
        status: 'pending',
      })
      .returning();

    if (!jobEmpty || !jobDelete) {
      throw new Error('Failed to seed media jobs');
    }

    await bucketsService.emptyBucket(user.id, bEmpty.id, {
      confirmName: bEmpty.rustfsBucketName,
    });

    const assetEmptyAfter = await db.query.mediaAssets.findFirst({
      where: eq(mediaAssets.id, assetEmpty.id),
    });
    const jobEmptyAfter = await db.query.mediaJobs.findFirst({
      where: eq(mediaJobs.id, jobEmpty.id),
    });
    expect(assetEmptyAfter?.deletedAt).toBeInstanceOf(Date);
    expect(jobEmptyAfter?.status).toBe('cancelled');
    expect(deletePrefixSpy).toHaveBeenCalledWith(
      env.MEDIA_DERIVED_BUCKET,
      `${user.id}/${bEmpty.id}/asset-empty/`,
    );

    deletePrefixSpy.mockClear();
    await bucketsService.deleteBucket(user.id, bDelete.id);

    const assetDeleteAfter = await db.query.mediaAssets.findFirst({
      where: eq(mediaAssets.id, assetDelete.id),
    });
    const jobDeleteAfter = await db.query.mediaJobs.findFirst({
      where: eq(mediaJobs.id, jobDelete.id),
    });
    expect(assetDeleteAfter?.deletedAt).toBeInstanceOf(Date);
    expect(jobDeleteAfter?.status).toBe('cancelled');
    expect(deletePrefixSpy).toHaveBeenCalledWith(
      env.MEDIA_DERIVED_BUCKET,
      `${user.id}/${bDelete.id}/asset-delete/`,
    );
  });
});
