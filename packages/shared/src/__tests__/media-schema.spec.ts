import { describe, expect, it } from 'vitest';
import {
	type BucketDto,
	type CreateMediaApiKeyResponseDto,
	HLS_RESOLUTION_LADDER,
	MEDIA_API_KEY_SCOPES,
	MEDIA_PRESETS,
	type MediaApiKeyDto,
	type MediaAssetDto,
	type MediaJobDto,
	type MediaSignedUrlResponseDto,
	type MediaUploadInitResponseDto,
	type PlanDto,
	type StorageOverviewDto,
	buildImageSignMessage,
	buildVideoHlsSignMessage,
	completeMediaUploadSchema,
	createBucketSchema,
	createMediaApiKeySchema,
	imageTransformOpsSchema,
	initMediaUploadSchema,
	signMediaUrlSchema,
	triggerTranscodeSchema,
	updateBucketMediaSettingsSchema,
	updateBucketQuotaSchema,
} from '../index';

describe('media shared schemas', () => {
	it('exports expected media constants', () => {
		expect(MEDIA_PRESETS).toEqual(['thumb', 'sm', 'md', 'lg', 'orig']);
		expect(HLS_RESOLUTION_LADDER).toEqual([360, 720, 1080]);
		expect(MEDIA_API_KEY_SCOPES).toEqual(['upload', 'sign_url', 'read_jobs']);
	});

	it('rejects wildcard and invalid URLs in uploadCorsOrigins while allowing valid origins', () => {
		expect(
			updateBucketMediaSettingsSchema.safeParse({ uploadCorsOrigins: ['*'] })
				.success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['https://*.example.com'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['javascript:alert(1)'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['http://'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['https://shop.example.com/'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['https://shop.example.com/path'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['https://shop.example.com?a=1'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['https://shop.example.com#hash'],
			}).success,
		).toBe(false);
		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: ['https://user:pass@shop.example.com'],
			}).success,
		).toBe(false);
		expect(updateBucketMediaSettingsSchema.safeParse({}).success).toBe(false);

		expect(
			updateBucketMediaSettingsSchema.safeParse({
				uploadCorsOrigins: [
					'https://shop.example.com',
					'http://localhost:3000',
				],
				cdnCorsOrigins: ['*'],
				autoTranscodeVideo: true,
				cdnEnabled: true,
			}).success,
		).toBe(true);
	});

	it('rejects negative or non-positive quotas and caps safe integers cleanly', () => {
		expect(
			createBucketSchema.safeParse({
				displayName: 'media-bucket',
				quotaBytes: Number.MAX_SAFE_INTEGER + 100,
			}).success,
		).toBe(false);
		expect(
			updateBucketQuotaSchema.safeParse({
				quotaBytes: Number.MAX_SAFE_INTEGER + 100,
			}).success,
		).toBe(false);
		expect(
			createBucketSchema.safeParse({
				displayName: 'media-bucket',
				quotaBytes: Number.MAX_SAFE_INTEGER,
			}).success,
		).toBe(true);

		expect(
			initMediaUploadSchema.safeParse({
				bucketId: '00000000-0000-4000-8000-000000000001',
				key: 'videos/demo.mp4',
				declaredSize: Number.MAX_SAFE_INTEGER + 100,
				contentType: 'video/mp4',
			}).success,
		).toBe(false);
		expect(
			initMediaUploadSchema.safeParse({
				bucketId: '00000000-0000-4000-8000-000000000001',
				key: 'videos/demo.mp4',
				declaredSize: 0,
				contentType: 'video/mp4',
			}).success,
		).toBe(false);
		expect(
			initMediaUploadSchema.safeParse({
				bucketId: '00000000-0000-4000-8000-000000000001',
				key: '../escape.mp4',
				declaredSize: 1024,
				contentType: 'video/mp4',
			}).success,
		).toBe(false);
		expect(
			initMediaUploadSchema.safeParse({
				bucketId: '00000000-0000-4000-8000-000000000001',
				key: 'videos/demo.mp4',
				declaredSize: 1024,
				contentType: 'video/mp4',
				transcodeVideo: true,
				webhookUrl: 'https://api.example.com/webhooks/zeno',
			}).success,
		).toBe(true);
	});

	it('builds deterministic canonical HMAC messages', () => {
		expect(
			buildImageSignMessage(
				1800000000,
				'eyJ3Ijo0MDB9',
				'u12345678-media',
				'a/b.png',
			),
		).toBe('s:1800000000:eyJ3Ijo0MDB9:u12345678-media:a/b.png');
		expect(
			buildVideoHlsSignMessage(
				1800000000,
				'00000000-0000-4000-8000-000000000009',
			),
		).toBe('vs:1800000000:00000000-0000-4000-8000-000000000009');
	});

	it('validates media API key scopes', () => {
		expect(
			createMediaApiKeySchema.safeParse({
				name: 'web-app',
				scopes: ['upload', 'sign_url'],
			}).success,
		).toBe(true);
		expect(
			createMediaApiKeySchema.safeParse({
				name: 'web-app',
				scopes: ['invalid_scope'],
			}).success,
		).toBe(false);
		expect(
			createMediaApiKeySchema.safeParse({ name: 'web-app', scopes: [] })
				.success,
		).toBe(false);
		expect(
			createMediaApiKeySchema.safeParse({
				name: 'web-app',
				scopes: ['upload', 'upload'],
			}).success,
		).toBe(false);
	});

	it('validates imageTransformOpsSchema bounds and enums', () => {
		expect(
			imageTransformOpsSchema.safeParse({
				w: 800,
				h: 600,
				fit: 'cover',
				q: 85,
				f: 'webp',
			}).success,
		).toBe(true);
		expect(imageTransformOpsSchema.safeParse({}).success).toBe(true);
		expect(imageTransformOpsSchema.safeParse({ w: 0 }).success).toBe(false);
		expect(imageTransformOpsSchema.safeParse({ w: 4097 }).success).toBe(false);
		expect(imageTransformOpsSchema.safeParse({ h: 4097 }).success).toBe(false);
		expect(imageTransformOpsSchema.safeParse({ q: 0 }).success).toBe(false);
		expect(imageTransformOpsSchema.safeParse({ q: 96 }).success).toBe(false);
		expect(imageTransformOpsSchema.safeParse({ fit: 'fill' }).success).toBe(
			false,
		);
		expect(imageTransformOpsSchema.safeParse({ f: 'svg' }).success).toBe(false);
	});

	it('validates signMediaUrlSchema for image and video HLS modes with bounded expiresInSec', () => {
		const imgParsed = signMediaUrlSchema.safeParse({
			bucketId: '00000000-0000-4000-8000-000000000001',
			key: 'photos/hero.png',
			ops: { w: 400, f: 'webp' },
		});
		expect(imgParsed.success).toBe(true);
		if (imgParsed.success) {
			expect(imgParsed.data.expiresInSec).toBe(3600);
		}

		const hlsParsed = signMediaUrlSchema.safeParse({
			assetId: '00000000-0000-4000-8000-000000000009',
			expiresInSec: 604_800,
		});
		expect(hlsParsed.success).toBe(true);

		expect(
			signMediaUrlSchema.safeParse({
				assetId: '00000000-0000-4000-8000-000000000009',
				expiresInSec: 59,
			}).success,
		).toBe(false);
		expect(
			signMediaUrlSchema.safeParse({
				assetId: '00000000-0000-4000-8000-000000000009',
				expiresInSec: 604_801,
			}).success,
		).toBe(false);
		expect(
			signMediaUrlSchema.safeParse({
				bucketId: '00000000-0000-4000-8000-000000000001',
				key: 'photos/hero.png',
				assetId: '00000000-0000-4000-8000-000000000009',
			}).success,
		).toBe(false);
	});

	it('validates completeMediaUploadSchema and triggerTranscodeSchema', () => {
		expect(completeMediaUploadSchema.safeParse({}).success).toBe(true);
		expect(
			completeMediaUploadSchema.safeParse({
				uploadId: 'u1',
				parts: [{ partNumber: 1, etag: '"abc"' }],
			}).success,
		).toBe(true);
		expect(
			completeMediaUploadSchema.safeParse({ uploadId: 'u1' }).success,
		).toBe(false);
		expect(
			triggerTranscodeSchema.safeParse({ key: 'videos/clip.mp4' }).success,
		).toBe(true);
		expect(triggerTranscodeSchema.safeParse({ key: '/bad.mp4' }).success).toBe(
			false,
		);
	});

	it('exposes media DTO types and optional API DTO extensions cleanly', () => {
		const key: MediaApiKeyDto = {
			id: 'k1',
			userId: 'u1',
			bucketId: null,
			name: 'prod',
			keyPrefix: 'zeno_mk_1234',
			scopes: ['upload', 'sign_url'],
			status: 'active',
			lastUsedAt: null,
			createdAt: '2026-11-29T00:00:00.000Z',
		};
		const createKeyRes: CreateMediaApiKeyResponseDto = {
			key,
			apiKey: 'zeno_mk_secret',
			webhookSecret: 'whsec_secret',
		};
		const asset: MediaAssetDto = {
			id: 'a1',
			userId: 'u1',
			bucketId: 'b1',
			objectKey: 'videos/demo.mp4',
			kind: 'video',
			sourceSizeBytes: 1024,
			sourceEtag: '"etag"',
			mimeDetected: 'video/mp4',
			width: 1920,
			height: 1080,
			durationMs: 12000,
			derivedBucket: 'zeno-media-derived',
			derivedPrefix: 'u1/b1/a1',
			derivedBytes: 2048,
			hlsStatus: 'ready',
			hlsRenditions: [{ height: 720, width: 1280 }],
			webhookUrl: null,
			supersededAt: null,
			createdAt: '2026-11-29T00:00:00.000Z',
			updatedAt: '2026-11-29T00:00:00.000Z',
			deletedAt: null,
		};
		const job: MediaJobDto = {
			id: 'j1',
			assetId: 'a1',
			userId: 'u1',
			bucketId: 'b1',
			jobType: 'video_hls',
			status: 'completed',
			attempts: 1,
			maxAttempts: 3,
			lastError: null,
			startedAt: '2026-11-29T00:00:01.000Z',
			finishedAt: '2026-11-29T00:00:10.000Z',
			createdAt: '2026-11-29T00:00:00.000Z',
		};
		const initRes: MediaUploadInitResponseDto = {
			assetId: 'a1',
			method: 'put',
			uploadSession: {
				uploadUrl: 'https://s3.example.com/presigned',
				expiresInSec: 900,
			},
		};
		const signRes: MediaSignedUrlResponseDto = {
			url: 'https://cdn.example.com/s/sig/1800000000/ops/bucket/key',
			expiresAt: '2026-11-29T01:00:00.000Z',
		};
		const bucket: BucketDto = {
			id: 'b1',
			userId: 'u1',
			displayName: 'media',
			rustfsBucketName: 'u1-media',
			quotaBytes: 1024,
			usedBytesCached: 0,
			objectCountCached: 0,
			usageSyncedAt: null,
			isPublicRead: true,
			publicAccessBlock: false,
			autoTranscodeVideo: true,
			uploadCorsOrigins: ['https://shop.example.com'],
			cdnCorsOrigins: ['*'],
			cdnEnabled: true,
			createdAt: '2026-11-29T00:00:00.000Z',
			updatedAt: '2026-11-29T00:00:00.000Z',
		};
		const plan: PlanDto = {
			id: 'p1',
			code: 'pro',
			name: 'Pro',
			maxStorageBytes: 1024,
			maxBuckets: 10,
			maxAccessKeys: 10,
			maxFileSizeBytes: 1024,
			allowVideoHls: true,
			maxVideoTranscodeBytes: 1_073_741_824,
			maxVideoDurationSec: 1800,
			isActive: true,
		};
		const overview: StorageOverviewDto = {
			totalUsedBytes: 0,
			totalDerivedBytes: 2048,
			totalAllocatedQuotaBytes: 1024,
			totalObjectCount: 0,
			effectiveStorageLimitBytes: 1024,
			maxBuckets: 10,
			activeBucketCount: 1,
			maxAccessKeys: 10,
			activeAccessKeyCount: 0,
			maxFileSizeBytes: 1024,
			planCode: 'pro',
			planName: 'Pro',
			isOverQuota: false,
			s3Endpoint: 'https://s3.example.com',
			s3Region: 'us-east-1',
			cdnEndpoint: 'https://cdn.example.com',
			bucketPrefix: 'u1-',
			lastSyncedAt: null,
		};

		expect(createKeyRes.key.id).toBe('k1');
		expect(asset.hlsStatus).toBe('ready');
		expect(job.status).toBe('completed');
		expect(initRes.method).toBe('put');
		expect(signRes.url).toContain('/s/');
		expect(bucket.autoTranscodeVideo).toBe(true);
		expect(plan.allowVideoHls).toBe(true);
		expect(overview.totalDerivedBytes).toBe(2048);
	});
});
