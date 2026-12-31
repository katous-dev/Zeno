import { Inject, Injectable } from '@nestjs/common';
import {
  type BucketDto,
  type CreateBucketInput,
  type EmptyBucketInput,
  type PaginatedResponse,
  type StorageOverviewDto,
  type UpdateBucketMediaSettingsInput,
  type UpdateBucketPublicAccessInput,
  type UpdateBucketQuotaInput,
  createBucketSchema,
  emptyBucketSchema,
  updateBucketMediaSettingsSchema,
  updateBucketPublicAccessSchema,
  updateBucketQuotaSchema,
} from '@rustfs-cloud/shared';
import { and, count, desc, eq, isNull } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { DRIZZLE_DB, type DrizzleDb } from '../../infrastructure/database/database.module';
import { accessKeys, buckets, plans, users } from '../../infrastructure/database/schema';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RustfsAdminService } from '../../infrastructure/rustfs/rustfs-admin.client';
import { RustfsS3Service } from '../../infrastructure/rustfs/rustfs-s3.client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { MediaLifecycleService } from '../media/media-lifecycle.service';

export const BUCKET_IDEMPOTENCY_TTL_SECONDS = 300;
export const USAGE_SYNC_RATE_LIMIT_TTL_SECONDS = 60;
export const OVERVIEW_CACHE_TTL_SECONDS = 45;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RequestMeta {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface CreateBucketOptions extends RequestMeta {
  idempotencyKey?: string;
}

type BucketRow = typeof buckets.$inferSelect;
type UserRow = typeof users.$inferSelect;

interface QuotaRebalanceItem {
  id: string;
  rustfsBucketName: string;
  quotaBytes: number;
  usedBytes: number;
}

function isPgUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  return (err as { code?: string }).code === '23505';
}

