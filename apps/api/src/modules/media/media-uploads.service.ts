import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
	type CompleteMediaUploadInput,
	type InitMediaUploadInput,
	type MediaAssetDto,
	type MediaHlsRenditionDto,
	type MediaHlsStatus,
	type MediaJobStatus,
	type MediaUploadInitResponseDto,
	type MediaUploadPartUrlDto,
	S3_MAX_PARTS,
	completeMediaUploadSchema,
	initMediaUploadSchema,
} from '@rustfs-cloud/shared';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import {
	buckets,
	mediaAssets,
	mediaJobs,
	plans,
	users,
} from '../../infrastructure/database/schema';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RustfsS3Service } from '../../infrastructure/rustfs/rustfs-s3.client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { BucketsService, type RequestMeta } from '../buckets/buckets.service';
import { MediaKeysService } from './media-keys.service';
import {
	type MediaAssetRow,
	MediaLifecycleService,
} from './media-lifecycle.service';
import { MediaWebhooksService } from './media-webhooks.service';

export const MEDIA_SINGLE_PUT_MAX_BYTES = 10 * 1024 * 1024;
export const MEDIA_MPU_PART_SIZE_BYTES = 8 * 1024 * 1024;
export const MEDIA_UPLOAD_SESSION_TTL_SECONDS = 86_400;

const UUID_REGEX =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const completeWorkerJobSchema = z.object({
	status: z.enum(['completed', 'failed']),
	derivedBytes: z.number().int().nonnegative().optional(),
	hlsRenditions: z
		.array(
			z.union([
				z.string().min(1),
				z.object({
					height: z.number().int().positive(),
					width: z.number().int().positive().optional(),
					bitrateKbps: z.number().int().positive().optional(),
					playlistKey: z.string().min(1).optional(),
				}),
			]),
		)
		.optional(),
	width: z.number().int().positive().nullish(),
	height: z.number().int().positive().nullish(),
	durationMs: z.number().int().nonnegative().nullish(),
	mimeDetected: z.string().trim().min(1).max(255).nullish(),
	error: z.string().max(4000).nullish(),
});

export type CompleteWorkerJobInput = z.infer<typeof completeWorkerJobSchema>;

interface MediaUploadRedisSession {
	assetId: string;
	userId: string;
	bucketId: string;
	rustfsBucketName: string;
	key: string;
	contentType: string;
	declaredSize: number;
	method: 'put' | 'multipart';
	uploadId?: string;
	partSize?: number;
	maxParts?: number;
	transcodeVideo?: boolean;
	webhookUrl: string | null;
}

function normalizeHlsRenditions(
	raw: unknown,
): MediaHlsRenditionDto[] | null {
	if (raw === null || raw === undefined) {
		return null;
	}
	if (!Array.isArray(raw)) {
		return [];
	}

	const normalized: MediaHlsRenditionDto[] = [];
	for (const entry of raw) {
		if (typeof entry === 'string') {
			const trimmed = entry.trim();
			const match = /^(\d+)/.exec(trimmed);
			const height = match ? Number(match[1]) : 0;
			if (Number.isFinite(height) && height > 0) {
				normalized.push({
					height,
					playlistKey: `${trimmed}/index.m3u8`,
				});
			}
			continue;
		}
		if (typeof entry === 'object' && entry !== null) {
			const obj = entry as Partial<MediaHlsRenditionDto>;
			if (typeof obj.height === 'number' && Number.isFinite(obj.height) && obj.height > 0) {
				normalized.push({
					height: obj.height,
					...(typeof obj.width === 'number' ? { width: obj.width } : {}),
					...(typeof obj.bitrateKbps === 'number'
						? { bitrateKbps: obj.bitrateKbps }
						: {}),
					...(typeof obj.playlistKey === 'string'
						? { playlistKey: obj.playlistKey }
						: {}),
				});
			}
		}
	}

	return normalized;
}

