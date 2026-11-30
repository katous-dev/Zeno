import { Inject, Injectable, Logger } from '@nestjs/common';
import {
	type AbortMultipartInput,
	type CompleteMediaUploadInput,
	type CompleteMultipartInput,
	type CreateFolderInput,
	type DeleteObjectsInput,
	type InitMultipartInput,
	type InitMultipartResponseDto,
	type ListObjectsQueryInput,
	type ListObjectsResponseDto,
	type PresignGetInput,
	type PresignPutInput,
	type PresignUrlResponseDto,
	S3_MAX_PARTS,
	type SignPartInput,
	type SignPartResponseDto,
	type TriggerTranscodeInput,
	abortMultipartSchema,
	completeMediaUploadSchema,
	completeMultipartSchema,
	createFolderSchema,
	deleteObjectsSchema,
	initMultipartSchema,
	listObjectsQuerySchema,
	presignGetSchema,
	presignPutSchema,
	signPartSchema,
	triggerTranscodeSchema,
} from '@rustfs-cloud/shared';
import { eq } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import { plans } from '../../infrastructure/database/schema';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RustfsS3Service } from '../../infrastructure/rustfs/rustfs-s3.client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { BucketsService, type RequestMeta } from '../buckets/buckets.service';
import { MediaLifecycleService } from '../media/media-lifecycle.service';

export const MPU_SESSION_TTL_SECONDS = 86_400;
export const DEFAULT_MPU_PART_SIZE_BYTES = 8 * 1024 * 1024;

export interface MultipartUploadSession {
	userId: string;
	bucketId: string;
	rustfsBucketName: string;
	key: string;
	contentType?: string;
	declaredSize: number;
	partSize: number;
	maxParts: number;
}

