import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { type SQL, and, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { DRIZZLE_DB, type DrizzleDb } from '../../infrastructure/database/database.module';
import { buckets, mediaAssets, mediaJobs, plans, users } from '../../infrastructure/database/schema';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RustfsS3Service } from '../../infrastructure/rustfs/rustfs-s3.client';

export const MEDIA_JOBS_NOTIFY_KEY = 'media:jobs:notify';
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v'] as const;

export type MediaAssetRow = typeof mediaAssets.$inferSelect;
export type MediaJobRow = typeof mediaJobs.$inferSelect;
export type DbExecutor = Pick<DrizzleDb, 'select' | 'insert' | 'update' | 'delete' | 'query'>;

export interface EnqueueVideoAssetParams {
  assetId?: string;
  userId: string;
  bucketId: string;
  objectKey: string;
  sourceSizeBytes: number;
  sourceEtag: string | null;
  contentType: string | null;
  webhookUrl?: string | null;
  autoEnqueueHls: boolean;
  kind?: 'image' | 'video';
}

export interface EnqueueVideoAssetResult {
  asset: MediaAssetRow;
  job: MediaJobRow | null;
}

@Injectable()
export class MediaLifecycleService {
  private readonly logger = new Logger(MediaLifecycleService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    @Inject(ENV_CONFIG) private readonly env: EnvConfig,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(RustfsS3Service) private readonly rustfsS3: RustfsS3Service,
  ) {}

  isVideoObject(key: string, contentType?: string | null): boolean {
    const normalizedMime = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (normalizedMime.startsWith('video/')) {
      return true;
    }
    const lowerKey = key.toLowerCase();
    return VIDEO_EXTENSIONS.some((ext) => lowerKey.endsWith(ext));
  }

  async getTenantDerivedBytes(dbOrTx: DbExecutor, userId: string): Promise<number> {
    const [row] = await dbOrTx
      .select({
        total: sql<string>`COALESCE(SUM(${mediaAssets.derivedBytes}), 0)::text`,
      })
      .from(mediaAssets)
      .where(and(eq(mediaAssets.userId, userId), isNull(mediaAssets.deletedAt)));

    return Number(row?.total ?? 0);
  }

