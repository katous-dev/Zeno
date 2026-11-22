import { describe, expect, it } from 'vitest';
import {
  type AdminSystemStatsDto,
  type ApiErrorResponse,
  type AuditLogDto,
  type ErrorCode,
  type PaginatedResponse,
  type PlanDto,
  type TenantSummaryDto,
  bucketDisplayNameSchema,
  createAccessKeySchema,
  createBucketSchema,
  folderPrefixSchema,
  initMultipartSchema,
  listAuditLogsQuerySchema,
  listTenantsQuerySchema,
  loginSchema,
  objectKeySchema,
  registerSchema,
  signPartSchema,
  updateTenantQuotaSchema,
} from '../index';

describe('shared validation schemas', () => {
  it('accepts valid 3-40 char DNS bucket names and rejects 1-2 char, --, uppercase, underscores, IP', () => {
    expect(bucketDisplayNameSchema.safeParse('app').success).toBe(true);
    expect(bucketDisplayNameSchema.safeParse('static-assets-2026').success).toBe(true);
    expect(bucketDisplayNameSchema.safeParse('a'.repeat(40)).success).toBe(true);
    expect(bucketDisplayNameSchema.safeParse('a'.repeat(41)).success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('a').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('db').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('my--bucket').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('MyBucket').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('my_bucket').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('192.168.1.1').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('-leading').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('trailing-').success).toBe(false);
  });

  it('rejects path traversal, leading slash, double slash, and control chars in object keys', () => {
    expect(objectKeySchema.safeParse('banners/hero.webp').success).toBe(true);
    expect(objectKeySchema.safeParse('docs/Báo cáo Q4.pdf').success).toBe(true);
    expect(objectKeySchema.safeParse('a'.repeat(1024)).success).toBe(true);
    expect(objectKeySchema.safeParse('a'.repeat(1025)).success).toBe(false);
    expect(objectKeySchema.safeParse('🚀'.repeat(256)).success).toBe(true);
    expect(objectKeySchema.safeParse(`${'🚀'.repeat(256)}a`).success).toBe(false);
    expect(objectKeySchema.safeParse('').success).toBe(false);
    expect(objectKeySchema.safeParse('/leading.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('a//b.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('..').success).toBe(false);
    expect(objectKeySchema.safeParse('../secret.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('a/../secret.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('a/..').success).toBe(false);
    expect(objectKeySchema.safeParse('bad\x00name.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('bad\x7fname.txt').success).toBe(false);
  });

  it('normalizes folderPrefixSchema with trailing slash and rejects unsafe prefixes', () => {
    const normalized = folderPrefixSchema.safeParse('  banners/2026 ');
    expect(normalized).toEqual({ success: true, data: 'banners/2026/' });
    expect(folderPrefixSchema.safeParse('banners/')).toEqual({ success: true, data: 'banners/' });
    expect(folderPrefixSchema.safeParse('').success).toBe(false);
    expect(folderPrefixSchema.safeParse('/').success).toBe(false);
    expect(folderPrefixSchema.safeParse('/banners/').success).toBe(false);
    expect(folderPrefixSchema.safeParse('banners//sub').success).toBe(false);
    expect(folderPrefixSchema.safeParse('banners/..').success).toBe(false);
  });

  it('rejects multipart init below 5 MiB S3 minimum and validates signPartSchema bounds', () => {
    expect(
      initMultipartSchema.safeParse({
        key: 'big.bin',
        contentType: 'application/octet-stream',
        declaredSize: 5_242_879,
      }).success,
    ).toBe(false);
    expect(
      initMultipartSchema.safeParse({
        key: 'big.bin',
        contentType: 'application/octet-stream',
        declaredSize: 5_242_880,
      }).success,
    ).toBe(true);

    expect(signPartSchema.safeParse({ uploadId: 'u1', partNumber: 0 }).success).toBe(false);
    expect(signPartSchema.safeParse({ uploadId: 'u1', partNumber: 1 }).success).toBe(true);
    expect(signPartSchema.safeParse({ uploadId: 'u1', partNumber: 10_000 }).success).toBe(true);
    expect(signPartSchema.safeParse({ uploadId: 'u1', partNumber: 10_001 }).success).toBe(false);
  });

  it('validates auth, bucket, access-key, admin DTO schemas and API contract types', () => {
    const reg = registerSchema.safeParse({
      email: '  Alice@Example.COM ',
      password: 'Password123!',
      fullName: ' Alice Nguyen ',
    });
    expect(reg).toEqual({
      success: true,
      data: {
        email: 'alice@example.com',
        password: 'Password123!',
        fullName: 'Alice Nguyen',
      },
    });
    expect(loginSchema.safeParse({ email: 'alice@example.com', password: 'x' }).success).toBe(true);

    expect(
      createBucketSchema.safeParse({ displayName: 'media-2026', quotaBytes: 1_073_741_824 })
        .success,
    ).toBe(true);

    const keyParsed = createAccessKeySchema.safeParse({
      name: 'CI Deploy Key',
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect(keyParsed.success).toBe(true);
    if (keyParsed.success) {
      expect(keyParsed.data.scope).toBe('read_write');
    }

    expect(updateTenantQuotaSchema.safeParse({}).success).toBe(false);
    expect(
      updateTenantQuotaSchema.safeParse({
        customStorageBytes: null,
        autoRebalance: true,
      }).success,
    ).toBe(true);

    const page: PaginatedResponse<{ id: string }> = { data: [{ id: '1' }], nextCursor: null };
    const auditEntry: AuditLogDto = {
      id: '42',
      actorUserId: null,
      targetUserId: null,
      action: 'auth.token_reuse_detected',
      resourceType: 'auth_session',
      resourceId: null,
      metadata: {},
      ipAddress: null,
      userAgent: null,
      createdAt: '2026-11-22T00:00:00.000Z',
    };
    expect(auditEntry.id).toBe('42');
    expect(listAuditLogsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listTenantsQuerySchema.parse({ cursor: '', limit: '20', search: '  ' })).toEqual({
      cursor: undefined,
      limit: 20,
      search: undefined,
    });
    const samplePlan: PlanDto = {
      id: '00000000-0000-4000-8000-000000000001',
      code: 'free',
      name: 'Free',
      maxStorageBytes: 5_368_709_120,
      maxBuckets: 3,
      maxAccessKeys: 5,
      maxFileSizeBytes: 1_073_741_824,
      isActive: true,
    };
    const sampleStats: AdminSystemStatsDto = {
      clusterHealthy: true,
      rustfsHealthy: true,
      redisHealthy: true,
      totalUsedBytes: 0,
      totalAllocatedQuotaBytes: 0,
      totalEffectiveLimitBytes: 5_368_709_120,
      totalBuckets: 0,
      publicBuckets: 0,
      totalTenants: 1,
      activeTenants: 1,
      suspendedTenants: 0,
      pendingTenants: 0,
      overQuotaTenants: 0,
    };
    const sampleTenant: TenantSummaryDto = {
      id: '00000000-0000-4000-8000-000000000002',
      email: 'alice@example.com',
      fullName: 'Alice',
      role: 'user',
      status: 'active',
      planId: samplePlan.id,
      planCode: samplePlan.code,
      planName: samplePlan.name,
      customStorageBytes: null,
      effectiveStorageLimitBytes: samplePlan.maxStorageBytes,
      usedBytes: 0,
      allocatedQuotaBytes: 0,
      activeBucketCount: 0,
      isOverQuota: false,
      rustfsIamUser: 'u_12345678',
      bucketPrefix: 'u12345678-',
      iamProvisionedAt: '2026-11-22T00:00:00.000Z',
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
    };
    expect(sampleStats.clusterHealthy).toBe(true);
    expect(sampleTenant.planCode).toBe('free');
    expect(listAuditLogsQuerySchema.safeParse({ cursor: '123', limit: '25' }).success).toBe(true);
    expect(listAuditLogsQuerySchema.safeParse({ cursor: '0' }).success).toBe(false);
    expect(listAuditLogsQuerySchema.safeParse({ cursor: 'abc' }).success).toBe(false);
    expect(
      listAuditLogsQuerySchema.safeParse({ cursor: '99999999999999999999999' }).success,
    ).toBe(false);
    const code: ErrorCode = 'BUCKET_NOT_EMPTY';
    const err: ApiErrorResponse = { error: { code, message: 'Bucket is not empty' } };
    expect(page.data).toHaveLength(1);
    expect(err.error.code).toBe('BUCKET_NOT_EMPTY');
  });
});