@Injectable()
export class ObjectsService {
	private readonly logger = new Logger(ObjectsService.name);

	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(BucketsService) private readonly bucketsService: BucketsService,
		@Inject(RustfsS3Service) private readonly rustfsS3: RustfsS3Service,
		@Inject(RedisService) private readonly redis: RedisService,
		@Inject(AuditLogsService)
		private readonly auditLogsService: AuditLogsService,
		@Inject(MediaLifecycleService)
		private readonly mediaLifecycle: MediaLifecycleService,
	) {}

	private mpuSessionKey(uploadId: string): string {
		return `mpu:${uploadId}`;
	}

	private async requireActiveBucketAccess(userId: string, bucketId: string) {
		const { bucket, user } = await this.bucketsService.verifyOwnership(
			userId,
			bucketId,
		);
		if (user.status === 'pending') {
			throw new AppError(
				'EMAIL_NOT_VERIFIED',
				403,
				'Email address has not been verified',
			);
		}
		if (user.status !== 'active') {
			throw new AppError('ACCOUNT_SUSPENDED', 403, 'Account is not active');
		}
		return { bucket, user };
	}

	private requireNotOverQuota(
		user: { isOverQuota: boolean },
		actionLabel: string,
	): void {
		if (user.isOverQuota) {
			throw new AppError(
				'QUOTA_EXCEEDED',
				403,
				`Cannot ${actionLabel} while account is over storage quota`,
			);
		}
	}

	private async getPlanOrThrow(planId: string) {
		const plan = await this.db.query.plans.findFirst({
			where: eq(plans.id, planId),
		});
		if (!plan) {
			throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
		}
		return plan;
	}

	private async getOwnedMultipartSession(
		userId: string,
		bucketId: string,
		uploadId: string,
	): Promise<MultipartUploadSession> {
		const raw = await this.redis.get(this.mpuSessionKey(uploadId));
		if (raw === null) {
			throw new AppError(
				'OBJECT_NOT_FOUND',
				404,
				'Multipart upload session not found or expired',
			);
		}

		const session = JSON.parse(raw) as MultipartUploadSession;
		if (session.userId !== userId || session.bucketId !== bucketId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Access denied to this multipart upload',
			);
		}

		return session;
	}

	async listObjects(
		userId: string,
		bucketId: string,
		rawQuery: ListObjectsQueryInput = {},
	): Promise<ListObjectsResponseDto> {
		const parsed = listObjectsQuerySchema.safeParse(rawQuery);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const query = parsed.data;

		const { bucket } = await this.requireActiveBucketAccess(userId, bucketId);
		return this.rustfsS3.listObjectsPage({
			bucketName: bucket.rustfsBucketName,
			prefix: query.prefix,
			continuationToken: query.cursor,
			maxKeys: query.limit,
		});
	}

	async createFolder(
		userId: string,
		bucketId: string,
		rawInput: CreateFolderInput,
		meta?: RequestMeta,
	): Promise<{ ok: true; prefix: string }> {
		const parsed = createFolderSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket, user } = await this.requireActiveBucketAccess(
			userId,
			bucketId,
		);
		this.requireNotOverQuota(user, 'create folder');

		await this.rustfsS3.putZeroByteFolder(
			bucket.rustfsBucketName,
			input.prefix,
		);
		await this.bucketsService.invalidateOverviewCache(userId);

		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'object.folder_create',
			resourceType: 'object',
			resourceId: bucket.id,
			metadata: {
				rustfsBucketName: bucket.rustfsBucketName,
				prefix: input.prefix,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return { ok: true, prefix: input.prefix };
	}

	async deleteObjects(
		userId: string,
		bucketId: string,
		rawInput: DeleteObjectsInput,
		meta?: RequestMeta,
	): Promise<{ ok: true; deletedCount: number }> {
		const parsed = deleteObjectsSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket } = await this.requireActiveBucketAccess(userId, bucketId);
		const { deletedCount } = await this.rustfsS3.deleteByKeysOrPrefix(
			bucket.rustfsBucketName,
			{
				keys: input.keys,
				folderPrefix: input.folderPrefix,
			},
		);

		await this.mediaLifecycle.cleanupDerivedAssetsForKeys(bucket.id, {
			keys: input.keys,
			folderPrefix: input.folderPrefix,
		});

		await this.bucketsService.invalidateOverviewCache(userId);
		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'object.delete',
			resourceType: 'object',
			resourceId: bucket.id,
			metadata: {
				rustfsBucketName: bucket.rustfsBucketName,
				deletedCount,
				...(input.folderPrefix
					? { folderPrefix: input.folderPrefix }
					: {
							keyCount: input.keys?.length ?? 0,
							keys: input.keys?.slice(0, 20),
						}),
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return { ok: true, deletedCount };
	}

	async presignPut(
		userId: string,
		bucketId: string,
		rawInput: PresignPutInput,
		meta?: RequestMeta,
	): Promise<PresignUrlResponseDto> {
		const parsed = presignPutSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket, user } = await this.requireActiveBucketAccess(
			userId,
			bucketId,
		);
		this.requireNotOverQuota(user, 'upload objects');

		const plan = await this.getPlanOrThrow(user.planId);
		if (input.sizeBytes > plan.maxFileSizeBytes) {
			throw new AppError(
				'FILE_TOO_LARGE',
				413,
				`File size exceeds plan maximum of ${plan.maxFileSizeBytes} bytes`,
			);
		}

		const signed = await this.rustfsS3.signPutObject({
			bucketName: bucket.rustfsBucketName,
			key: input.key,
			contentType: input.contentType,
			sizeBytes: input.sizeBytes,
		});

		await this.bucketsService.invalidateOverviewCache(userId);
		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'object.presign_put',
			resourceType: 'object',
			resourceId: bucket.id,
			metadata: {
				rustfsBucketName: bucket.rustfsBucketName,
				key: input.key,
				contentType: input.contentType,
				sizeBytes: input.sizeBytes,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return signed;
	}

	async presignGet(
		userId: string,
		bucketId: string,
		rawInput: PresignGetInput,
	): Promise<PresignUrlResponseDto> {
		const parsed = presignGetSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket } = await this.requireActiveBucketAccess(userId, bucketId);
		return this.rustfsS3.signGetObject(bucket.rustfsBucketName, input.key, {
			download: input.download,
			expiresInSec: input.expiresInSec,
		});
	}

	async initMultipart(
		userId: string,
		bucketId: string,
		rawInput: InitMultipartInput,
	): Promise<InitMultipartResponseDto> {
		const parsed = initMultipartSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket, user } = await this.requireActiveBucketAccess(
			userId,
			bucketId,
		);
		this.requireNotOverQuota(user, 'initiate multipart upload');

		const plan = await this.getPlanOrThrow(user.planId);
		if (input.declaredSize > plan.maxFileSizeBytes) {
			throw new AppError(
				'FILE_TOO_LARGE',
				413,
				`File size exceeds plan maximum of ${plan.maxFileSizeBytes} bytes`,
			);
		}

		const partSize = Math.max(
			DEFAULT_MPU_PART_SIZE_BYTES,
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

		const session: MultipartUploadSession = {
			userId,
			bucketId: bucket.id,
			rustfsBucketName: bucket.rustfsBucketName,
			key: input.key,
			contentType: input.contentType,
			declaredSize: input.declaredSize,
			partSize,
			maxParts,
		};

		try {
			await this.redis.setEx(
				this.mpuSessionKey(uploadId),
				MPU_SESSION_TTL_SECONDS,
				JSON.stringify(session),
			);
		} catch (err) {
			try {
				await this.rustfsS3.abortMultipart(
					bucket.rustfsBucketName,
					input.key,
					uploadId,
				);
			} catch {
				// Best-effort abort if Redis session persistence fails
			}
			throw err;
		}

		return { uploadId, partSize, maxParts };
	}

	async signMultipartPart(
		userId: string,
		bucketId: string,
		rawInput: SignPartInput,
	): Promise<SignPartResponseDto> {
		const parsed = signPartSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { user } = await this.requireActiveBucketAccess(userId, bucketId);
		const session = await this.getOwnedMultipartSession(
			userId,
			bucketId,
			input.uploadId,
		);
		this.requireNotOverQuota(user, 'upload multipart part');

		if (input.partNumber < 1 || input.partNumber > session.maxParts) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				`Part number must be between 1 and ${session.maxParts}`,
			);
		}

		const expectedContentLength =
			input.partNumber === session.maxParts
				? session.declaredSize - session.partSize * (session.maxParts - 1)
				: session.partSize;

		const { url } = await this.rustfsS3.signUploadPart(
			session.rustfsBucketName,
			session.key,
			input.uploadId,
			input.partNumber,
			expectedContentLength,
		);

		return { url, expectedContentLength };
	}

	private isTranscodeEligibilityError(err: unknown): err is AppError {
		return (
			err instanceof AppError &&
			(err.code === 'FORBIDDEN' ||
				err.code === 'FILE_TOO_LARGE' ||
				err.code === 'QUOTA_EXCEEDED')
		);
	}

	async completeMultipart(
		userId: string,
		bucketId: string,
		rawInput: CompleteMultipartInput,
		meta?: RequestMeta,
	): Promise<{
		ok: true;
		key: string;
		etag: string | null;
		assetId: string | null;
		jobId: string | null;
	}> {
		const parsed = completeMultipartSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket, user } = await this.requireActiveBucketAccess(
			userId,
			bucketId,
		);
		const session = await this.getOwnedMultipartSession(
			userId,
			bucketId,
			input.uploadId,
		);
		this.requireNotOverQuota(user, 'complete multipart upload');

		if (input.parts.length !== session.maxParts) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				`Expected ${session.maxParts} parts, received ${input.parts.length}`,
			);
		}

		const seenPartNumbers = new Set<number>();
		for (const part of input.parts) {
			if (part.partNumber < 1 || part.partNumber > session.maxParts) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					`Part number must be between 1 and ${session.maxParts}`,
				);
			}
			if (seenPartNumbers.has(part.partNumber)) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					`Duplicate part number ${part.partNumber}`,
				);
			}
			seenPartNumbers.add(part.partNumber);
		}

		const { etag } = await this.rustfsS3.completeMultipart({
			bucketName: session.rustfsBucketName,
			key: session.key,
			uploadId: input.uploadId,
			parts: input.parts,
		});

		await this.redis.del(this.mpuSessionKey(input.uploadId));
		await this.bucketsService.invalidateOverviewCache(userId);

		const normalizedEtag = etag ? etag.replace(/^"+|"+$/g, '') || null : null;
		let enqueuedAssetId: string | null = null;
		let enqueuedJobId: string | null = null;

		const recordMultipartAudit = () =>
			this.auditLogsService.record({
				actorUserId: userId,
				targetUserId: userId,
				action: 'object.multipart_complete',
				resourceType: 'object',
				resourceId: bucket.id,
				metadata: {
					rustfsBucketName: bucket.rustfsBucketName,
					key: session.key,
					declaredSize: session.declaredSize,
					partCount: session.maxParts,
					etag,
					...(enqueuedAssetId
						? { assetId: enqueuedAssetId, jobId: enqueuedJobId }
						: {}),
				},
				ipAddress: meta?.ipAddress ?? undefined,
				userAgent: meta?.userAgent ?? undefined,
			});

		if (
			bucket.autoTranscodeVideo &&
			this.mediaLifecycle.isVideoObject(
				session.key,
				session.contentType ?? null,
			) &&
			session.declaredSize > 0
		) {
			try {
				const enqueued = await this.mediaLifecycle.enqueueVideoAssetAndJob({
					userId,
					bucketId: bucket.id,
					objectKey: session.key,
					sourceSizeBytes: session.declaredSize,
					sourceEtag: normalizedEtag,
					contentType: session.contentType ?? null,
					autoEnqueueHls: true,
				});
				enqueuedAssetId = enqueued.asset.id;
				enqueuedJobId = enqueued.job?.id ?? null;
			} catch (err) {
				if (this.isTranscodeEligibilityError(err)) {
					this.logger.warn(
						`Skipping passive auto-transcode after multipart upload for bucket ${bucket.id} key "${session.key}": ${err.code} (${err.message})`,
					);
				} else {
					await recordMultipartAudit();
					throw err;
				}
			}
		}

		if (enqueuedAssetId === null) {
			await this.mediaLifecycle.cleanupActiveAssetsForKey(
				bucket.id,
				session.key,
			);
		}

		await recordMultipartAudit();

		return {
			ok: true,
			key: session.key,
			etag,
			assetId: enqueuedAssetId,
			jobId: enqueuedJobId,
		};
	}

	async completePut(
		userId: string,
		bucketId: string,
		rawInput: CompleteMediaUploadInput,
		meta?: RequestMeta,
	): Promise<{
		ok: true;
		key: string;
		sizeBytes: number;
		etag: string | null;
		assetId: string | null;
		jobId: string | null;
	}> {
		const parsed = completeMediaUploadSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		if (!input.key || input.key.trim().length === 0) {
			throw new AppError('VALIDATION_ERROR', 400, 'Object key is required');
		}
		if (input.uploadId !== undefined || input.parts !== undefined) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'complete-put only supports single PUT uploads',
			);
		}

		const { bucket } = await this.requireActiveBucketAccess(userId, bucketId);
		const head = await this.rustfsS3.headObject(
			bucket.rustfsBucketName,
			input.key,
		);

		await this.bucketsService.invalidateOverviewCache(userId);

		let assetId: string | null = null;
		let jobId: string | null = null;

		const recordPutCompleteAudit = () =>
			this.auditLogsService.record({
				actorUserId: userId,
				targetUserId: userId,
				action: 'object.put_complete',
				resourceType: 'object',
				resourceId: bucket.id,
				metadata: {
					rustfsBucketName: bucket.rustfsBucketName,
					key: input.key,
					sizeBytes: head.sizeBytes,
					etag: head.etag,
					assetId,
					jobId,
				},
				ipAddress: meta?.ipAddress ?? undefined,
				userAgent: meta?.userAgent ?? undefined,
			});

		const isExplicitTranscode = input.transcodeVideo === true;
		const shouldAutoTranscode =
			(bucket.autoTranscodeVideo || isExplicitTranscode) &&
			input.transcodeVideo !== false &&
			this.mediaLifecycle.isVideoObject(input.key, head.contentType) &&
			head.sizeBytes > 0;

		if (shouldAutoTranscode) {
			try {
				const enqueued = await this.mediaLifecycle.enqueueVideoAssetAndJob({
					userId,
					bucketId: bucket.id,
					objectKey: input.key,
					sourceSizeBytes: head.sizeBytes,
					sourceEtag: head.etag,
					contentType: head.contentType,
					webhookUrl: input.webhookUrl ?? null,
					autoEnqueueHls: true,
				});
				assetId = enqueued.asset.id;
				jobId = enqueued.job?.id ?? null;
			} catch (err) {
				if (!isExplicitTranscode && this.isTranscodeEligibilityError(err)) {
					this.logger.warn(
						`Skipping passive auto-transcode after PUT upload for bucket ${bucket.id} key "${input.key}": ${err.code} (${err.message})`,
					);
				} else {
					await recordPutCompleteAudit();
					throw err;
				}
			}
		}

		if (assetId === null) {
			await this.mediaLifecycle.cleanupActiveAssetsForKey(
				bucket.id,
				input.key,
			);
		}

		await recordPutCompleteAudit();

		return {
			ok: true,
			key: input.key,
			sizeBytes: head.sizeBytes,
			etag: head.etag,
			assetId,
			jobId,
		};
	}

	async triggerManualTranscode(
		userId: string,
		bucketId: string,
		rawInput: TriggerTranscodeInput,
		meta?: RequestMeta,
	): Promise<{ ok: true; assetId: string; jobId: string | null }> {
		const parsed = triggerTranscodeSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		const { bucket, user } = await this.requireActiveBucketAccess(
			userId,
			bucketId,
		);
		this.requireNotOverQuota(user, 'trigger video transcoding');

		const head = await this.rustfsS3.headObject(
			bucket.rustfsBucketName,
			input.key,
		);

		const { asset, job } = await this.mediaLifecycle.enqueueVideoAssetAndJob({
			userId,
			bucketId: bucket.id,
			objectKey: input.key,
			sourceSizeBytes: head.sizeBytes,
			sourceEtag: head.etag,
			contentType: head.contentType,
			webhookUrl: input.webhookUrl ?? null,
			autoEnqueueHls: true,
			kind: 'video',
		});

		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'object.transcode_trigger',
			resourceType: 'object',
			resourceId: bucket.id,
			metadata: {
				rustfsBucketName: bucket.rustfsBucketName,
				key: input.key,
				assetId: asset.id,
				jobId: job?.id ?? null,
				sourceSizeBytes: head.sizeBytes,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return {
			ok: true,
			assetId: asset.id,
			jobId: job?.id ?? null,
		};
	}

	async abortMultipart(
		userId: string,
		bucketId: string,
		rawInput: AbortMultipartInput,
	): Promise<{ ok: true }> {
		const parsed = abortMultipartSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		await this.requireActiveBucketAccess(userId, bucketId);
		const session = await this.getOwnedMultipartSession(
			userId,
			bucketId,
			input.uploadId,
		);

		await this.rustfsS3.abortMultipart(
			session.rustfsBucketName,
			session.key,
			input.uploadId,
		);
		await this.redis.del(this.mpuSessionKey(input.uploadId));

		return { ok: true };
	}
}
