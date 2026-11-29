import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { loadEnv } from '../../../config/env';
import { PINO_REDACT_PATHS } from '../../../main';
import * as schema from '../schema';
import { buckets, mediaApiKeys, mediaAssets, mediaJobs, plans, users } from '../schema';

describe('database schema constraints', () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let planId: string;
  const createdUserIds: string[] = [];
  const createdPlanIds: string[] = [];

  beforeAll(async () => {
    const env = loadEnv();
    pool = new Pool({ connectionString: env.DATABASE_URL, max: 5 });
    db = drizzle(pool, { schema });

    const [plan] = await db
      .insert(plans)
      .values({
        code: `test_${randomBytes(4).toString('hex')}`,
        name: 'Test Plan',
        maxStorageBytes: 5 * 1024 * 1024 * 1024,
        maxBuckets: 5,
        maxAccessKeys: 5,
        maxFileSizeBytes: 100 * 1024 * 1024,
      })
      .returning();

    if (!plan) {
      throw new Error('Failed to insert test plan');
    }
    planId = plan.id;
    createdPlanIds.push(plan.id);
  });

  afterAll(async () => {
    if (db && createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        await db.delete(mediaJobs).where(eq(mediaJobs.userId, uid));
        await db.delete(mediaAssets).where(eq(mediaAssets.userId, uid));
        await db.delete(mediaApiKeys).where(eq(mediaApiKeys.userId, uid));
        await db.delete(buckets).where(eq(buckets.userId, uid));
        await db.delete(users).where(eq(users.id, uid));
      }
    }
    if (db && createdPlanIds.length > 0) {
      for (const pid of createdPlanIds) {
        await db.delete(plans).where(eq(plans.id, pid));
      }
    }
    if (pool) {
      await pool.end();
    }
  });

  it('allows recreating a bucket with the same displayName and rustfsBucketName after soft-deleting the previous row', async () => {
    const suffix = randomBytes(4).toString('hex');
    const bucketPrefix = `u${suffix}-`;
    const rustfsBucketName = `${bucketPrefix}media`;

    // Ensure any stale u11223344- rows from prior runs are absent if suffix collided, or test exact spec flow
    const [user] = await db
      .insert(users)
      .values({
        email: `tenant-${suffix}@test.local`,
        passwordHash: 'argon2id-hash',
        fullName: 'Tenant User',
        planId,
        rustfsIamUser: `u_${suffix}`,
        bucketPrefix,
      })
      .returning();

    if (!user) {
      throw new Error('Failed to insert test user');
    }
    createdUserIds.push(user.id);

    // 1. Insert soft-deleted bucket
    await db.insert(buckets).values({
      userId: user.id,
      displayName: 'media',
      rustfsBucketName,
      quotaBytes: 1024 * 1024,
      deletedAt: new Date(),
    });

    // 2. Insert active bucket with identical displayName and rustfsBucketName -> succeeds
    const [activeBucket] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'media',
        rustfsBucketName,
        quotaBytes: 1024 * 1024,
        deletedAt: null,
      })
      .returning();

    expect(activeBucket?.rustfsBucketName).toBe(rustfsBucketName);
    expect(activeBucket?.deletedAt).toBeNull();

    // 3. Insert second active bucket with same rustfsBucketName (different displayName) -> throws uq_buckets_rustfs_name_active
    await expect(
      db.insert(buckets).values({
        userId: user.id,
        displayName: 'media-alt',
        rustfsBucketName,
        quotaBytes: 1024 * 1024,
        deletedAt: null,
      }),
    ).rejects.toThrow(/uq_buckets_rustfs_name_active/);

    // 4. Insert second active bucket with same (userId, displayName) -> throws uq_buckets_user_display_active
    await expect(
      db.insert(buckets).values({
        userId: user.id,
        displayName: 'media',
        rustfsBucketName: `${bucketPrefix}media-2`,
        quotaBytes: 1024 * 1024,
        deletedAt: null,
      }),
    ).rejects.toThrow(/uq_buckets_user_display_active/);
  });

  it('rejects uppercase email via chk_users_email_lower', async () => {
    const suffix = randomBytes(4).toString('hex');
    await expect(
      db.insert(users).values({
        email: 'Admin@Test.com',
        passwordHash: 'argon2id-hash',
        fullName: 'Upper Email User',
        planId,
        rustfsIamUser: `u_${suffix}`,
        bucketPrefix: `u${suffix}-`,
      }),
    ).rejects.toThrow(/chk_users_email_lower/);
  });

  it('defines idx_buckets_user_active with INCLUDE (quota_bytes, used_bytes_cached)', async () => {
    const result = await db.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'buckets' AND indexname = 'idx_buckets_user_active'`,
    );
    const indexDef = result.rows[0]?.indexdef ?? '';
    expect(indexDef.toLowerCase()).toContain('include (quota_bytes, used_bytes_cached)');
  });

  it('seeds free and pro plans and initial active super_admin idempotently', async () => {
    const env = loadEnv();
    const freePlan = await db.query.plans.findFirst({ where: eq(plans.code, 'free') });
    const proPlan = await db.query.plans.findFirst({ where: eq(plans.code, 'pro') });
    const admin = await db.query.users.findFirst({
      where: eq(users.email, env.SUPER_ADMIN_EMAIL.toLowerCase()),
    });

    expect(freePlan).toMatchObject({
      maxStorageBytes: 5 * 1024 * 1024 * 1024,
      maxBuckets: 3,
      maxAccessKeys: 2,
      maxFileSizeBytes: 100 * 1024 * 1024,
      isActive: true,
      allowVideoHls: false,
      maxVideoTranscodeBytes: null,
      maxVideoDurationSec: null,
    });
    expect(proPlan).toMatchObject({
      maxStorageBytes: 100 * 1024 * 1024 * 1024,
      maxBuckets: 20,
      maxAccessKeys: 10,
      maxFileSizeBytes: 5 * 1024 * 1024 * 1024,
      isActive: true,
      allowVideoHls: true,
      maxVideoTranscodeBytes: 1024 * 1024 * 1024,
      maxVideoDurationSec: 1800,
    });
    expect(admin).toMatchObject({
      role: 'super_admin',
      status: 'active',
    });
    expect(admin?.passwordHash).toContain('$argon2id$');
    expect(admin?.bucketPrefix).toMatch(/^u[0-9a-f]{8}-$/);
  });

  it('enforces plans video HLS defaults and positive check constraints', async () => {
    const [defaultPlan] = await db
      .insert(plans)
      .values({
        code: `vid_def_${randomBytes(4).toString('hex')}`,
        name: 'Video Default Plan',
        maxStorageBytes: 1024 * 1024 * 1024,
        maxBuckets: 2,
        maxAccessKeys: 2,
        maxFileSizeBytes: 50 * 1024 * 1024,
      })
      .returning();

    if (!defaultPlan) {
      throw new Error('Failed to insert default video plan');
    }
    createdPlanIds.push(defaultPlan.id);

    expect(defaultPlan.allowVideoHls).toBe(false);
    expect(defaultPlan.maxVideoTranscodeBytes).toBeNull();
    expect(defaultPlan.maxVideoDurationSec).toBeNull();

    await expect(
      db.insert(plans).values({
        code: `vid_bad_bytes_${randomBytes(4).toString('hex')}`,
        name: 'Bad Video Bytes',
        maxStorageBytes: 1024 * 1024,
        maxBuckets: 1,
        maxAccessKeys: 1,
        maxFileSizeBytes: 1024 * 1024,
        maxVideoTranscodeBytes: 0,
      }),
    ).rejects.toThrow(/chk_plans_max_video_transcode_pos/);

    await expect(
      db.insert(plans).values({
        code: `vid_bad_dur_${randomBytes(4).toString('hex')}`,
        name: 'Bad Video Duration',
        maxStorageBytes: 1024 * 1024,
        maxBuckets: 1,
        maxAccessKeys: 1,
        maxFileSizeBytes: 1024 * 1024,
        maxVideoDurationSec: 0,
      }),
    ).rejects.toThrow(/chk_plans_max_video_duration_pos/);
  });

  it('applies media defaults on buckets and enforces media_api_keys, media_assets, and media_jobs constraints', async () => {
    const suffix = randomBytes(4).toString('hex');
    const bucketPrefix = `u${suffix}-`;
    const [user] = await db
      .insert(users)
      .values({
        email: `media-${suffix}@test.local`,
        passwordHash: 'argon2id-hash',
        fullName: 'Media Tenant',
        planId,
        rustfsIamUser: `u_${suffix}`,
        bucketPrefix,
      })
      .returning();

    if (!user) {
      throw new Error('Failed to insert media test user');
    }
    createdUserIds.push(user.id);

    const [bucket] = await db
      .insert(buckets)
      .values({
        userId: user.id,
        displayName: 'cdn-media',
        rustfsBucketName: `${bucketPrefix}cdn-media`,
        quotaBytes: 10 * 1024 * 1024,
      })
      .returning();

    if (!bucket) {
      throw new Error('Failed to insert media test bucket');
    }

    expect(bucket.autoTranscodeVideo).toBe(false);
    expect(bucket.uploadCorsOrigins).toEqual([]);
    expect(bucket.cdnCorsOrigins).toEqual(['*']);
    expect(bucket.cdnEnabled).toBe(true);

    // media_api_keys: valid insert + unique keyHash
    const keyHash = randomBytes(32).toString('hex');
    const [apiKey] = await db
      .insert(mediaApiKeys)
      .values({
        userId: user.id,
        bucketId: bucket.id,
        name: 'Frontend Upload Key',
        keyPrefix: 'zeno_mk_test1234',
        keyHash,
        webhookSecretEncrypted: 'enc:v1:iv:tag:cipher',
        scopes: ['upload', 'sign_url'],
      })
      .returning();

    expect(apiKey?.status).toBe('active');
    expect(apiKey?.scopes).toEqual(['upload', 'sign_url']);

    await expect(
      db.insert(mediaApiKeys).values({
        userId: user.id,
        bucketId: null,
        name: 'Duplicate Hash Key',
        keyPrefix: 'zeno_mk_dup12345',
        keyHash,
        webhookSecretEncrypted: 'enc:v1:iv:tag:cipher2',
        scopes: ['read_jobs'],
      }),
    ).rejects.toThrow(/media_api_keys_key_hash_unique/);

    // media_assets: valid insert + checks + indexes
    const [asset] = await db
      .insert(mediaAssets)
      .values({
        userId: user.id,
        bucketId: bucket.id,
        objectKey: 'videos/intro.mp4',
        kind: 'video',
        sourceSizeBytes: 2048,
        derivedBucket: 'zeno-media-derived',
        derivedPrefix: `${bucket.id}/asset-1/`,
      })
      .returning();

    if (!asset) {
      throw new Error('Failed to insert media asset');
    }
    expect(asset.derivedBytes).toBe(0);
    expect(asset.hlsStatus).toBe('none');
    expect(asset.hlsRenditions).toEqual([]);

    await expect(
      db.insert(mediaAssets).values({
        userId: user.id,
        bucketId: bucket.id,
        objectKey: 'videos/zero.mp4',
        kind: 'video',
        sourceSizeBytes: 0,
        derivedBucket: 'zeno-media-derived',
        derivedPrefix: `${bucket.id}/asset-zero/`,
      }),
    ).rejects.toThrow(/chk_media_assets_source_size_pos/);

    await expect(
      db.insert(mediaAssets).values({
        userId: user.id,
        bucketId: bucket.id,
        objectKey: 'images/neg.png',
        kind: 'image',
        sourceSizeBytes: 512,
        derivedBucket: 'zeno-media-derived',
        derivedPrefix: `${bucket.id}/asset-neg/`,
        derivedBytes: -1,
      }),
    ).rejects.toThrow(/chk_media_assets_derived_bytes_non_neg/);

    // media_jobs: valid insert + defaults
    const [job] = await db
      .insert(mediaJobs)
      .values({
        assetId: asset.id,
        userId: user.id,
        bucketId: bucket.id,
      })
      .returning();

    expect(job?.jobType).toBe('video_hls');
    expect(job?.status).toBe('pending');
    expect(job?.attempts).toBe(0);
    expect(job?.maxAttempts).toBe(3);

    const assetIndexes = await db.execute<{ indexname: string }>(
      sql`SELECT indexname FROM pg_indexes WHERE tablename = 'media_assets'`,
    );
    expect(assetIndexes.rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining(['idx_media_assets_bucket_key_deleted', 'idx_media_assets_user_deleted']),
    );

    const jobIndexes = await db.execute<{ indexname: string }>(
      sql`SELECT indexname FROM pg_indexes WHERE tablename = 'media_jobs'`,
    );
    expect(jobIndexes.rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining(['idx_media_jobs_status_locked']),
    );
  });

  it('provides safe dev/test media env defaults and rejects dev/placeholder media secrets in production', () => {
    const devEnv = loadEnv({ NODE_ENV: 'test' });
    expect(devEnv.CDN_PUBLIC_ENDPOINT).toBe('http://localhost:8080');
    expect(devEnv.MEDIA_DERIVED_BUCKET).toBe('zeno-media-derived');
    expect(devEnv.MEDIA_CACHE_MAX_BYTES).toBe(1073741824);
    expect(devEnv.MEDIA_SECRET_ENCRYPTION_KEY.length).toBeGreaterThanOrEqual(32);
    expect(devEnv.MEDIA_CDN_HMAC_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(devEnv.MEDIA_INTERNAL_WEBHOOK_SECRET.length).toBeGreaterThanOrEqual(32);

    let missingMediaSecretsErr: unknown;
    try {
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://rustfs_cloud:StrongProdDbPass!99@postgres:5432/rustfs_cloud',
        JWT_ACCESS_SECRET: 'prod-jwt-secret-key-with-at-least-32-characters',
        SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
        RUSTFS_SECRET_KEY: 'prod-rustfs-secret-key',
      });
    } catch (err) {
      missingMediaSecretsErr = err;
    }
    expect(missingMediaSecretsErr).toBeInstanceOf(ZodError);
    expect((missingMediaSecretsErr as ZodError).issues.map((i) => i.path.join('.'))).toEqual(
      expect.arrayContaining([
        'MEDIA_SECRET_ENCRYPTION_KEY',
        'MEDIA_CDN_HMAC_SECRET',
        'MEDIA_INTERNAL_WEBHOOK_SECRET',
      ]),
    );

    let placeholderMediaSecretsErr: unknown;
    try {
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://rustfs_cloud:StrongProdDbPass!99@postgres:5432/rustfs_cloud',
        JWT_ACCESS_SECRET: 'prod-jwt-secret-key-with-at-least-32-characters',
        SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
        RUSTFS_SECRET_KEY: 'prod-rustfs-secret-key',
        MEDIA_SECRET_ENCRYPTION_KEY: 'replace-with-32-char-encryption-key-for-prod',
        MEDIA_CDN_HMAC_SECRET: 'replace-with-32-char-cdn-hmac-secret-for-prod',
        MEDIA_INTERNAL_WEBHOOK_SECRET: 'replace-with-32-char-internal-webhook-secret',
      });
    } catch (err) {
      placeholderMediaSecretsErr = err;
    }
    expect(placeholderMediaSecretsErr).toBeInstanceOf(ZodError);
    expect((placeholderMediaSecretsErr as ZodError).issues.map((i) => i.path.join('.'))).toEqual(
      expect.arrayContaining([
        'MEDIA_SECRET_ENCRYPTION_KEY',
        'MEDIA_CDN_HMAC_SECRET',
        'MEDIA_INTERNAL_WEBHOOK_SECRET',
      ]),
    );

    const validProd = loadEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://rustfs_cloud:StrongProdDbPass!99@postgres:5432/rustfs_cloud',
      JWT_ACCESS_SECRET: 'prod-jwt-secret-key-with-at-least-32-characters',
      SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
      RUSTFS_SECRET_KEY: 'prod-rustfs-secret-key',
      MEDIA_SECRET_ENCRYPTION_KEY: 'prod-media-secret-encryption-key-32-chars-min',
      MEDIA_CDN_HMAC_SECRET: 'prod-media-cdn-hmac-secret-32-chars-minimum',
      MEDIA_INTERNAL_WEBHOOK_SECRET: 'prod-media-internal-webhook-secret-32-chars',
    });
    expect(validProd.NODE_ENV).toBe('production');
  });

  it('includes media secret paths in PINO_REDACT_PATHS', () => {
    expect(PINO_REDACT_PATHS).toEqual(
      expect.arrayContaining(['*.webhookSecret', '*.webhookSecretEncrypted', '*.apiKey']),
    );
  });
});