  async getTenantTotalUsageBytes(
    dbOrTx: DbExecutor,
    userId: string,
  ): Promise<{ sourceUsedBytes: number; derivedBytes: number; totalBytes: number }> {
    const [[sourceRow], derivedBytes] = await Promise.all([
      dbOrTx
        .select({
          total: sql<string>`COALESCE(SUM(${buckets.usedBytesCached}), 0)::text`,
        })
        .from(buckets)
        .where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt))),
      this.getTenantDerivedBytes(dbOrTx, userId),
    ]);

    const sourceUsedBytes = Number(sourceRow?.total ?? 0);
    return {
      sourceUsedBytes,
      derivedBytes,
      totalBytes: sourceUsedBytes + derivedBytes,
    };
  }

  async deleteDerivedPrefixes(
    assets: Array<{ id: string; derivedBucket: string; derivedPrefix: string }>,
  ): Promise<void> {
    for (const asset of assets) {
      if (!asset.derivedBucket || !asset.derivedPrefix) {
        continue;
      }
      try {
        await this.rustfsS3.deleteObjectsByPrefix(asset.derivedBucket, asset.derivedPrefix);
      } catch (err) {
        this.logger.warn(
          `Failed to delete derived objects for asset ${asset.id} (${asset.derivedBucket}/${asset.derivedPrefix}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async softDeleteAssetsInTx(
    tx: DbExecutor,
    assetFilter: SQL,
    now: Date,
    bucketJobCleanupId?: string,
  ): Promise<Array<{ id: string; derivedBucket: string; derivedPrefix: string }>> {
    const matched = await tx
      .select({
        id: mediaAssets.id,
      })
      .from(mediaAssets)
      .where(and(assetFilter, isNull(mediaAssets.deletedAt)));

    if (bucketJobCleanupId) {
      await tx
        .update(mediaJobs)
        .set({
          status: 'cancelled',
          finishedAt: now,
        })
        .where(
          and(
            eq(mediaJobs.bucketId, bucketJobCleanupId),
            inArray(mediaJobs.status, ['pending', 'processing']),
          ),
        );
    }

    if (matched.length === 0) {
      return [];
    }

    const matchedIds = matched.map((item) => item.id);
    if (!bucketJobCleanupId) {
      await tx
        .update(mediaJobs)
        .set({
          status: 'cancelled',
          finishedAt: now,
        })
        .where(
          and(
            inArray(mediaJobs.assetId, matchedIds),
            inArray(mediaJobs.status, ['pending', 'processing']),
          ),
        );
    }

    return tx
      .update(mediaAssets)
      .set({
        supersededAt: sql`COALESCE(${mediaAssets.supersededAt}, ${now})`,
        deletedAt: now,
        updatedAt: now,
      })
      .where(and(inArray(mediaAssets.id, matchedIds), isNull(mediaAssets.deletedAt)))
      .returning({
        id: mediaAssets.id,
        derivedBucket: mediaAssets.derivedBucket,
        derivedPrefix: mediaAssets.derivedPrefix,
      });
  }

  async softDeleteOlderAssetsInTx(
    tx: DbExecutor,
    asset: Pick<MediaAssetRow, 'id' | 'bucketId' | 'objectKey' | 'createdAt'>,
    now: Date,
  ): Promise<Array<{ id: string; derivedBucket: string; derivedPrefix: string }>> {
    const olderFilter = and(
      eq(mediaAssets.bucketId, asset.bucketId),
      eq(mediaAssets.objectKey, asset.objectKey),
      or(
        lt(mediaAssets.createdAt, asset.createdAt),
        and(eq(mediaAssets.createdAt, asset.createdAt), lt(mediaAssets.id, asset.id)),
      ),
    ) as SQL;

    return this.softDeleteAssetsInTx(tx, olderFilter, now);
  }

  private async softDeleteAndCleanupAssets(
    assetFilter: SQL,
    bucketJobCleanupId?: string,
  ): Promise<void> {
    const deletedAssets = await this.db.transaction(async (tx) =>
      this.softDeleteAssetsInTx(tx, assetFilter, new Date(), bucketJobCleanupId),
    );

    await this.deleteDerivedPrefixes(deletedAssets);
  }

  async cleanupActiveAssetsForKey(
    bucketId: string,
    objectKey: string,
    excludeAssetId?: string,
  ): Promise<void> {
    const conditions: SQL[] = [
      eq(mediaAssets.bucketId, bucketId),
      eq(mediaAssets.objectKey, objectKey),
    ];
    if (excludeAssetId) {
      conditions.push(ne(mediaAssets.id, excludeAssetId));
    }
    await this.softDeleteAndCleanupAssets(and(...conditions) as SQL);
  }

  async cleanupDerivedAssetsForBucket(bucketId: string): Promise<void> {
    await this.softDeleteAndCleanupAssets(eq(mediaAssets.bucketId, bucketId), bucketId);
  }

  async cleanupDerivedAssetsForKeys(
    bucketId: string,
    opts: { keys?: string[]; folderPrefix?: string },
  ): Promise<void> {
    if (opts.keys && opts.keys.length > 0) {
      await this.softDeleteAndCleanupAssets(
        and(eq(mediaAssets.bucketId, bucketId), inArray(mediaAssets.objectKey, opts.keys)) as SQL,
      );
      return;
    }

    if (opts.folderPrefix && opts.folderPrefix.length > 0) {
      const prefix = opts.folderPrefix;
      await this.softDeleteAndCleanupAssets(
        and(
          eq(mediaAssets.bucketId, bucketId),
          sql`starts_with(${mediaAssets.objectKey}, ${prefix})`,
        ) as SQL,
      );
    }
  }

  async enqueueVideoAssetAndJob(params: EnqueueVideoAssetParams): Promise<EnqueueVideoAssetResult> {
    if (params.sourceSizeBytes <= 0) {
      throw new AppError('VALIDATION_ERROR', 400, 'Source object must be non-empty');
    }

    const { asset, job } = await this.db.transaction(async (tx) => {
      const [lockedUser] = await tx
        .select()
        .from(users)
        .where(eq(users.id, params.userId))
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
          'Cannot process media while account is over storage quota',
        );
      }

      const [bucket] = await tx
        .select()
        .from(buckets)
        .where(and(eq(buckets.id, params.bucketId), isNull(buckets.deletedAt)));

      if (!bucket) {
        throw new AppError('NOT_FOUND', 404, 'Bucket not found');
      }
      if (
        bucket.userId !== params.userId ||
        !bucket.rustfsBucketName.startsWith(lockedUser.bucketPrefix)
      ) {
        throw new AppError('FORBIDDEN', 403, 'Access denied to this bucket');
      }

      const [plan] = await tx.select().from(plans).where(eq(plans.id, lockedUser.planId));
      if (!plan) {
        throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
      }

      if (params.autoEnqueueHls) {
        if (!plan.allowVideoHls) {
          throw new AppError(
            'FORBIDDEN',
            403,
            'Video HLS transcoding is not available on your current plan',
          );
        }

        if (
          plan.maxVideoTranscodeBytes !== null &&
          params.sourceSizeBytes > plan.maxVideoTranscodeBytes
        ) {
          throw new AppError(
            'FILE_TOO_LARGE',
            413,
            `Video size exceeds plan transcode limit of ${plan.maxVideoTranscodeBytes} bytes`,
          );
        }

        const effectiveLimit = lockedUser.customStorageBytes ?? plan.maxStorageBytes;
        const usage = await this.getTenantTotalUsageBytes(tx, params.userId);
        const estimatedDerivedBytes = Math.ceil(params.sourceSizeBytes * 1.2);
        if (usage.totalBytes + estimatedDerivedBytes > effectiveLimit) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            403,
            'Insufficient storage headroom for video HLS transcoding',
          );
        }
      }

      const now = new Date();

      // Mark prior active assets on (bucketId, objectKey) as superseded without prematurely breaking ready playback.
      const priorAssets = await tx
        .select({ id: mediaAssets.id })
        .from(mediaAssets)
        .where(
          and(
            eq(mediaAssets.bucketId, params.bucketId),
            eq(mediaAssets.objectKey, params.objectKey),
            isNull(mediaAssets.deletedAt),
            isNull(mediaAssets.supersededAt),
          ),
        );

      if (priorAssets.length > 0) {
        const priorIds = priorAssets.map((item) => item.id);
        await tx
          .update(mediaAssets)
          .set({
            supersededAt: now,
            updatedAt: now,
          })
          .where(inArray(mediaAssets.id, priorIds));

        await tx
          .update(mediaJobs)
          .set({
            status: 'cancelled',
            finishedAt: now,
          })
          .where(and(inArray(mediaJobs.assetId, priorIds), eq(mediaJobs.status, 'pending')));
      }

      let assetId = params.assetId ?? randomUUID();
      if (params.assetId) {
        const [existingWithId] = await tx
          .select({ id: mediaAssets.id })
          .from(mediaAssets)
          .where(eq(mediaAssets.id, params.assetId));
        if (existingWithId) {
          assetId = randomUUID();
        }
      }
      const derivedPrefix = `${params.userId}/${params.bucketId}/${assetId}/`;
      const resolvedKind =
        params.kind ??
        (params.autoEnqueueHls || this.isVideoObject(params.objectKey, params.contentType)
          ? 'video'
          : 'image');

      const [insertedAsset] = await tx
        .insert(mediaAssets)
        .values({
          id: assetId,
          userId: params.userId,
          bucketId: params.bucketId,
          objectKey: params.objectKey,
          kind: resolvedKind,
          sourceSizeBytes: params.sourceSizeBytes,
          sourceEtag: params.sourceEtag,
          mimeDetected: params.contentType ? params.contentType.slice(0, 128) : null,
          derivedBucket: this.env.MEDIA_DERIVED_BUCKET,
          derivedPrefix,
          derivedBytes: 0,
          hlsStatus: params.autoEnqueueHls ? 'pending' : 'none',
          hlsRenditions: [],
          webhookUrl: params.webhookUrl ?? null,
        })
        .returning();

      if (!insertedAsset) {
        throw new AppError('INTERNAL_ERROR', 500, 'Failed to create media asset record');
      }

      if (!params.autoEnqueueHls) {
        return { asset: insertedAsset, job: null };
      }

      const [insertedJob] = await tx
        .insert(mediaJobs)
        .values({
          assetId: insertedAsset.id,
          userId: params.userId,
          bucketId: params.bucketId,
          jobType: 'video_hls',
          status: 'pending',
          attempts: 0,
          maxAttempts: 3,
        })
        .returning();

      if (!insertedJob) {
        throw new AppError('INTERNAL_ERROR', 500, 'Failed to enqueue video HLS job');
      }

      return { asset: insertedAsset, job: insertedJob };
    });

    if (job) {
      try {
        await this.redis.lpushAndTrim(MEDIA_JOBS_NOTIFY_KEY, job.id);
      } catch (err) {
        this.logger.warn(
          `Failed to publish media job wake-up for ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return { asset, job };
  }
}