export function toMediaAssetDto(row: MediaAssetRow): MediaAssetDto {
	return {
		id: row.id,
		userId: row.userId,
		bucketId: row.bucketId,
		objectKey: row.objectKey,
		kind: row.kind,
		sourceSizeBytes: row.sourceSizeBytes,
		sourceEtag: row.sourceEtag,
		mimeDetected: row.mimeDetected ? row.mimeDetected.slice(0, 128) : null,
		width: row.width,
		height: row.height,
		durationMs: row.durationMs,
		derivedBucket: row.derivedBucket,
		derivedPrefix: row.derivedPrefix,
		derivedBytes: row.derivedBytes,
		hlsStatus: row.hlsStatus,
		hlsRenditions: normalizeHlsRenditions(row.hlsRenditions),
		webhookUrl: row.webhookUrl,
		supersededAt: row.supersededAt ? row.supersededAt.toISOString() : null,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
	};
}

@Injectable()
export class MediaUploadsService {
	private readonly logger = new Logger(MediaUploadsService.name);
	private readonly cdnBaseUrl: string;

	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(ENV_CONFIG) private readonly env: EnvConfig,
		@Inject(RedisService) private readonly redis: RedisService,
		@Inject(RustfsS3Service) private readonly rustfsS3: RustfsS3Service,
		@Inject(BucketsService) private readonly bucketsService: BucketsService,
		@Inject(AuditLogsService)
		private readonly auditLogsService: AuditLogsService,
		@Inject(MediaLifecycleService)
		private readonly mediaLifecycle: MediaLifecycleService,
		@Inject(MediaWebhooksService)
		private readonly mediaWebhooks: MediaWebhooksService,
		@Inject(MediaKeysService)
		private readonly mediaKeys: MediaKeysService,
	) {
		this.cdnBaseUrl = env.CDN_PUBLIC_ENDPOINT.replace(/\/+$/, '');
	}

	private uploadSessionKey(assetId: string): string {
		return `media:upload:${assetId}`;
	}

	private async requireActiveUser(userId: string) {
		const user = await this.db.query.users.findFirst({
			where: eq(users.id, userId),
		});
		if (!user) {
			throw new AppError('UNAUTHORIZED', 401, 'User account not found');
		}
		if (user.status === 'pending') {
			throw new AppError(
				'EMAIL_NOT_VERIFIED',
				403,
				'Email address has not been verified',
			);
		}
		if (user.status !== 'active') {
			throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is suspended');
		}
		return user;
	}

	private isTranscodeEligibilityError(err: unknown): err is AppError {
		return (
			err instanceof AppError &&
			(err.code === 'FORBIDDEN' ||
				err.code === 'FILE_TOO_LARGE' ||
				err.code === 'QUOTA_EXCEEDED')
		);
	}

	private async cleanupSupersededNonTranscodedAssets(
		bucketId: string,
		objectKey: string,
		keepAssetId: string,
	): Promise<void> {
		const deletedAssets = await this.db.transaction(async (tx) => {
			const priorRows = await tx
				.select({ id: mediaAssets.id })
				.from(mediaAssets)
				.where(
					and(
						eq(mediaAssets.bucketId, bucketId),
						eq(mediaAssets.objectKey, objectKey),
						ne(mediaAssets.id, keepAssetId),
						isNull(mediaAssets.deletedAt),
					),
				);

			if (priorRows.length === 0) {
				return [];
			}

			const priorIds = priorRows.map((item) => item.id);
			const now = new Date();

			await tx
				.update(mediaJobs)
				.set({
					status: 'cancelled',
					finishedAt: now,
				})
				.where(
					and(
						inArray(mediaJobs.assetId, priorIds),
						inArray(mediaJobs.status, ['pending', 'processing']),
					),
				);

			return tx
				.update(mediaAssets)
				.set({
					supersededAt: sql`COALESCE(${mediaAssets.supersededAt}, ${now})`,
					deletedAt: now,
					updatedAt: now,
				})
				.where(
					and(
						inArray(mediaAssets.id, priorIds),
						isNull(mediaAssets.deletedAt),
					),
				)
				.returning({
					id: mediaAssets.id,
					derivedBucket: mediaAssets.derivedBucket,
					derivedPrefix: mediaAssets.derivedPrefix,
				});
		});

		await this.deleteDerivedPrefixes(deletedAssets);
	}

	private async deleteDerivedPrefixes(
		assets: Array<{
			id: string;
			derivedBucket: string;
			derivedPrefix: string;
		}>,
	): Promise<void> {
		for (const asset of assets) {
			if (!asset.derivedBucket || !asset.derivedPrefix) {
				continue;
			}
			try {
				await this.rustfsS3.deleteObjectsByPrefix(
					asset.derivedBucket,
					asset.derivedPrefix,
				);
			} catch (err) {
				this.logger.warn(
					`Failed to delete derived objects for asset ${asset.id} (${asset.derivedBucket}/${asset.derivedPrefix}): ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	async initUpload(
		userId: string,
		bucketScopeId: string | null,
		rawInput: InitMediaUploadInput,
		meta?: RequestMeta,
	): Promise<MediaUploadInitResponseDto> {
		const parsed = initMediaUploadSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		if (bucketScopeId !== null && input.bucketId !== bucketScopeId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Media API key is scoped to a different bucket',
			);
		}

		if (input.webhookUrl) {
			await this.mediaWebhooks.validateWebhookUrl(input.webhookUrl);
		}

		const { bucket, user } = await this.bucketsService.verifyOwnership(
			userId,
			input.bucketId,
		);
		if (user.isOverQuota) {
			throw new AppError(
				'QUOTA_EXCEEDED',
				403,
				'Cannot upload media while account is over storage quota',
			);
		}

		const plan = await this.db.query.plans.findFirst({
			where: eq(plans.id, user.planId),
		});
		if (!plan) {
			throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
		}

		if (input.declaredSize > plan.maxFileSizeBytes) {
			throw new AppError(
				'FILE_TOO_LARGE',
				413,
				`File size exceeds plan maximum of ${plan.maxFileSizeBytes} bytes`,
			);
		}

		if (input.transcodeVideo === true) {
			if (!plan.allowVideoHls) {
				throw new AppError(
					'FORBIDDEN',
					403,
					'Video HLS transcoding is not available on your current plan',
				);
			}
			if (
				plan.maxVideoTranscodeBytes !== null &&
				input.declaredSize > plan.maxVideoTranscodeBytes
			) {
				throw new AppError(
					'FILE_TOO_LARGE',
					413,
					`Video size exceeds plan transcode limit of ${plan.maxVideoTranscodeBytes} bytes`,
				);
			}
			const effectiveLimit = user.customStorageBytes ?? plan.maxStorageBytes;
			const usage = await this.mediaLifecycle.getTenantTotalUsageBytes(
				this.db,
				userId,
			);
			const estimatedDerivedBytes = Math.ceil(input.declaredSize * 1.2);
			if (usage.totalBytes + input.declaredSize + estimatedDerivedBytes > effectiveLimit) {
				throw new AppError(
					'QUOTA_EXCEEDED',
					403,
					'Insufficient storage headroom for video HLS transcoding',
				);
			}
		}

		const assetId = randomUUID();
		const sessionKey = this.uploadSessionKey(assetId);

		if (input.declaredSize <= MEDIA_SINGLE_PUT_MAX_BYTES) {
			const signed = await this.rustfsS3.signPutObject({
				bucketName: bucket.rustfsBucketName,
				key: input.key,
				contentType: input.contentType,
				sizeBytes: input.declaredSize,
			});

			const session: MediaUploadRedisSession = {
				assetId,
				userId,
				bucketId: bucket.id,
				rustfsBucketName: bucket.rustfsBucketName,
				key: input.key,
				contentType: input.contentType,
				declaredSize: input.declaredSize,
				method: 'put',
				transcodeVideo: input.transcodeVideo,
				webhookUrl: input.webhookUrl ?? null,
			};

			await this.redis.setEx(
				sessionKey,
				MEDIA_UPLOAD_SESSION_TTL_SECONDS,
				JSON.stringify(session),
			);

			await this.auditLogsService.record({
				actorUserId: userId,
				targetUserId: userId,
				action: 'media_upload.init',
				resourceType: 'media_asset',
				resourceId: assetId,
				metadata: {
					bucketId: bucket.id,
					key: input.key,
					declaredSize: input.declaredSize,
					method: 'put',
				},
				ipAddress: meta?.ipAddress ?? undefined,
				userAgent: meta?.userAgent ?? undefined,
			});

			return {
				assetId,
				method: 'put',
				uploadSession: {
					uploadUrl: signed.url,
					expiresInSec: signed.expiresInSec,
				},
			};
		}

		const partSize = Math.max(
			MEDIA_MPU_PART_SIZE_BYTES,
			Math.ceil(input.declaredSize / 1000),
		);
		const maxParts = Math.ceil(input.declaredSize / partSize);
		if (maxParts > S3_MAX_PARTS) {
			throw new AppError(
				'FILE_TOO_LARGE',
				413,
				`Multipart upload exceeds maximum of ${S3_MAX_PARTS} parts`,
			);
		}

		const { uploadId } = await this.rustfsS3.initMultipart({
			bucketName: bucket.rustfsBucketName,
			key: input.key,
			contentType: input.contentType,
		});

		try {
			const parts: MediaUploadPartUrlDto[] = [];
			let expiresInSec = 3600;
			for (let partNumber = 1; partNumber <= maxParts; partNumber++) {
				const expectedContentLength =
					partNumber === maxParts
						? input.declaredSize - partSize * (maxParts - 1)
						: partSize;
				const signedPart = await this.rustfsS3.signUploadPart(
					bucket.rustfsBucketName,
					input.key,
					uploadId,
					partNumber,
					expectedContentLength,
				);
				expiresInSec = signedPart.expiresInSec;
				parts.push({
					partNumber,
					url: signedPart.url,
					expectedContentLength,
				});
			}

			const session: MediaUploadRedisSession = {
				assetId,
				userId,
				bucketId: bucket.id,
				rustfsBucketName: bucket.rustfsBucketName,
				key: input.key,
				contentType: input.contentType,
				declaredSize: input.declaredSize,
				method: 'multipart',
				uploadId,
				partSize,
				maxParts,
				transcodeVideo: input.transcodeVideo,
				webhookUrl: input.webhookUrl ?? null,
			};

			await this.redis.setEx(
				sessionKey,
				MEDIA_UPLOAD_SESSION_TTL_SECONDS,
				JSON.stringify(session),
			);

			await this.auditLogsService.record({
				actorUserId: userId,
				targetUserId: userId,
				action: 'media_upload.init',
				resourceType: 'media_asset',
				resourceId: assetId,
				metadata: {
					bucketId: bucket.id,
					key: input.key,
					declaredSize: input.declaredSize,
					method: 'multipart',
					maxParts,
				},
				ipAddress: meta?.ipAddress ?? undefined,
				userAgent: meta?.userAgent ?? undefined,
			});

			return {
				assetId,
				method: 'multipart',
				uploadSession: {
					uploadId,
					partSize,
					maxParts,
					parts,
					expiresInSec,
				},
			};
		} catch (err) {
			try {
				await this.rustfsS3.abortMultipart(
					bucket.rustfsBucketName,
					input.key,
					uploadId,
				);
			} catch {
				// Best-effort abort if signing or Redis persistence fails
			}
			throw err;
		}
	}

	async completeUpload(
		userId: string,
		bucketScopeId: string | null,
		assetId: string,
		rawInput: CompleteMediaUploadInput,
		meta?: RequestMeta,
	): Promise<{ asset: MediaAssetDto; jobId: string | null }> {
		if (!UUID_REGEX.test(assetId)) {
			throw new AppError('NOT_FOUND', 404, 'Media upload session not found');
		}

		const parsed = completeMediaUploadSchema.safeParse(rawInput ?? {});
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const sessionKey = this.uploadSessionKey(assetId);
		const rawSession = await this.redis.get(sessionKey);
		if (rawSession === null) {
			throw new AppError(
				'NOT_FOUND',
				404,
				'Media upload session not found or expired',
			);
		}
		const session = JSON.parse(rawSession) as MediaUploadRedisSession;

		if (session.userId !== userId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Access denied to this upload session',
			);
		}
		if (bucketScopeId !== null && session.bucketId !== bucketScopeId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Media API key is scoped to a different bucket',
			);
		}
		if (input.key !== undefined && input.key !== session.key) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Object key does not match upload session',
			);
		}

		const { bucket } = await this.bucketsService.verifyOwnership(
			userId,
			session.bucketId,
		);

		const effectiveWebhookUrl =
			input.webhookUrl !== undefined ? input.webhookUrl : session.webhookUrl;
		if (effectiveWebhookUrl) {
			await this.mediaWebhooks.validateWebhookUrl(effectiveWebhookUrl);
		}

		if (session.method === 'multipart') {
			if (!input.uploadId || !input.parts) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'uploadId and parts are required to complete a multipart upload',
				);
			}
			if (input.uploadId !== session.uploadId) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'uploadId does not match upload session',
				);
			}
			const maxParts = session.maxParts ?? 1;
			if (input.parts.length !== maxParts) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					`Expected ${maxParts} parts, received ${input.parts.length}`,
				);
			}
			const seen = new Set<number>();
			for (const part of input.parts) {
				if (part.partNumber < 1 || part.partNumber > maxParts) {
					throw new AppError(
						'VALIDATION_ERROR',
						400,
						`Part number must be between 1 and ${maxParts}`,
					);
				}
				if (seen.has(part.partNumber)) {
					throw new AppError(
						'VALIDATION_ERROR',
						400,
						`Duplicate part number ${part.partNumber}`,
					);
				}
				seen.add(part.partNumber);
			}

			await this.rustfsS3.completeMultipart({
				bucketName: session.rustfsBucketName,
				key: session.key,
				uploadId: input.uploadId,
				parts: input.parts,
			});
		} else if (input.uploadId !== undefined || input.parts !== undefined) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Single PUT upload does not accept multipart uploadId or parts',
			);
		}

		const head = await this.rustfsS3.headObject(
			session.rustfsBucketName,
			session.key,
		);
		await this.redis.del(sessionKey);

		const resolvedMime = (head.contentType ?? session.contentType ?? null)?.slice(
			0,
			128,
		) ?? null;
		const isVideo = this.mediaLifecycle.isVideoObject(
			session.key,
			resolvedMime,
		);
		const explicitTranscode = input.transcodeVideo ?? session.transcodeVideo;
		const wantsTranscode =
			(bucket.autoTranscodeVideo || explicitTranscode === true) &&
			explicitTranscode !== false &&
			isVideo;

		let resultAsset: MediaAssetRow;
		let resultJobId: string | null = null;

		if (wantsTranscode) {
			try {
				const enqueued = await this.mediaLifecycle.enqueueVideoAssetAndJob({
					userId,
					bucketId: bucket.id,
					objectKey: session.key,
					sourceSizeBytes: head.sizeBytes,
					sourceEtag: head.etag,
					contentType: resolvedMime,
					webhookUrl: effectiveWebhookUrl ?? null,
					autoEnqueueHls: true,
					kind: 'video',
				});
				resultAsset = enqueued.asset;
				resultJobId = enqueued.job?.id ?? null;
			} catch (err) {
				if (explicitTranscode !== true && this.isTranscodeEligibilityError(err)) {
					this.logger.warn(
						`Skipping passive auto-transcode for bucket ${bucket.id} key "${session.key}": ${err.code} (${err.message})`,
					);
					const fallback = await this.mediaLifecycle.enqueueVideoAssetAndJob({
						userId,
						bucketId: bucket.id,
						objectKey: session.key,
						sourceSizeBytes: head.sizeBytes,
						sourceEtag: head.etag,
						contentType: resolvedMime,
						webhookUrl: effectiveWebhookUrl ?? null,
						autoEnqueueHls: false,
						kind: 'video',
					});
					resultAsset = fallback.asset;
					await this.cleanupSupersededNonTranscodedAssets(
						bucket.id,
						session.key,
						resultAsset.id,
					);
				} else {
					throw err;
				}
			}
		} else {
			const created = await this.mediaLifecycle.enqueueVideoAssetAndJob({
				userId,
				bucketId: bucket.id,
				objectKey: session.key,
				sourceSizeBytes: head.sizeBytes,
				sourceEtag: head.etag,
				contentType: resolvedMime,
				webhookUrl: effectiveWebhookUrl ?? null,
				autoEnqueueHls: false,
				kind: isVideo ? 'video' : 'image',
			});
			resultAsset = created.asset;
			await this.cleanupSupersededNonTranscodedAssets(
				bucket.id,
				session.key,
				resultAsset.id,
			);
		}

		await this.bucketsService.invalidateOverviewCache(userId);
		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'media_upload.complete',
			resourceType: 'media_asset',
			resourceId: resultAsset.id,
			metadata: {
				bucketId: bucket.id,
				key: session.key,
				sizeBytes: head.sizeBytes,
				etag: head.etag,
				jobId: resultJobId,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return {
			asset: toMediaAssetDto(resultAsset),
			jobId: resultJobId,
		};
	}

	async getAsset(
		userId: string,
		bucketScopeId: string | null,
		assetId: string,
	): Promise<MediaAssetDto> {
		if (!UUID_REGEX.test(assetId)) {
			throw new AppError('NOT_FOUND', 404, 'Media asset not found');
		}

		await this.requireActiveUser(userId);

		const asset = await this.db.query.mediaAssets.findFirst({
			where: and(
				eq(mediaAssets.id, assetId),
				isNull(mediaAssets.deletedAt),
			),
		});
		if (!asset) {
			throw new AppError('NOT_FOUND', 404, 'Media asset not found');
		}
		if (asset.userId !== userId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Access denied to this media asset',
			);
		}
		if (bucketScopeId !== null && asset.bucketId !== bucketScopeId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Media API key is scoped to a different bucket',
			);
		}

		return toMediaAssetDto(asset);
	}

	async listAssets(
		userId: string,
		bucketId?: string,
	): Promise<MediaAssetDto[]> {
		await this.requireActiveUser(userId);

		if (bucketId !== undefined) {
			await this.bucketsService.verifyOwnership(userId, bucketId);
		}

		const rows = await this.db
			.select()
			.from(mediaAssets)
			.where(
				and(
					eq(mediaAssets.userId, userId),
					isNull(mediaAssets.deletedAt),
					...(bucketId ? [eq(mediaAssets.bucketId, bucketId)] : []),
				),
			)
			.orderBy(desc(mediaAssets.createdAt));

		return rows.map(toMediaAssetDto);
	}

	async completeWorkerJob(
		jobId: string,
		rawPayload: unknown,
	): Promise<{
		ok: true;
		jobStatus: MediaJobStatus;
		hlsStatus: MediaHlsStatus;
	}> {
		if (!UUID_REGEX.test(jobId)) {
			throw new AppError('NOT_FOUND', 404, 'Media job not found');
		}

		const parsed = completeWorkerJobSchema.safeParse(rawPayload);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const payload = parsed.data;

		const txResult = await this.db.transaction(async (tx) => {
			const [lockedJob] = await tx
				.select()
				.from(mediaJobs)
				.where(eq(mediaJobs.id, jobId))
				.for('update');

			if (!lockedJob) {
				throw new AppError('NOT_FOUND', 404, 'Media job not found');
			}

			const [asset] = await tx
				.select()
				.from(mediaAssets)
				.where(eq(mediaAssets.id, lockedJob.assetId));

			if (!asset) {
				throw new AppError('NOT_FOUND', 404, 'Media asset not found');
			}

			if (
				lockedJob.status === 'completed' ||
				lockedJob.status === 'failed' ||
				lockedJob.status === 'cancelled'
			) {
				return {
					alreadyFinalized: true as const,
					jobStatus: lockedJob.status,
					hlsStatus: asset.hlsStatus,
					userId: lockedJob.userId,
					bucketId: lockedJob.bucketId,
					updatedAsset: asset,
					bucketIsPublicRead: false,
					oldAssetsToDelete: [] as Array<{
						id: string;
						derivedBucket: string;
						derivedPrefix: string;
					}>,
				};
			}

			const [lockedUser] = await tx
				.select()
				.from(users)
				.where(eq(users.id, lockedJob.userId))
				.for('update');

			const [bucket] = await tx
				.select()
				.from(buckets)
				.where(eq(buckets.id, lockedJob.bucketId));

			const now = new Date();

			if (payload.status === 'completed') {
				await tx
					.update(mediaJobs)
					.set({
						status: 'completed',
						finishedAt: now,
						lastError: null,
						lockedAt: null,
						lockedBy: null,
					})
					.where(eq(mediaJobs.id, lockedJob.id));

				const truncatedMime =
					payload.mimeDetected !== undefined
						? payload.mimeDetected
							? payload.mimeDetected.slice(0, 128)
							: null
						: asset.mimeDetected;

				const [updatedAsset] = await tx
					.update(mediaAssets)
					.set({
						hlsStatus: 'ready',
						hlsRenditions: (payload.hlsRenditions ?? []) as unknown as string[],
						derivedBytes: payload.derivedBytes ?? asset.derivedBytes,
						width: payload.width !== undefined ? payload.width : asset.width,
						height: payload.height !== undefined ? payload.height : asset.height,
						durationMs:
							payload.durationMs !== undefined
								? payload.durationMs
								: asset.durationMs,
						mimeDetected: truncatedMime,
						updatedAt: now,
					})
					.where(eq(mediaAssets.id, asset.id))
					.returning();

				const priorAssets = await tx
					.select({ id: mediaAssets.id })
					.from(mediaAssets)
					.where(
						and(
							eq(mediaAssets.bucketId, asset.bucketId),
							eq(mediaAssets.objectKey, asset.objectKey),
							ne(mediaAssets.id, asset.id),
							isNull(mediaAssets.deletedAt),
						),
					);

				let oldAssetsToDelete: Array<{
					id: string;
					derivedBucket: string;
					derivedPrefix: string;
				}> = [];

				if (priorAssets.length > 0) {
					const priorIds = priorAssets.map((item) => item.id);
					await tx
						.update(mediaJobs)
						.set({
							status: 'cancelled',
							finishedAt: now,
						})
						.where(
							and(
								inArray(mediaJobs.assetId, priorIds),
								inArray(mediaJobs.status, ['pending', 'processing']),
							),
						);

					oldAssetsToDelete = await tx
						.update(mediaAssets)
						.set({
							supersededAt: sql`COALESCE(${mediaAssets.supersededAt}, ${now})`,
							deletedAt: now,
							updatedAt: now,
						})
						.where(
							and(
								inArray(mediaAssets.id, priorIds),
								isNull(mediaAssets.deletedAt),
							),
						)
						.returning({
							id: mediaAssets.id,
							derivedBucket: mediaAssets.derivedBucket,
							derivedPrefix: mediaAssets.derivedPrefix,
						});
				}

				if (lockedUser) {
					const [plan] = await tx
						.select()
						.from(plans)
						.where(eq(plans.id, lockedUser.planId));

					if (plan) {
						const effectiveLimit =
							lockedUser.customStorageBytes ?? plan.maxStorageBytes;
						const usage = await this.mediaLifecycle.getTenantTotalUsageBytes(
							tx,
							lockedUser.id,
						);
						if (!lockedUser.isOverQuota && usage.totalBytes > effectiveLimit) {
							await tx
								.update(users)
								.set({
									isOverQuota: true,
									updatedAt: now,
								})
								.where(eq(users.id, lockedUser.id));
						}
					}
				}

				return {
					alreadyFinalized: false as const,
					jobStatus: 'completed' as MediaJobStatus,
					hlsStatus: 'ready' as MediaHlsStatus,
					userId: lockedJob.userId,
					bucketId: lockedJob.bucketId,
					updatedAsset: updatedAsset ?? asset,
					bucketIsPublicRead: bucket?.isPublicRead ?? false,
					oldAssetsToDelete,
				};
			}

			await tx
				.update(mediaJobs)
				.set({
					status: 'failed',
					finishedAt: now,
					lastError: payload.error ?? 'Video transcoding failed',
					lockedAt: null,
					lockedBy: null,
				})
				.where(eq(mediaJobs.id, lockedJob.id));

			const [failedAsset] = await tx
				.update(mediaAssets)
				.set({
					hlsStatus: 'failed',
					updatedAt: now,
				})
				.where(eq(mediaAssets.id, asset.id))
				.returning();

			return {
				alreadyFinalized: false as const,
				jobStatus: 'failed' as MediaJobStatus,
				hlsStatus: 'failed' as MediaHlsStatus,
				userId: lockedJob.userId,
				bucketId: lockedJob.bucketId,
				updatedAsset: failedAsset ?? asset,
				bucketIsPublicRead: bucket?.isPublicRead ?? false,
				oldAssetsToDelete: [] as Array<{
					id: string;
					derivedBucket: string;
					derivedPrefix: string;
				}>,
			};
		});

		if (txResult.alreadyFinalized) {
			return {
				ok: true,
				jobStatus: txResult.jobStatus,
				hlsStatus: txResult.hlsStatus,
			};
		}

		await this.deleteDerivedPrefixes(txResult.oldAssetsToDelete);
		await this.bucketsService.invalidateOverviewCache(txResult.userId);

		const asset = txResult.updatedAsset;
		if (asset.webhookUrl) {
			let signingSecret: string | null = null;
			try {
				signingSecret = await this.mediaKeys.getActiveWebhookSigningSecret(
					txResult.userId,
					txResult.bucketId,
				);
			} catch (err) {
				this.logger.warn(
					`Failed to resolve webhook signing secret for job ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}

			const dto = toMediaAssetDto(asset);
			const isReady = txResult.hlsStatus === 'ready';
			const hlsUrl =
				isReady && txResult.bucketIsPublicRead
					? `${this.cdnBaseUrl}/v/${asset.id}/hls/master.m3u8`
					: null;
			const posterUrl =
				isReady && txResult.bucketIsPublicRead
					? `${this.cdnBaseUrl}/v/${asset.id}/poster.webp`
					: null;

			void this.mediaWebhooks
				.sendJobWebhook({
					userId: txResult.userId,
					bucketId: txResult.bucketId,
					assetId: asset.id,
					jobId,
					objectKey: asset.objectKey,
					event: isReady ? 'media.video.ready' : 'media.video.failed',
					hlsStatus: txResult.hlsStatus,
					hlsUrl,
					posterUrl,
					hlsRenditions: dto.hlsRenditions,
					derivedBytes: asset.derivedBytes,
					durationMs: asset.durationMs,
					width: asset.width,
					height: asset.height,
					error: isReady ? null : (payload.error ?? 'Video transcoding failed'),
					webhookUrl: asset.webhookUrl,
					signingSecret,
				})
				.catch((err) => {
					this.logger.warn(
						`Async webhook dispatch failed for job ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
		}

		return {
			ok: true,
			jobStatus: txResult.jobStatus,
			hlsStatus: txResult.hlsStatus,
		};
	}
}
