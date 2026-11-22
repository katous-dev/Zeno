import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../../config/env';
import * as schema from '../schema';
import { buckets, plans, users } from '../schema';

describe('database schema constraints', () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let planId: string;
  const createdUserIds: string[] = [];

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
  });

  afterAll(async () => {
    if (db && createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        await db.delete(buckets).where(eq(buckets.userId, uid));
        await db.delete(users).where(eq(users.id, uid));
      }
    }
    if (db && planId) {
      await db.delete(plans).where(eq(plans.id, planId));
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
    });
    expect(proPlan).toMatchObject({
      maxStorageBytes: 100 * 1024 * 1024 * 1024,
      maxBuckets: 20,
      maxAccessKeys: 10,
      maxFileSizeBytes: 5 * 1024 * 1024 * 1024,
      isActive: true,
    });
    expect(admin).toMatchObject({
      role: 'super_admin',
      status: 'active',
    });
    expect(admin?.passwordHash).toContain('$argon2id$');
    expect(admin?.bucketPrefix).toMatch(/^u[0-9a-f]{8}-$/);
  });
});