function toBucketDto(row: BucketRow): BucketDto {
  return {
    id: row.id,
    userId: row.userId,
    displayName: row.displayName,
    rustfsBucketName: row.rustfsBucketName,
    quotaBytes: row.quotaBytes,
    usedBytesCached: row.usedBytesCached,
    objectCountCached: row.objectCountCached,
    usageSyncedAt: row.usageSyncedAt ? row.usageSyncedAt.toISOString() : null,
    isPublicRead: row.isPublicRead,
    publicAccessBlock: row.publicAccessBlock,
    autoTranscodeVideo: row.autoTranscodeVideo,
    uploadCorsOrigins: row.uploadCorsOrigins,
    cdnCorsOrigins: row.cdnCorsOrigins,
    cdnEnabled: row.cdnEnabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function shrinkQuotasToFit(
  items: QuotaRebalanceItem[],
  effectiveLimit: number,
): Map<string, number> {
  const result = new Map<string, number>();
  if (items.length === 0) {
    return result;
  }

  const floors = items.map((item) => Math.max(Math.trunc(item.usedBytes), 1));
  const sumFloors = floors.reduce((sum, val) => sum + val, 0);

  if (sumFloors > effectiveLimit) {
    const adjusted = [...floors];
    let excess = sumFloors - effectiveLimit;
    const indicesByFloorDesc = adjusted
      .map((val, idx) => ({ val, idx }))
      .sort((a, b) => b.val - a.val);

    for (const entry of indicesByFloorDesc) {
      if (excess <= 0) {
        break;
      }
      const current = adjusted[entry.idx] ?? 1;
      const reducible = Math.max(current - 1, 0);
      const cut = Math.min(reducible, excess);
      adjusted[entry.idx] = current - cut;
      excess -= cut;
    }

    items.forEach((item, idx) => {
      result.set(item.id, adjusted[idx] ?? 1);
    });
    return result;
  }

  const remainingHeadroom = effectiveLimit - sumFloors;
  const prevExtras = items.map((item, idx) => Math.max(item.quotaBytes - (floors[idx] ?? 1), 0));
  const totalPrevExtra = prevExtras.reduce((sum, val) => sum + val, 0);

  if (remainingHeadroom === 0 || totalPrevExtra === 0) {
    items.forEach((item, idx) => {
      result.set(item.id, floors[idx] ?? 1);
    });
    return result;
  }

  const allocated = items.map((_, idx) => {
    const floor = floors[idx] ?? 1;
    const prevExtra = prevExtras[idx] ?? 0;
    const scaledExtra = Number(
      (BigInt(remainingHeadroom) * BigInt(prevExtra)) / BigInt(totalPrevExtra),
    );
    return floor + scaledExtra;
  });

  let leftover = remainingHeadroom - allocated.reduce((sum, val, idx) => sum + (val - (floors[idx] ?? 1)), 0);
  for (let idx = 0; idx < items.length && leftover > 0; idx++) {
    const item = items[idx];
    const current = allocated[idx];
    if (item && current !== undefined && current < item.quotaBytes) {
      allocated[idx] = current + 1;
      leftover -= 1;
    }
  }

  items.forEach((item, idx) => {
    result.set(item.id, allocated[idx] ?? 1);
  });

  return result;
}

@Injectable()
export class BucketsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(RustfsS3Service) private readonly rustfsS3: RustfsS3Service,
    @Inject(RustfsAdminService) private readonly rustfsAdmin: RustfsAdminService,
    @Inject(AuditLogsService) private readonly auditLogsService: AuditLogsService,
    @Inject(MediaLifecycleService) private readonly mediaLifecycle: MediaLifecycleService,
    @Inject(ENV_CONFIG) private readonly env: EnvConfig,
  ) {}

  private overviewCacheKey(userId: string): string {
    return `usage:overview:${userId}`;
  }

  private idempotencyCacheKey(userId: string, key: string): string {
    return `idem:bucket:${userId}:${key}`;
  }

  private syncRateLimitKey(userId: string): string {
    return `usage:sync_rl:${userId}`;
  }

  async invalidateOverviewCache(userId: string): Promise<void> {
    await this.redis.del(this.overviewCacheKey(userId));
  }

  private async requireNonSuspendedUser(userId: string): Promise<UserRow> {
    const user = await this.db.query.users.findFirst({
      where: eq(users.id, userId),
    });
    if (!user) {
      throw new AppError('UNAUTHORIZED', 401, 'User account not found');
    }
    if (user.status === 'pending') {
      throw new AppError('EMAIL_NOT_VERIFIED', 403, 'Email address has not been verified');
    }
    if (user.status !== 'active') {
      throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
    }
    return user;
  }

  async verifyOwnership(
    userId: string,
    bucketId: string,
  ): Promise<{ bucket: BucketRow; user: UserRow }> {
    if (!UUID_REGEX.test(bucketId)) {
      throw new AppError('NOT_FOUND', 404, 'Bucket not found');
    }

    const user = await this.requireNonSuspendedUser(userId);
    const bucket = await this.db.query.buckets.findFirst({
      where: and(eq(buckets.id, bucketId), isNull(buckets.deletedAt)),
    });

    if (!bucket) {
      throw new AppError('NOT_FOUND', 404, 'Bucket not found');
    }

    if (bucket.userId !== userId || !bucket.rustfsBucketName.startsWith(user.bucketPrefix)) {
      throw new AppError('FORBIDDEN', 403, 'Access denied to this bucket');
    }

    return { bucket, user };
  }

  async listBuckets(userId: string): Promise<PaginatedResponse<BucketDto>> {
    await this.requireNonSuspendedUser(userId);

    const rows = await this.db
      .select()
      .from(buckets)
      .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)))
      .orderBy(desc(buckets.createdAt));

    return {
      data: rows.map(toBucketDto),
      nextCursor: null,
    };
  }

  async getOverview(userId: string): Promise<StorageOverviewDto> {
    const user = await this.requireNonSuspendedUser(userId);
    const cacheKey = this.overviewCacheKey(userId);

    const cached = await this.redis.get(cacheKey);
    if (cached !== null) {
      return JSON.parse(cached) as StorageOverviewDto;
    }

    const [plan, activeBuckets, [keyCountRow], totalDerivedBytes] = await Promise.all([
      this.db.query.plans.findFirst({ where: eq(plans.id, user.planId) }),
      this.db
        .select()
        .from(buckets)
        .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt))),
      this.db
        .select({ total: count() })
        .from(accessKeys)
        .where(and(eq(accessKeys.userId, userId), eq(accessKeys.status, 'active'))),
      this.mediaLifecycle.getTenantDerivedBytes(this.db, userId),
    ]);

    if (!plan) {
      throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
    }

    let totalUsedBytes = 0;
    let totalAllocatedQuotaBytes = 0;
    let totalObjectCount = 0;
    let latestSyncMs: number | null = null;

    for (const b of activeBuckets) {
      totalUsedBytes += b.usedBytesCached;
      totalAllocatedQuotaBytes += b.quotaBytes;
      totalObjectCount += b.objectCountCached;
      if (b.usageSyncedAt) {
        const ms = b.usageSyncedAt.getTime();
        if (latestSyncMs === null || ms > latestSyncMs) {
          latestSyncMs = ms;
        }
      }
    }

    const overview: StorageOverviewDto = {
      totalUsedBytes,
      totalDerivedBytes,
      totalAllocatedQuotaBytes,
      totalObjectCount,
      effectiveStorageLimitBytes: user.customStorageBytes ?? plan.maxStorageBytes,
      maxBuckets: plan.maxBuckets,
      activeBucketCount: activeBuckets.length,
      maxAccessKeys: plan.maxAccessKeys,
      activeAccessKeyCount: Number(keyCountRow?.total ?? 0),
      maxFileSizeBytes: plan.maxFileSizeBytes,
      planCode: plan.code,
      planName: plan.name,
      isOverQuota: user.isOverQuota,
      s3Endpoint: this.env.RUSTFS_PUBLIC_ENDPOINT,
      s3Region: this.env.RUSTFS_REGION,
      cdnEndpoint: this.env.CDN_PUBLIC_ENDPOINT,
      bucketPrefix: user.bucketPrefix,
      lastSyncedAt: latestSyncMs !== null ? new Date(latestSyncMs).toISOString() : null,
    };

    await this.redis.setEx(cacheKey, OVERVIEW_CACHE_TTL_SECONDS, JSON.stringify(overview));
    return overview;
  }

  async createBucket(
    userId: string,
    rawInput: CreateBucketInput,
    opts?: CreateBucketOptions,
  ): Promise<BucketDto> {
    const parsed = createBucketSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;

    const idemKey = opts?.idempotencyKey?.trim() || undefined;
    if (idemKey) {
      if (idemKey.length > 128) {
        throw new AppError(
          'VALIDATION_ERROR',
          400,
          'Idempotency-Key must be at most 128 characters',
        );
      }
      const cached = await this.redis.get(this.idempotencyCacheKey(userId, idemKey));
      if (cached !== null) {
        return JSON.parse(cached) as BucketDto;
      }
    }

    const lockResult = await this.redis.withUserLock(userId, async () => {
      if (idemKey) {
        const cachedInsideLock = await this.redis.get(this.idempotencyCacheKey(userId, idemKey));
        if (cachedInsideLock !== null) {
          return { dto: JSON.parse(cachedInsideLock) as BucketDto, cached: true };
        }
      }

      // Phase 1: Short DB FOR UPDATE validation (no RustFS calls inside transaction)
      const { rustfsBucketName } = await this.db.transaction(async (tx) => {
        const [lockedUser] = await tx
          .select()
          .from(users)
          .where(eq(users.id, userId))
          .for('update');

        if (!lockedUser) {
          throw new AppError('UNAUTHORIZED', 401, 'User account not found');
        }
        if (lockedUser.status === 'pending') {
          throw new AppError('EMAIL_NOT_VERIFIED', 403, 'Email address has not been verified');
        }
        if (lockedUser.status !== 'active') {
          throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
        }
        if (lockedUser.isOverQuota) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            403,
            'Cannot create bucket while account is over storage quota',
          );
        }

        const [plan] = await tx.select().from(plans).where(eq(plans.id, lockedUser.planId));
        if (!plan) {
          throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
        }

        const activeBuckets = await tx
          .select()
          .from(buckets)
          .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

        if (activeBuckets.length >= plan.maxBuckets) {
          throw new AppError(
            'BUCKET_LIMIT_REACHED',
            403,
            `Maximum limit of ${plan.maxBuckets} buckets reached`,
          );
        }

        const nextRustfsBucketName = `${lockedUser.bucketPrefix}${input.displayName}`;
        if (
          activeBuckets.some(
            (b) =>
              b.displayName === input.displayName || b.rustfsBucketName === nextRustfsBucketName,
          )
        ) {
          throw new AppError(
            'BUCKET_ALREADY_EXISTS',
            409,
            `Bucket "${input.displayName}" already exists`,
          );
        }

        const effectiveLimit = lockedUser.customStorageBytes ?? plan.maxStorageBytes;
        const currentAllocated = activeBuckets.reduce((sum, b) => sum + b.quotaBytes, 0);
        if (currentAllocated + input.quotaBytes > effectiveLimit) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            403,
            'Requested bucket quota exceeds available plan storage limit',
          );
        }

        return { rustfsBucketName: nextRustfsBucketName };
      });

      // Phase 2: External RustFS provisioning outside PostgreSQL connection/transaction
      let createdOnRustfs = false;
      try {
        await this.rustfsS3.createBucketWithDefaults(rustfsBucketName);
        createdOnRustfs = true;
        await this.rustfsAdmin.setBucketHardQuota(rustfsBucketName, input.quotaBytes);

        // Phase 3: Short DB FOR UPDATE commit
        const created = await this.db.transaction(async (tx) => {
          const [lockedUser] = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update');

          if (!lockedUser) {
            throw new AppError('UNAUTHORIZED', 401, 'User account not found');
          }
          if (lockedUser.status === 'pending') {
            throw new AppError('EMAIL_NOT_VERIFIED', 403, 'Email address has not been verified');
          }
          if (lockedUser.status !== 'active') {
            throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
          }
          if (lockedUser.isOverQuota) {
            throw new AppError(
              'QUOTA_EXCEEDED',
              403,
              'Cannot create bucket while account is over storage quota',
            );
          }

          const [plan] = await tx.select().from(plans).where(eq(plans.id, lockedUser.planId));
          if (!plan) {
            throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
          }

          const activeBuckets = await tx
            .select()
            .from(buckets)
            .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

          if (activeBuckets.length >= plan.maxBuckets) {
            throw new AppError(
              'BUCKET_LIMIT_REACHED',
              403,
              `Maximum limit of ${plan.maxBuckets} buckets reached`,
            );
          }

          const effectiveLimit = lockedUser.customStorageBytes ?? plan.maxStorageBytes;
          const currentAllocated = activeBuckets.reduce((sum, b) => sum + b.quotaBytes, 0);
          if (currentAllocated + input.quotaBytes > effectiveLimit) {
            throw new AppError(
              'QUOTA_EXCEEDED',
              403,
              'Requested bucket quota exceeds available plan storage limit',
            );
          }

          const now = new Date();
          const [inserted] = await tx
            .insert(buckets)
            .values({
              userId,
              displayName: input.displayName,
              rustfsBucketName,
              quotaBytes: input.quotaBytes,
              usedBytesCached: 0,
              objectCountCached: 0,
              usageSyncedAt: now,
              isPublicRead: false,
              publicAccessBlock: true,
            })
            .returning();

          if (!inserted) {
            throw new AppError('INTERNAL_ERROR', 500, 'Failed to persist bucket record');
          }

          return inserted;
        });

        const dto = toBucketDto(created);
        if (idemKey) {
          await this.redis.setEx(
            this.idempotencyCacheKey(userId, idemKey),
            BUCKET_IDEMPOTENCY_TTL_SECONDS,
            JSON.stringify(dto),
          );
        }

        return { dto, cached: false };
      } catch (err) {
        if (createdOnRustfs) {
          try {
            await this.rustfsS3.deleteBucket(rustfsBucketName);
          } catch {
            // Best-effort compensating rollback; preserve original error
          }
        }
        if (isPgUniqueViolation(err)) {
          throw new AppError(
            'BUCKET_ALREADY_EXISTS',
            409,
            `Bucket "${input.displayName}" already exists`,
          );
        }
        throw err;
      }
    });

    if (lockResult.cached) {
      return lockResult.dto;
    }

    const dto = lockResult.dto;
    await this.invalidateOverviewCache(userId);

    await this.auditLogsService.record({
      actorUserId: userId,
      targetUserId: userId,
      action: 'bucket.create',
      resourceType: 'bucket',
      resourceId: dto.id,
      metadata: {
        displayName: dto.displayName,
        rustfsBucketName: dto.rustfsBucketName,
        quotaBytes: dto.quotaBytes,
      },
      ipAddress: opts?.ipAddress ?? undefined,
      userAgent: opts?.userAgent ?? undefined,
    });

    return dto;
  }

  async updateBucketQuota(
    userId: string,
    bucketId: string,
    rawInput: UpdateBucketQuotaInput,
    meta?: RequestMeta,
  ): Promise<BucketDto> {
    const parsed = updateBucketQuotaSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;

    if (!UUID_REGEX.test(bucketId)) {
      throw new AppError('NOT_FOUND', 404, 'Bucket not found');
    }

    const { updatedRow, previousQuotaBytes } = await this.redis.withUserLock(userId, async () => {
      // Phase 1: Short DB FOR UPDATE validation (no RustFS calls inside transaction)
      const { rustfsBucketName, prevQuota } = await this.db.transaction(async (tx) => {
        const [lockedUser] = await tx
          .select()
          .from(users)
          .where(eq(users.id, userId))
          .for('update');

        if (!lockedUser) {
          throw new AppError('UNAUTHORIZED', 401, 'User account not found');
        }
        if (lockedUser.status === 'pending') {
          throw new AppError('EMAIL_NOT_VERIFIED', 403, 'Email address has not been verified');
        }
        if (lockedUser.status !== 'active') {
          throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
        }
        if (lockedUser.isOverQuota) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            403,
            'Cannot modify bucket quota while account is over storage quota',
          );
        }

        const [bucket] = await tx
          .select()
          .from(buckets)
          .where(and(eq(buckets.id, bucketId), isNull(buckets.deletedAt)));

        if (!bucket) {
          throw new AppError('NOT_FOUND', 404, 'Bucket not found');
        }
        if (
          bucket.userId !== userId ||
          !bucket.rustfsBucketName.startsWith(lockedUser.bucketPrefix)
        ) {
          throw new AppError('FORBIDDEN', 403, 'Access denied to this bucket');
        }

        if (input.quotaBytes < bucket.usedBytesCached) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            403,
            'Bucket quota cannot be smaller than currently used storage',
          );
        }

        const [plan] = await tx.select().from(plans).where(eq(plans.id, lockedUser.planId));
        if (!plan) {
          throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
        }

        const activeBuckets = await tx
          .select()
          .from(buckets)
          .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

        const effectiveLimit = lockedUser.customStorageBytes ?? plan.maxStorageBytes;
        const otherAllocated = activeBuckets
          .filter((b) => b.id !== bucket.id)
          .reduce((sum, b) => sum + b.quotaBytes, 0);

        if (
          input.quotaBytes >= bucket.quotaBytes &&
          otherAllocated + input.quotaBytes > effectiveLimit
        ) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            403,
            'Updated bucket quota exceeds available plan storage limit',
          );
        }

        return { rustfsBucketName: bucket.rustfsBucketName, prevQuota: bucket.quotaBytes };
      });

      // Phase 2: RustFS Hard Quota update outside PostgreSQL transaction
      await this.rustfsAdmin.setBucketHardQuota(rustfsBucketName, input.quotaBytes);

      // Phase 3: Short DB FOR UPDATE commit with compensating RustFS rollback on failure
      try {
        const updated = await this.db.transaction(async (tx) => {
          const [lockedUser] = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update');

          if (!lockedUser || lockedUser.status !== 'active') {
            throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is not active');
          }

          const [row] = await tx
            .update(buckets)
            .set({
              quotaBytes: input.quotaBytes,
              updatedAt: new Date(),
            })
            .where(and(eq(buckets.id, bucketId), isNull(buckets.deletedAt)))
            .returning();

          if (!row) {
            throw new AppError('NOT_FOUND', 404, 'Bucket not found');
          }

          return row;
        });

        return { updatedRow: updated, previousQuotaBytes: prevQuota };
      } catch (dbErr) {
        try {
          await this.rustfsAdmin.setBucketHardQuota(rustfsBucketName, prevQuota);
        } catch {
          // Best-effort restore of previous RustFS quota
        }
        throw dbErr;
      }
    });

    await this.invalidateOverviewCache(userId);
    await this.auditLogsService.record({
      actorUserId: userId,
      targetUserId: userId,
      action: 'bucket.update_quota',
      resourceType: 'bucket',
      resourceId: updatedRow.id,
      metadata: {
        rustfsBucketName: updatedRow.rustfsBucketName,
        previousQuotaBytes,
        quotaBytes: updatedRow.quotaBytes,
      },
      ipAddress: meta?.ipAddress ?? undefined,
      userAgent: meta?.userAgent ?? undefined,
    });

    return toBucketDto(updatedRow);
  }

  async updateBucketPublicAccess(
    userId: string,
    bucketId: string,
    rawInput: UpdateBucketPublicAccessInput,
    meta?: RequestMeta,
  ): Promise<BucketDto> {
    const parsed = updateBucketPublicAccessSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;

    const updated = await this.redis.withUserLock(userId, async () => {
      const { bucket } = await this.verifyOwnership(userId, bucketId);
      await this.rustfsS3.setPublicReadPolicy(bucket.rustfsBucketName, input.isPublicRead);

      const [row] = await this.db
        .update(buckets)
        .set({
          isPublicRead: input.isPublicRead,
          publicAccessBlock: !input.isPublicRead,
          updatedAt: new Date(),
        })
        .where(and(eq(buckets.id, bucket.id), isNull(buckets.deletedAt)))
        .returning();

      if (!row) {
        throw new AppError('NOT_FOUND', 404, 'Bucket not found');
      }
      return row;
    });

    await this.invalidateOverviewCache(userId);
    await this.redis.invalidateBucketMediaMetaCache(updated.rustfsBucketName);
    await this.auditLogsService.record({
      actorUserId: userId,
      targetUserId: userId,
      action: 'bucket.update_public_access',
      resourceType: 'bucket',
      resourceId: updated.id,
      metadata: {
        rustfsBucketName: updated.rustfsBucketName,
        isPublicRead: updated.isPublicRead,
      },
      ipAddress: meta?.ipAddress ?? undefined,
      userAgent: meta?.userAgent ?? undefined,
    });

    return toBucketDto(updated);
  }

  async updateBucketMediaSettings(
    userId: string,
    bucketId: string,
    rawInput: UpdateBucketMediaSettingsInput,
    meta?: RequestMeta,
  ): Promise<BucketDto> {
    const parsed = updateBucketMediaSettingsSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;

    if (!UUID_REGEX.test(bucketId)) {
      throw new AppError('NOT_FOUND', 404, 'Bucket not found');
    }

    const nextUploadCorsOrigins =
      input.uploadCorsOrigins !== undefined
        ? Array.from(new Set(input.uploadCorsOrigins))
        : undefined;
    const nextCdnCorsOrigins =
      input.cdnCorsOrigins !== undefined ? Array.from(new Set(input.cdnCorsOrigins)) : undefined;

    const updated = await this.redis.withUserLock(userId, async () => {
      // Phase 1: Short DB FOR UPDATE ownership & status check (no RustFS calls inside transaction)
      const { rustfsBucketName, previousUploadCorsOrigins } = await this.db.transaction(
        async (tx) => {
          const [lockedUser] = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update');

          if (!lockedUser) {
            throw new AppError('UNAUTHORIZED', 401, 'User account not found');
          }
          if (lockedUser.status === 'pending') {
            throw new AppError('EMAIL_NOT_VERIFIED', 403, 'Email address has not been verified');
          }
          if (lockedUser.status !== 'active') {
            throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
          }

          const [bucket] = await tx
            .select()
            .from(buckets)
            .where(and(eq(buckets.id, bucketId), isNull(buckets.deletedAt)));

          if (!bucket) {
            throw new AppError('NOT_FOUND', 404, 'Bucket not found');
          }
          if (
            bucket.userId !== userId ||
            !bucket.rustfsBucketName.startsWith(lockedUser.bucketPrefix)
          ) {
            throw new AppError('FORBIDDEN', 403, 'Access denied to this bucket');
          }

          return {
            rustfsBucketName: bucket.rustfsBucketName,
            previousUploadCorsOrigins: bucket.uploadCorsOrigins,
          };
        },
      );

      // Phase 2: External RustFS PutBucketCors outside PostgreSQL transaction
      const shouldSyncCors = nextUploadCorsOrigins !== undefined;
      if (shouldSyncCors) {
        await this.rustfsS3.syncBucketCors(rustfsBucketName, nextUploadCorsOrigins);
      }

      // Phase 3: Short DB FOR UPDATE commit with compensating RustFS CORS rollback on failure
      try {
        return await this.db.transaction(async (tx) => {
          const [lockedUser] = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update');

          if (!lockedUser || lockedUser.status !== 'active') {
            throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is not active');
          }

          const [row] = await tx
            .update(buckets)
            .set({
              ...(input.autoTranscodeVideo !== undefined
                ? { autoTranscodeVideo: input.autoTranscodeVideo }
                : {}),
              ...(nextUploadCorsOrigins !== undefined
                ? { uploadCorsOrigins: nextUploadCorsOrigins }
                : {}),
              ...(nextCdnCorsOrigins !== undefined ? { cdnCorsOrigins: nextCdnCorsOrigins } : {}),
              ...(input.cdnEnabled !== undefined ? { cdnEnabled: input.cdnEnabled } : {}),
              updatedAt: new Date(),
            })
            .where(and(eq(buckets.id, bucketId), isNull(buckets.deletedAt)))
            .returning();

          if (!row) {
            throw new AppError('NOT_FOUND', 404, 'Bucket not found');
          }

          return row;
        });
      } catch (dbErr) {
        if (shouldSyncCors) {
          try {
            await this.rustfsS3.syncBucketCors(rustfsBucketName, previousUploadCorsOrigins);
          } catch {
            // Best-effort restore of previous RustFS CORS configuration
          }
        }
        throw dbErr;
      }
    });

    await this.invalidateOverviewCache(userId);
    await this.redis.invalidateBucketMediaMetaCache(updated.rustfsBucketName);
    await this.auditLogsService.record({
      actorUserId: userId,
      targetUserId: userId,
      action: 'bucket.media_settings_update',
      resourceType: 'bucket',
      resourceId: updated.id,
      metadata: {
        rustfsBucketName: updated.rustfsBucketName,
        autoTranscodeVideo: updated.autoTranscodeVideo,
        uploadCorsOrigins: updated.uploadCorsOrigins,
        cdnCorsOrigins: updated.cdnCorsOrigins,
        cdnEnabled: updated.cdnEnabled,
      },
      ipAddress: meta?.ipAddress ?? undefined,
      userAgent: meta?.userAgent ?? undefined,
    });

    return toBucketDto(updated);
  }

  async emptyBucket(
    userId: string,
    bucketId: string,
    rawInput: EmptyBucketInput,
    meta?: RequestMeta,
  ): Promise<{ ok: true }> {
    const parsed = emptyBucketSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;

    const bucket = await this.redis.withUserLock(userId, async () => {
      const { bucket: ownedBucket } = await this.verifyOwnership(userId, bucketId);
      if (input.confirmName !== ownedBucket.rustfsBucketName) {
        throw new AppError(
          'VALIDATION_ERROR',
          400,
          `Confirmation name must match "${ownedBucket.rustfsBucketName}"`,
        );
      }

      await this.rustfsS3.emptyBucketAll(ownedBucket.rustfsBucketName);

      const now = new Date();
      await this.db
        .update(buckets)
        .set({
          usedBytesCached: 0,
          objectCountCached: 0,
          usageSyncedAt: now,
          updatedAt: now,
        })
        .where(eq(buckets.id, ownedBucket.id));

      await this.mediaLifecycle.cleanupDerivedAssetsForBucket(ownedBucket.id);

      return ownedBucket;
    });

    await this.invalidateOverviewCache(userId);
    await this.auditLogsService.record({
      actorUserId: userId,
      targetUserId: userId,
      action: 'bucket.empty',
      resourceType: 'bucket',
      resourceId: bucket.id,
      metadata: {
        rustfsBucketName: bucket.rustfsBucketName,
      },
      ipAddress: meta?.ipAddress ?? undefined,
      userAgent: meta?.userAgent ?? undefined,
    });

    return { ok: true };
  }

  async deleteBucket(
    userId: string,
    bucketId: string,
    meta?: RequestMeta,
  ): Promise<{ ok: true }> {
    const { bucket, activeScopedKeys } = await this.redis.withUserLock(userId, async () => {
      const { bucket: ownedBucket } = await this.verifyOwnership(userId, bucketId);

      const empty = await this.rustfsS3.isBucketEmpty(ownedBucket.rustfsBucketName);
      if (!empty) {
        throw new AppError('BUCKET_NOT_EMPTY', 409, 'Bucket must be empty before deletion');
      }

      // Delete bucket on RustFS BEFORE revoking access keys so failed deletion never strands keys
      await this.rustfsS3.deleteBucket(ownedBucket.rustfsBucketName);

      const scopedKeys = await this.db
        .select()
        .from(accessKeys)
        .where(and(eq(accessKeys.bucketId, ownedBucket.id), eq(accessKeys.status, 'active')));

      for (const keyRow of scopedKeys) {
        await this.rustfsAdmin.deleteServiceAccount(keyRow.accessKeyId);
      }

      const deletedAt = new Date();
      await this.db.transaction(async (tx) => {
        for (const keyRow of scopedKeys) {
          await tx
            .update(accessKeys)
            .set({
              status: 'revoked',
              revokedAt: deletedAt,
            })
            .where(eq(accessKeys.id, keyRow.id));
        }

        await tx
          .update(buckets)
          .set({
            deletedAt,
            usedBytesCached: 0,
            objectCountCached: 0,
            updatedAt: deletedAt,
          })
          .where(and(eq(buckets.id, ownedBucket.id), isNull(buckets.deletedAt)));
      });

      await this.mediaLifecycle.cleanupDerivedAssetsForBucket(ownedBucket.id);

      return { bucket: ownedBucket, activeScopedKeys: scopedKeys };
    });

    await this.invalidateOverviewCache(userId);
    await this.redis.invalidateBucketMediaMetaCache(bucket.rustfsBucketName);
    await this.auditLogsService.record({
      actorUserId: userId,
      targetUserId: userId,
      action: 'bucket.delete',
      resourceType: 'bucket',
      resourceId: bucket.id,
      metadata: {
        displayName: bucket.displayName,
        rustfsBucketName: bucket.rustfsBucketName,
        revokedAccessKeyIds: activeScopedKeys.map((k) => k.accessKeyId),
      },
      ipAddress: meta?.ipAddress ?? undefined,
      userAgent: meta?.userAgent ?? undefined,
    });

    return { ok: true };
  }

  async syncUserUsage(userId: string): Promise<void> {
    await this.redis.withUserLock(userId, async () => {
      await this.runSyncUserUsage(userId);
    });
  }

  private async runSyncUserUsage(userId: string): Promise<void> {
    const initialBuckets = await this.db
      .select()
      .from(buckets)
      .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

    const usageMap = new Map<string, { usedBytes: number; objectCount: number }>();
    for (const bucket of initialBuckets) {
      const usage = await this.rustfsAdmin.getBucketUsage(bucket.rustfsBucketName);
      usageMap.set(bucket.id, usage);
    }

    const { nextIsOverQuota, syncTargets } = await this.db.transaction(async (tx) => {
      const [lockedUser] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update');

      if (!lockedUser) {
        return {
          nextIsOverQuota: null as boolean | null,
          syncTargets: [] as Array<{ rustfsBucketName: string; quotaBytes: number }>,
        };
      }

      const [plan] = await tx.select().from(plans).where(eq(plans.id, lockedUser.planId));
      if (!plan) {
        return {
          nextIsOverQuota: null as boolean | null,
          syncTargets: [] as Array<{ rustfsBucketName: string; quotaBytes: number }>,
        };
      }

      const effectiveLimit = lockedUser.customStorageBytes ?? plan.maxStorageBytes;
      const activeBuckets = await tx
        .select()
        .from(buckets)
        .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

      const now = new Date();
      let totalUsed = 0;
      let totalQuota = 0;

      const bucketsWithFreshUsage: QuotaRebalanceItem[] = [];
      for (const b of activeBuckets) {
        const fetched = usageMap.get(b.id);
        const usedBytes = fetched ? fetched.usedBytes : b.usedBytesCached;
        const objectCount = fetched ? fetched.objectCount : b.objectCountCached;

        totalUsed += usedBytes;
        totalQuota += b.quotaBytes;
        bucketsWithFreshUsage.push({
          id: b.id,
          rustfsBucketName: b.rustfsBucketName,
          quotaBytes: b.quotaBytes,
          usedBytes,
        });

        await tx
          .update(buckets)
          .set({
            usedBytesCached: usedBytes,
            objectCountCached: objectCount,
            usageSyncedAt: now,
            updatedAt: now,
          })
          .where(eq(buckets.id, b.id));
      }

      const derivedBytes = await this.mediaLifecycle.getTenantDerivedBytes(tx, userId);
      const totalUsedWithDerived = totalUsed + derivedBytes;

      if (lockedUser.isOverQuota && totalUsedWithDerived <= effectiveLimit) {
        const targets: Array<{ rustfsBucketName: string; quotaBytes: number }> = [];

        if (totalQuota > effectiveLimit) {
          const shrunkMap = shrinkQuotasToFit(bucketsWithFreshUsage, effectiveLimit);
          for (const item of bucketsWithFreshUsage) {
            const newQuotaBytes = shrunkMap.get(item.id) ?? Math.max(item.usedBytes, 1);
            await tx
              .update(buckets)
              .set({
                quotaBytes: newQuotaBytes,
                updatedAt: now,
              })
              .where(eq(buckets.id, item.id));
            targets.push({
              rustfsBucketName: item.rustfsBucketName,
              quotaBytes: newQuotaBytes,
            });
          }
        } else {
          for (const item of bucketsWithFreshUsage) {
            targets.push({
              rustfsBucketName: item.rustfsBucketName,
              quotaBytes: item.quotaBytes,
            });
          }
        }

        return {
          nextIsOverQuota: false as boolean | null,
          syncTargets: targets,
        };
      }

      if (!lockedUser.isOverQuota && totalUsedWithDerived > effectiveLimit) {
        return {
          nextIsOverQuota: true as boolean | null,
          syncTargets: bucketsWithFreshUsage.map((item) => ({
            rustfsBucketName: item.rustfsBucketName,
            quotaBytes: Math.max(item.usedBytes, 1),
          })),
        };
      }

      return {
        nextIsOverQuota: null as boolean | null,
        syncTargets: [] as Array<{ rustfsBucketName: string; quotaBytes: number }>,
      };
    });

    for (const target of syncTargets) {
      await this.rustfsAdmin.setBucketHardQuota(target.rustfsBucketName, target.quotaBytes);
    }

    if (nextIsOverQuota !== null) {
      await this.db.transaction(async (tx) => {
        const [lockedUser] = await tx
          .select()
          .from(users)
          .where(eq(users.id, userId))
          .for('update');

        if (!lockedUser) {
          return;
        }

        const [plan] = await tx.select().from(plans).where(eq(plans.id, lockedUser.planId));
        if (!plan) {
          return;
        }

        const effectiveLimit = lockedUser.customStorageBytes ?? plan.maxStorageBytes;
        const activeBuckets = await tx
          .select()
          .from(buckets)
          .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

        const currentTotalUsed = activeBuckets.reduce((sum, b) => sum + b.usedBytesCached, 0);
        const currentDerivedBytes = await this.mediaLifecycle.getTenantDerivedBytes(tx, userId);
        const currentTotalUsedWithDerived = currentTotalUsed + currentDerivedBytes;
        const currentTotalQuota = activeBuckets.reduce((sum, b) => sum + b.quotaBytes, 0);

        if (
          nextIsOverQuota === false &&
          lockedUser.isOverQuota &&
          currentTotalUsedWithDerived <= effectiveLimit &&
          currentTotalQuota <= effectiveLimit
        ) {
          await tx
            .update(users)
            .set({
              isOverQuota: false,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId));
          return;
        }

        if (
          nextIsOverQuota === true &&
          !lockedUser.isOverQuota &&
          currentTotalUsedWithDerived > effectiveLimit
        ) {
          await tx
            .update(users)
            .set({
              isOverQuota: true,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId));
        }
      });
    }

    await this.invalidateOverviewCache(userId);
  }

  async triggerManualSync(userId: string): Promise<StorageOverviewDto> {
    await this.requireNonSuspendedUser(userId);

    const rlKey = this.syncRateLimitKey(userId);
    const acquired = await this.redis.setNxEx(rlKey, USAGE_SYNC_RATE_LIMIT_TTL_SECONDS, '1');
    if (!acquired) {
      throw new AppError(
        'RATE_LIMITED',
        429,
        'Storage usage sync is rate-limited to once every 60 seconds',
      );
    }

    try {
      await this.syncUserUsage(userId);
    } catch (err) {
      await this.redis.del(rlKey);
      throw err;
    }

    return this.getOverview(userId);
  }
}
