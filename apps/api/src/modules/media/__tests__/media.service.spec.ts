import 'reflect-metadata';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import {
	buildImageSignMessage,
	buildVideoHlsSignMessage,
} from '@rustfs-cloud/shared';
import { and, eq, isNull } from 'drizzle-orm';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { decryptSecret, encryptSecret } from '../../../common/crypto/aes-gcm';
import { signAccessToken } from '../../../common/guards/jwt-auth.guard';
import { ConfigModule, type EnvConfig, loadEnv } from '../../../config/env';
import {
	DRIZZLE_DB,
	DatabaseModule,
	type DrizzleDb,
} from '../../../infrastructure/database/database.module';
import {
	auditLogs,
	buckets,
	mediaApiKeys,
	mediaAssets,
	mediaJobs,
	plans,
	users,
} from '../../../infrastructure/database/schema';
import { RedisModule } from '../../../infrastructure/redis/redis.module';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { RustfsS3Service } from '../../../infrastructure/rustfs/rustfs-s3.client';
import { RustfsModule } from '../../../infrastructure/rustfs/rustfs.module';
import { buildFastifyAdapter, configureFastifyApp } from '../../../main';
import { AuditLogsModule } from '../../audit-logs/audit-logs.module';
import { BucketsModule } from '../../buckets/buckets.module';
import {
	MEDIA_JOBS_NOTIFY_KEY,
	MediaLifecycleService,
} from '../media-lifecycle.service';
import { MediaKeysService } from '../media-keys.service';
import { MediaSigningService } from '../media-signing.service';
import { MediaUploadsService } from '../media-uploads.service';
import { MediaWebhooksService } from '../media-webhooks.service';
import { MediaModule } from '../media.module';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe('MediaModule — Encryption, Keys, Guards, Direct Uploads, Signing & Webhooks', () => {
	let app: NestFastifyApplication;
	let db: DrizzleDb;
	let redis: RedisService;
	let rustfsS3: RustfsS3Service;
	let mediaKeysService: MediaKeysService;
	let mediaLifecycleService: MediaLifecycleService;
	let mediaUploadsService: MediaUploadsService;
	let mediaSigningService: MediaSigningService;
	let mediaWebhooksService: MediaWebhooksService;
	let env: EnvConfig;

	const createdPlanIds: string[] = [];
	const createdUserIds: string[] = [];
	const createdRedisKeys: string[] = [];

	async function createTestPlan(overrides?: {
		maxStorageBytes?: number;
		maxFileSizeBytes?: number;
		allowVideoHls?: boolean;
		maxVideoTranscodeBytes?: number | null;
	}) {
		const suffix = randomBytes(4).toString('hex');
		const [plan] = await db
			.insert(plans)
			.values({
				code: `med_${suffix}`,
				name: `Media Test Plan ${suffix}`,
				maxStorageBytes: overrides?.maxStorageBytes ?? 10 * GiB,
				maxBuckets: 5,
				maxAccessKeys: 5,
				maxFileSizeBytes: overrides?.maxFileSizeBytes ?? 50 * MiB,
				allowVideoHls: overrides?.allowVideoHls ?? true,
				maxVideoTranscodeBytes:
					overrides?.maxVideoTranscodeBytes !== undefined
						? overrides.maxVideoTranscodeBytes
						: 500 * MiB,
				maxVideoDurationSec: 1800,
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
			status?: 'pending' | 'active' | 'suspended';
			isOverQuota?: boolean;
			customStorageBytes?: number | null;
		},
	) {
		const suffix = randomBytes(4).toString('hex');
		const bucketPrefix = `u${suffix}-`;
		const [user] = await db
			.insert(users)
			.values({
				email: `media-user-${suffix}@test.local`,
				passwordHash: 'argon2id-test-hash',
				fullName: `Media Tenant ${suffix}`,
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

	async function createTestBucket(
		user: { id: string; bucketPrefix: string },
		overrides?: {
			displayName?: string;
			quotaBytes?: number;
			usedBytesCached?: number;
			autoTranscodeVideo?: boolean;
			isPublicRead?: boolean;
		},
	) {
		const suffix = randomBytes(4).toString('hex');
		const displayName = overrides?.displayName ?? `med-${suffix}`;
		const [bucket] = await db
			.insert(buckets)
			.values({
				userId: user.id,
				displayName,
				rustfsBucketName: `${user.bucketPrefix}${displayName}`,
				quotaBytes: overrides?.quotaBytes ?? 1 * GiB,
				usedBytesCached: overrides?.usedBytesCached ?? 0,
				autoTranscodeVideo: overrides?.autoTranscodeVideo ?? false,
				isPublicRead: overrides?.isPublicRead ?? false,
				publicAccessBlock: !(overrides?.isPublicRead ?? false),
			})
			.returning();
		if (!bucket) {
			throw new Error('Failed to create test bucket');
		}
		return bucket;
	}

	function mockDnsLookup(addresses: string[], once = false) {
		const payload = addresses.map((address) => ({
			address,
			family: address.includes(':') ? 6 : 4,
		}));
		const spy = vi.spyOn(dns, 'lookup');
		if (once) {
			return spy.mockResolvedValueOnce(payload as never);
		}
		return spy.mockResolvedValue(payload as never);
	}

	function makeJwtHeader(user: {
		id: string;
		email: string;
		role: 'user' | 'super_admin';
		bucketPrefix: string;
	}) {
		const token = signAccessToken(
			{
				userId: user.id,
				email: user.email,
				role: user.role,
				bucketPrefix: user.bucketPrefix,
			},
			env.JWT_ACCESS_SECRET,
		);
		return { authorization: `Bearer ${token}` };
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
				MediaModule,
			],
		}).compile();

		app = moduleRef.createNestApplication<NestFastifyApplication>(
			buildFastifyAdapter(),
		);
		await configureFastifyApp(app, env);
		await app.init();
		await app.getHttpAdapter().getInstance().ready();

		db = moduleRef.get<DrizzleDb>(DRIZZLE_DB);
		redis = moduleRef.get<RedisService>(RedisService);
		rustfsS3 = moduleRef.get<RustfsS3Service>(RustfsS3Service);
		mediaKeysService = moduleRef.get<MediaKeysService>(MediaKeysService);
		mediaLifecycleService = moduleRef.get<MediaLifecycleService>(
			MediaLifecycleService,
		);
		mediaUploadsService = moduleRef.get<MediaUploadsService>(MediaUploadsService);
		mediaSigningService = moduleRef.get<MediaSigningService>(MediaSigningService);
		mediaWebhooksService =
			moduleRef.get<MediaWebhooksService>(MediaWebhooksService);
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
				await db.delete(auditLogs).where(eq(auditLogs.targetUserId, uid));
				await db.delete(mediaJobs).where(eq(mediaJobs.userId, uid));
				await db.delete(mediaAssets).where(eq(mediaAssets.userId, uid));
				await db.delete(mediaApiKeys).where(eq(mediaApiKeys.userId, uid));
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

	describe('aes-gcm encryption utility', () => {
		it('round-trips plaintext secrets with v1.<iv>.<tag>.<cipher> format and rejects tampering or wrong key', () => {
			const master = 'test-master-encryption-secret-32-chars-minimum';
			const secret = 'whsec_super_secret_value_123456';

			const encrypted = encryptSecret(secret, master);
			expect(encrypted.startsWith('v1.')).toBe(true);
			expect(encrypted.split('.')).toHaveLength(4);
			expect(encrypted).not.toContain(secret);

			expect(decryptSecret(encrypted, master)).toBe(secret);

			// Wrong master secret fails
			expect(() =>
				decryptSecret(encrypted, 'wrong-master-encryption-secret-32-chars'),
			).toThrow();

			// Tampered tag fails (flip first char to mutate actual tag bits, not trailing base64 padding bits)
			const parts = encrypted.split('.');
			const flippedTag = `${parts[2]?.startsWith('A') ? 'B' : 'A'}${parts[2]?.slice(1)}`;
			expect(() =>
				decryptSecret(`${parts[0]}.${parts[1]}.${flippedTag}.${parts[3]}`, master),
			).toThrow();

			// Tampered ciphertext fails
			const flippedCipher = `${parts[3]?.startsWith('A') ? 'B' : 'A'}${parts[3]?.slice(1)}`;
			expect(() =>
				decryptSecret(`${parts[0]}.${parts[1]}.${parts[2]}.${flippedCipher}`, master),
			).toThrow();

			// Malformed version fails
			expect(() =>
				decryptSecret(`v2.${parts[1]}.${parts[2]}.${parts[3]}`, master),
			).toThrow();
		});
	});

	describe('MediaKeysService & Guards', () => {
		it('creates keys with one-time secrets, hashes apiKey with SHA-256, encrypts webhookSecret, rotates, authenticates, and revokes', async () => {
			const plan = await createTestPlan();
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user);

			const created = await mediaKeysService.createKey(user.id, {
				name: 'Mobile App Uploader',
				bucketId: bucket.id,
				scopes: ['upload', 'sign_url'],
			});

			expect(created.apiKey.startsWith('zeno_mk_')).toBe(true);
			expect(created.webhookSecret.length).toBeGreaterThanOrEqual(32);
			expect(created.key.bucketId).toBe(bucket.id);
			expect(created.key.scopes).toEqual(['upload', 'sign_url']);
			expect(created.key.status).toBe('active');
			expect(created.key.keyPrefix).toBe(created.apiKey.slice(0, 16));

			// Verify DB stores SHA-256 hash and encrypted webhookSecret (never plaintext)
			const [dbRow] = await db
				.select()
				.from(mediaApiKeys)
				.where(eq(mediaApiKeys.id, created.key.id));
			expect(dbRow).toBeDefined();
			expect(dbRow?.keyHash).toBe(
				createHash('sha256').update(created.apiKey, 'utf8').digest('hex'),
			);
			expect(dbRow?.webhookSecretEncrypted).not.toContain(created.webhookSecret);
			expect(
				decryptSecret(
					dbRow?.webhookSecretEncrypted ?? '',
					env.MEDIA_SECRET_ENCRYPTION_KEY,
				),
			).toBe(created.webhookSecret);

			// List endpoint never leaks secrets
			const listRes = await app.inject({
				method: 'GET',
				url: '/api/media/keys',
				headers: makeJwtHeader(user),
			});
			expect(listRes.statusCode).toBe(200);
			const listJson = listRes.json();
			expect(Array.isArray(listJson)).toBe(true);
			expect(JSON.stringify(listJson)).not.toContain(created.apiKey);
			expect(JSON.stringify(listJson)).not.toContain(created.webhookSecret);
			expect(JSON.stringify(listJson)).not.toContain('webhookSecretEncrypted');
			expect(JSON.stringify(listJson)).not.toContain('keyHash');

			// Authenticate API key via SHA-256 lookup & update lastUsedAt
			const authCtx = await mediaKeysService.authenticateApiKey(created.apiKey);
			expect(authCtx).toEqual({
				userId: user.id,
				keyId: created.key.id,
				bucketId: bucket.id,
				scopes: ['upload', 'sign_url'],
			});

			const [afterAuthRow] = await db
				.select()
				.from(mediaApiKeys)
				.where(eq(mediaApiKeys.id, created.key.id));
			expect(afterAuthRow?.lastUsedAt).not.toBeNull();

			// Rotate webhook secret
			const rotated = await mediaKeysService.rotateWebhookSecret(
				user.id,
				created.key.id,
			);
			expect(rotated.keyId).toBe(created.key.id);
			expect(rotated.webhookSecret).not.toBe(created.webhookSecret);
			const [afterRotateRow] = await db
				.select()
				.from(mediaApiKeys)
				.where(eq(mediaApiKeys.id, created.key.id));
			expect(
				decryptSecret(
					afterRotateRow?.webhookSecretEncrypted ?? '',
					env.MEDIA_SECRET_ENCRYPTION_KEY,
				),
			).toBe(rotated.webhookSecret);

			// MediaApiKeyGuard rejects missing/malformed Bearer token
			const missingAuthRes = await app.inject({
				method: 'GET',
				url: `/api/v1/media/assets/${randomUUID()}`,
			});
			expect(missingAuthRes.statusCode).toBe(401);

			// MediaApiKeyGuard enforces scope (created key does not have read_jobs)
			const forbiddenAssetRes = await app.inject({
				method: 'GET',
				url: `/api/v1/media/assets/${randomUUID()}`,
				headers: { authorization: `Bearer ${created.apiKey}` },
			});
			expect(forbiddenAssetRes.statusCode).toBe(403);

			// Revoke key -> authenticateApiKey rejects
			await mediaKeysService.revokeKey(user.id, created.key.id);
			await expect(
				mediaKeysService.authenticateApiKey(created.apiKey),
			).rejects.toMatchObject({
				code: 'UNAUTHORIZED',
				status: 401,
			});

			// Rotating a revoked key is rejected
			await expect(
				mediaKeysService.rotateWebhookSecret(user.id, created.key.id),
			).rejects.toMatchObject({
				code: 'CONFLICT',
				status: 409,
			});
		});

		it('enforces InternalMediaSecretGuard on /api/internal/media/jobs/:jobId/complete', async () => {
			const missingSecretRes = await app.inject({
				method: 'POST',
				url: `/api/internal/media/jobs/${randomUUID()}/complete`,
				payload: { status: 'completed' },
			});
			expect(missingSecretRes.statusCode).toBe(401);

			const wrongSecretRes = await app.inject({
				method: 'POST',
				url: `/api/internal/media/jobs/${randomUUID()}/complete`,
				headers: { 'x-zeno-internal-secret': 'wrong-secret' },
				payload: { status: 'completed' },
			});
			expect(wrongSecretRes.statusCode).toBe(401);

			// Valid internal secret reaches handler (404 for unknown jobId)
			const validSecretRes = await app.inject({
				method: 'POST',
				url: `/api/internal/media/jobs/${randomUUID()}/complete`,
				headers: { 'x-zeno-internal-secret': env.MEDIA_INTERNAL_WEBHOOK_SECRET },
				payload: { status: 'completed' },
			});
			expect(validSecretRes.statusCode).toBe(404);
		});

		it('prefers active key with non-null lastUsedAt over newer unused active key in getActiveWebhookSigningSecret', async () => {
			const plan = await createTestPlan();
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user);

			const usedKey = await mediaKeysService.createKey(user.id, {
				name: 'Used Key',
				bucketId: bucket.id,
				scopes: ['upload'],
			});
			await mediaKeysService.authenticateApiKey(usedKey.apiKey);

			// Create a newer key with lastUsedAt = null
			await new Promise((r) => setTimeout(r, 15));
			const unusedNewerKey = await mediaKeysService.createKey(user.id, {
				name: 'Newer Unused Key',
				bucketId: bucket.id,
				scopes: ['upload'],
			});
			expect(unusedNewerKey.key.lastUsedAt).toBeNull();

			const resolvedSecret =
				await mediaKeysService.getActiveWebhookSigningSecret(
					user.id,
					bucket.id,
				);
			expect(resolvedSecret).toBe(usedKey.webhookSecret);
		});
	});

	describe('MediaUploadsService — Direct Uploads, Overwrite & Worker Completion', () => {
		it('initializes single PUT (<= 10 MiB) and Multipart (> 10 MiB) uploads and enforces quota/plan/scope/SSRF', async () => {
			const plan = await createTestPlan({
				maxStorageBytes: 100 * MiB,
				maxFileSizeBytes: 50 * MiB,
				allowVideoHls: true,
				maxVideoTranscodeBytes: 25 * MiB,
			});
			const user = await createTestUser(plan.id);
			const bucketA = await createTestBucket(user, { displayName: 'bucket-a' });
			const bucketB = await createTestBucket(user, { displayName: 'bucket-b' });

			mockDnsLookup(['93.184.216.34']);
			vi.spyOn(rustfsS3, 'signPutObject').mockResolvedValue({
				url: 'https://s3.test.local/put-presigned',
				expiresInSec: 900,
			});
			vi.spyOn(rustfsS3, 'initMultipart').mockResolvedValue({
				uploadId: 'mpu-upload-123',
			});
			vi.spyOn(rustfsS3, 'signUploadPart').mockImplementation(
				async (_b, _k, _u, partNumber) => ({
					url: `https://s3.test.local/part-${partNumber}`,
					expiresInSec: 3600,
				}),
			);

			// Single PUT for 5 MiB
			const putInit = await mediaUploadsService.initUpload(user.id, bucketA.id, {
				bucketId: bucketA.id,
				key: 'photos/hero.png',
				declaredSize: 5 * MiB,
				contentType: 'image/png',
			});
			expect(putInit.method).toBe('put');
			expect(putInit.uploadSession.uploadUrl).toBe(
				'https://s3.test.local/put-presigned',
			);
			createdRedisKeys.push(`media:upload:${putInit.assetId}`);

			// Multipart for 20 MiB (> 10 MiB, 8 MiB parts => 3 parts: 8, 8, 4 MiB)
			const mpuInit = await mediaUploadsService.initUpload(user.id, bucketA.id, {
				bucketId: bucketA.id,
				key: 'videos/clip.mp4',
				declaredSize: 20 * MiB,
				contentType: 'video/mp4',
				transcodeVideo: true,
				webhookUrl: 'https://hooks.example.com/media',
			});
			expect(mpuInit.method).toBe('multipart');
			expect(mpuInit.uploadSession.uploadId).toBe('mpu-upload-123');
			expect(mpuInit.uploadSession.maxParts).toBe(3);
			expect(mpuInit.uploadSession.parts).toHaveLength(3);
			expect(mpuInit.uploadSession.parts?.[2]?.expectedContentLength).toBe(
				4 * MiB,
			);
			createdRedisKeys.push(`media:upload:${mpuInit.assetId}`);

			// Bucket-scoped API key cannot init on another bucket
			await expect(
				mediaUploadsService.initUpload(user.id, bucketA.id, {
					bucketId: bucketB.id,
					key: 'photos/hero.png',
					declaredSize: 1024,
					contentType: 'image/png',
				}),
			).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

			// Rejects exceeding maxVideoTranscodeBytes
			await expect(
				mediaUploadsService.initUpload(user.id, null, {
					bucketId: bucketA.id,
					key: 'videos/huge.mp4',
					declaredSize: 30 * MiB,
					contentType: 'video/mp4',
					transcodeVideo: true,
				}),
			).rejects.toMatchObject({ code: 'FILE_TOO_LARGE', status: 413 });

			// Rejects SSRF webhookUrl at init
			await expect(
				mediaUploadsService.initUpload(user.id, null, {
					bucketId: bucketA.id,
					key: 'videos/ssrf.mp4',
					declaredSize: 5 * MiB,
					contentType: 'video/mp4',
					transcodeVideo: true,
					webhookUrl: 'http://127.0.0.1:8080/hook',
				}),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
		});

		it('completes upload, enqueues video job + Redis wake-up, handles overwrite supersededAt + derived cleanup, and processes worker completion', async () => {
			const plan = await createTestPlan({
				maxStorageBytes: 10 * MiB,
				maxFileSizeBytes: 50 * MiB,
				allowVideoHls: true,
				maxVideoTranscodeBytes: 50 * MiB,
			});
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user, {
				usedBytesCached: 2 * MiB,
				autoTranscodeVideo: true,
			});

			// Seed a media API key so webhook signing secret can be decrypted
			const { webhookSecret } = await mediaKeysService.createKey(user.id, {
				name: 'Webhook Signer Key',
				bucketId: bucket.id,
				scopes: ['upload', 'sign_url', 'read_jobs'],
			});

			mockDnsLookup(['93.184.216.34']);
			vi.spyOn(rustfsS3, 'signPutObject').mockResolvedValue({
				url: 'https://s3.test.local/put',
				expiresInSec: 900,
			});

			const init1 = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'videos/promo.mp4',
				declaredSize: 2 * MiB,
				contentType: 'video/mp4',
				transcodeVideo: true,
				webhookUrl: 'https://hooks.example.com/zeno',
			});

			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 2 * MiB,
				etag: 'etag-v1',
				contentType: 'video/mp4',
			});
			const lpushSpy = vi.spyOn(redis, 'lpushAndTrim');

			const complete1 = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				init1.assetId,
				{},
			);
			expect(complete1.jobId).toBeTruthy();
			expect(complete1.asset.hlsStatus).toBe('pending');
			expect(lpushSpy).toHaveBeenCalledWith(
				MEDIA_JOBS_NOTIFY_KEY,
				complete1.jobId,
			);

			// Complete worker job 1 -> sets ready, updates derivedBytes, triggers webhook
			const sendWebhookSpy = vi
				.spyOn(mediaWebhooksService, 'sendJobWebhook')
				.mockResolvedValue({ delivered: true, attempts: 1, statusCode: 200 });

			await mediaUploadsService.completeWorkerJob(complete1.jobId ?? '', {
				status: 'completed',
				derivedBytes: 3 * MiB,
				hlsRenditions: ['360p', '720p'] as unknown as string[],
				width: 1280,
				height: 720,
				durationMs: 15_000,
				mimeDetected: `video/mp4;${'x'.repeat(150)}`,
			});

			const asset1 = await mediaUploadsService.getAsset(
				user.id,
				bucket.id,
				complete1.asset.id,
			);
			expect(asset1.hlsStatus).toBe('ready');
			expect(asset1.derivedBytes).toBe(3 * MiB);
			expect(asset1.mimeDetected).toHaveLength(128);
			expect(asset1.hlsRenditions).toEqual([
				{ height: 360, playlistKey: '360p/index.m3u8' },
				{ height: 720, playlistKey: '720p/index.m3u8' },
			]);
			expect(sendWebhookSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					assetId: asset1.id,
					jobId: complete1.jobId,
					event: 'media.video.ready',
					webhookUrl: 'https://hooks.example.com/zeno',
					signingSecret: webhookSecret,
				}),
			);

			// Overwrite same (bucketId, objectKey) with a new transcoded video
			const init2 = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'videos/promo.mp4',
				declaredSize: 2 * MiB,
				contentType: 'video/mp4',
				transcodeVideo: true,
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 2 * MiB,
				etag: 'etag-v2',
				contentType: 'video/mp4',
			});

			const deletePrefixSpy = vi
				.spyOn(rustfsS3, 'deleteObjectsByPrefix')
				.mockResolvedValue(5);

			const complete2 = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				init2.assetId,
				{},
			);
			expect(complete2.asset.id).not.toBe(asset1.id);

			// Prior asset is supersededAt != null, but NOT deleted yet while job 2 encodes!
			const [oldBeforeFinish] = await db
				.select()
				.from(mediaAssets)
				.where(eq(mediaAssets.id, asset1.id));
			expect(oldBeforeFinish?.supersededAt).not.toBeNull();
			expect(oldBeforeFinish?.deletedAt).toBeNull();
			expect(deletePrefixSpy).not.toHaveBeenCalled();

			// When worker job 2 finishes with derivedBytes pushing total > 10 MiB (2 + 9 = 11 > 10),
			// old asset is deleted + cleaned up, AND user.isOverQuota becomes true
			await mediaUploadsService.completeWorkerJob(complete2.jobId ?? '', {
				status: 'completed',
				derivedBytes: 9 * MiB,
				hlsRenditions: [{ height: 720, playlistKey: '720p/index.m3u8' }],
			});

			const [oldAfterFinish] = await db
				.select()
				.from(mediaAssets)
				.where(eq(mediaAssets.id, asset1.id));
			expect(oldAfterFinish?.deletedAt).not.toBeNull();
			expect(deletePrefixSpy).toHaveBeenCalledWith(
				env.MEDIA_DERIVED_BUCKET,
				oldBeforeFinish?.derivedPrefix,
			);

			const [updatedUser] = await db
				.select()
				.from(users)
				.where(eq(users.id, user.id));
			expect(updatedUser?.isOverQuota).toBe(true);

			// Non-transcoded overwrite immediately supersedes & deletes previous asset derived files
			await db
				.update(users)
				.set({ isOverQuota: false })
				.where(eq(users.id, user.id));
			deletePrefixSpy.mockClear();

			const init3 = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'videos/promo.mp4',
				declaredSize: 1 * MiB,
				contentType: 'image/jpeg',
				transcodeVideo: false,
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 1 * MiB,
				etag: 'etag-v3',
				contentType: 'image/jpeg',
			});

			const complete3 = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				init3.assetId,
				{},
			);
			expect(complete3.jobId).toBeNull();
			const [asset2AfterOverwrite] = await db
				.select()
				.from(mediaAssets)
				.where(eq(mediaAssets.id, complete2.asset.id));
			expect(asset2AfterOverwrite?.supersededAt).not.toBeNull();
			expect(asset2AfterOverwrite?.deletedAt).not.toBeNull();
			expect(deletePrefixSpy).toHaveBeenCalledWith(
				env.MEDIA_DERIVED_BUCKET,
				asset2AfterOverwrite?.derivedPrefix,
			);

			// Failed worker job sets job=failed, asset.hlsStatus=failed, dispatches failure webhook, and preserves prior non-deleted assets
			const init4 = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'videos/fail-case.mp4',
				declaredSize: 1 * MiB,
				contentType: 'video/mp4',
				transcodeVideo: true,
				webhookUrl: 'https://hooks.example.com/fail',
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 1 * MiB,
				etag: 'etag-fail',
				contentType: 'video/mp4',
			});
			const complete4 = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				init4.assetId,
				{},
			);
			sendWebhookSpy.mockClear();
			await mediaUploadsService.completeWorkerJob(complete4.jobId ?? '', {
				status: 'failed',
				error: 'VIDEO_LIMIT_EXCEEDED',
			});
			const failedAsset = await mediaUploadsService.getAsset(
				user.id,
				bucket.id,
				complete4.asset.id,
			);
			expect(failedAsset.hlsStatus).toBe('failed');
			const [failedJob] = await db
				.select()
				.from(mediaJobs)
				.where(eq(mediaJobs.id, complete4.jobId ?? ''));
			expect(failedJob?.status).toBe('failed');
			expect(failedJob?.lastError).toBe('VIDEO_LIMIT_EXCEEDED');
			expect(sendWebhookSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					assetId: complete4.asset.id,
					jobId: complete4.jobId,
					event: 'media.video.failed',
					hlsStatus: 'failed',
					error: 'VIDEO_LIMIT_EXCEEDED',
				}),
			);
		});

		it('does not cancel or soft-delete newer overwrite asset B when older processing job A completes afterward', async () => {
			const plan = await createTestPlan({
				maxStorageBytes: 100 * MiB,
				maxFileSizeBytes: 50 * MiB,
				allowVideoHls: true,
				maxVideoTranscodeBytes: 50 * MiB,
			});
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user, { autoTranscodeVideo: true });

			vi.spyOn(rustfsS3, 'signPutObject').mockResolvedValue({
				url: 'https://s3.test.local/put',
				expiresInSec: 900,
			});
			const deletePrefixSpy = vi
				.spyOn(rustfsS3, 'deleteObjectsByPrefix')
				.mockResolvedValue(3);

			// Upload older asset A and move jobA to processing
			const initA = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'videos/race.mp4',
				declaredSize: 2 * MiB,
				contentType: 'video/mp4',
				transcodeVideo: true,
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 2 * MiB,
				etag: 'etag-a',
				contentType: 'video/mp4',
			});
			const completeA = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				initA.assetId,
				{},
			);
			const jobAId = completeA.jobId ?? '';
			await db
				.update(mediaJobs)
				.set({ status: 'processing', startedAt: new Date() })
				.where(eq(mediaJobs.id, jobAId));

			// Upload newer overwrite B for the same (bucketId, objectKey) while jobA is processing
			const initB = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'videos/race.mp4',
				declaredSize: 3 * MiB,
				contentType: 'video/mp4',
				transcodeVideo: true,
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 3 * MiB,
				etag: 'etag-b',
				contentType: 'video/mp4',
			});
			const completeB = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				initB.assetId,
				{},
			);
			const jobBId = completeB.jobId ?? '';

			// Older jobA finishes AFTER B was created
			await mediaUploadsService.completeWorkerJob(jobAId, {
				status: 'completed',
				derivedBytes: 4 * MiB,
				hlsRenditions: ['360p'] as unknown as string[],
			});

			const [assetBAfterA] = await db
				.select()
				.from(mediaAssets)
				.where(eq(mediaAssets.id, completeB.asset.id));
			const [jobBAfterA] = await db
				.select()
				.from(mediaJobs)
				.where(eq(mediaJobs.id, jobBId));

			expect(assetBAfterA?.deletedAt).toBeNull();
			expect(assetBAfterA?.supersededAt).toBeNull();
			expect(jobBAfterA?.status).toBe('pending');
			expect(deletePrefixSpy).not.toHaveBeenCalledWith(
				env.MEDIA_DERIVED_BUCKET,
				completeB.asset.derivedPrefix,
			);

			// Now newer jobB completes -> older asset A is soft-deleted and cleaned up
			await mediaUploadsService.completeWorkerJob(jobBId, {
				status: 'completed',
				derivedBytes: 5 * MiB,
				hlsRenditions: ['720p'] as unknown as string[],
			});

			const [assetAAfterB] = await db
				.select()
				.from(mediaAssets)
				.where(eq(mediaAssets.id, completeA.asset.id));
			expect(assetAAfterB?.deletedAt).not.toBeNull();
			expect(deletePrefixSpy).toHaveBeenCalledWith(
				env.MEDIA_DERIVED_BUCKET,
				completeA.asset.derivedPrefix,
			);
		});
	});

	describe('MediaSigningService', () => {
		it('produces canonical HMAC-SHA256 base64url URLs for images and HLS videos', async () => {
			const plan = await createTestPlan();
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user);

			const [videoAsset] = await db
				.insert(mediaAssets)
				.values({
					userId: user.id,
					bucketId: bucket.id,
					objectKey: 'videos/demo.mp4',
					kind: 'video',
					sourceSizeBytes: 1024,
					derivedBucket: env.MEDIA_DERIVED_BUCKET,
					derivedPrefix: `${user.id}/${bucket.id}/demo/`,
					hlsStatus: 'ready',
				})
				.returning();
			if (!videoAsset) {
				throw new Error('Failed to seed video asset');
			}

			const signedImg = await mediaSigningService.signUrl(user.id, bucket.id, {
				type: 'image',
				bucketId: bucket.id,
				key: 'photos/cat.jpg',
				ops: { w: 400, h: 300, fit: 'cover', q: 80, f: 'webp' },
				expiresInSec: 600,
			});

			const imgUrl = new URL(signedImg.url);
			const imgParts = imgUrl.pathname.split('/').filter(Boolean);
			expect(imgParts[0]).toBe('s');
			const sig = imgParts[1] ?? '';
			const exp = Number(imgParts[2]);
			const opsB64 = imgParts[3] ?? '';
			expect(imgParts[4]).toBe(bucket.rustfsBucketName);
			expect(imgParts.slice(5).join('/')).toBe('photos/cat.jpg');
			expect(sig).not.toContain('=');

			const expectedImgSig = createHmac('sha256', env.MEDIA_CDN_HMAC_SECRET)
				.update(
					buildImageSignMessage(
						exp,
						opsB64,
						bucket.rustfsBucketName,
						'photos/cat.jpg',
					),
				)
				.digest('base64url');
			expect(sig).toBe(expectedImgSig);

			const signedHls = await mediaSigningService.signUrl(user.id, bucket.id, {
				type: 'video_hls',
				assetId: videoAsset.id,
				expiresInSec: 900,
			});
			const hlsUrl = new URL(signedHls.url);
			const hlsParts = hlsUrl.pathname.split('/').filter(Boolean);
			expect(hlsParts[0]).toBe('vs');
			const hlsSig = hlsParts[1] ?? '';
			const hlsExp = Number(hlsParts[2]);
			expect(hlsParts.slice(3).join('/')).toBe(
				`${videoAsset.id}/hls/master.m3u8`,
			);
			const expectedHlsSig = createHmac('sha256', env.MEDIA_CDN_HMAC_SECRET)
				.update(buildVideoHlsSignMessage(hlsExp, videoAsset.id))
				.digest('base64url');
			expect(hlsSig).toBe(expectedHlsSig);
		});
	});

	describe('MediaWebhooksService — SSRF, HMAC Signature & Retry Backoff', () => {
		it('rejects localhost, loopback, RFC1918, metadata, Docker internal hostnames, and http in production', async () => {
			await expect(
				mediaWebhooksService.validateWebhookUrl('http://localhost:3000/hook', false),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('http://127.0.0.1/hook', false),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('http://[::1]/hook', false),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('https://10.0.0.5/hook', true),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('https://172.16.5.4/hook', true),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('https://192.168.1.10/hook', true),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl(
					'http://169.254.169.254/latest/meta-data',
					false,
				),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('http://rustfs:9000/hook', false),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('http://localhost./hook', false),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl('http://svc.local./hook', false),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			await expect(
				mediaWebhooksService.validateWebhookUrl(
					'http://hooks.example.com/hook',
					true,
				),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			// DNS resolving to private IP is also rejected
			mockDnsLookup(['10.10.0.8'], true);
			await expect(
				mediaWebhooksService.validateWebhookUrl(
					'https://rebind.example.com/hook',
					true,
				),
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			// Valid public HTTPS URL succeeds
			mockDnsLookup(['93.184.216.34'], true);
			const validUrl = await mediaWebhooksService.validateWebhookUrl(
				'https://hooks.example.com/media',
				true,
			);
			expect(validUrl.hostname).toBe('hooks.example.com');
		});

		it('signs X-Zeno-Signature and retries 5xx/network failures up to 5 attempts with backoff', async () => {
			const secret = 'whsec_test_signing_secret_32_chars_min';
			const ts = 1700000000;
			const body = JSON.stringify({ event: 'media.video.ready' });
			const sig = mediaWebhooksService.signWebhookPayload(secret, ts, body);
			expect(sig).toBe(
				`sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`,
			);
			expect(
				mediaWebhooksService.verifyWebhookSignature(secret, ts, body, sig),
			).toBe(true);
			expect(
				mediaWebhooksService.verifyWebhookSignature(
					secret,
					ts,
					body,
					'sha256=deadbeef',
				),
			).toBe(false);

			mockDnsLookup(['93.184.216.34']);

			const fetchSpy = vi
				.spyOn(globalThis, 'fetch')
				.mockRejectedValueOnce(new Error('ECONNRESET'))
				.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
				.mockResolvedValueOnce(new Response('ok', { status: 200 }));

			const res = await mediaWebhooksService.sendJobWebhook(
				{
					userId: randomUUID(),
					bucketId: randomUUID(),
					assetId: randomUUID(),
					jobId: randomUUID(),
					objectKey: 'videos/demo.mp4',
					event: 'media.video.ready',
					hlsStatus: 'ready',
					webhookUrl: 'https://hooks.example.com/media',
					signingSecret: secret,
				},
				{ baseDelayMs: 1 },
			);

			expect(res).toEqual({ delivered: true, attempts: 3, statusCode: 200 });
			expect(fetchSpy).toHaveBeenCalledTimes(3);

			const lastCallInit = fetchSpy.mock.calls[2]?.[1] as RequestInit;
			const headers = lastCallInit.headers as Record<string, string>;
			expect(headers['X-Zeno-Timestamp']).toBeDefined();
			expect(headers['X-Zeno-Signature']).toMatch(/^sha256=[a-f0-9]{64}$/);
			expect(
				mediaWebhooksService.verifyWebhookSignature(
					secret,
					Number(headers['X-Zeno-Timestamp']),
					String(lastCallInit.body),
					headers['X-Zeno-Signature'] ?? '',
				),
			).toBe(true);

			// 4xx client error does not retry
			fetchSpy.mockClear();
			fetchSpy.mockResolvedValueOnce(new Response('gone', { status: 410 }));
			const clientErrRes = await mediaWebhooksService.sendJobWebhook(
				{
					userId: randomUUID(),
					bucketId: randomUUID(),
					assetId: randomUUID(),
					jobId: randomUUID(),
					objectKey: 'videos/demo.mp4',
					event: 'media.video.failed',
					hlsStatus: 'failed',
					error: 'VIDEO_LIMIT_EXCEEDED',
					webhookUrl: 'https://hooks.example.com/media',
					signingSecret: secret,
				},
				{ baseDelayMs: 1 },
			);
			expect(clientErrRes).toMatchObject({
				delivered: false,
				attempts: 1,
				statusCode: 410,
			});
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});
	});

	describe('HTTP Routes — Dashboard JWT & External API v1', () => {
		it('handles Dashboard /api/media/* and External /api/v1/media/* routes end-to-end', async () => {
			const plan = await createTestPlan();
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user);
			const jwtHeaders = makeJwtHeader(user);

			vi.spyOn(rustfsS3, 'signPutObject').mockResolvedValue({
				url: 'https://s3.test.local/put-http',
				expiresInSec: 900,
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 2048,
				etag: 'etag-http-1',
				contentType: 'image/webp',
			});

			// Create key via Dashboard JWT
			const createKeyRes = await app.inject({
				method: 'POST',
				url: '/api/media/keys',
				headers: jwtHeaders,
				payload: {
					name: 'HTTP Integration Key',
					bucketId: bucket.id,
					scopes: ['upload', 'sign_url', 'read_jobs'],
				},
			});
			expect(createKeyRes.statusCode).toBe(201);
			const createdKeyBody = createKeyRes.json();
			expect(createdKeyBody.apiKey).toMatch(/^zeno_mk_/);

			const apiHeaders = { authorization: `Bearer ${createdKeyBody.apiKey}` };

			// Init upload via v1 API key
			const initRes = await app.inject({
				method: 'POST',
				url: '/api/v1/media/uploads/init',
				headers: apiHeaders,
				payload: {
					bucketId: bucket.id,
					key: 'avatars/user.webp',
					declaredSize: 2048,
					contentType: 'image/webp',
				},
			});
			expect(initRes.statusCode).toBe(200);
			const initBody = initRes.json();
			expect(initBody.method).toBe('put');

			// Complete upload via v1 API key
			const completeRes = await app.inject({
				method: 'POST',
				url: `/api/v1/media/uploads/${initBody.assetId}/complete`,
				headers: apiHeaders,
				payload: {},
			});
			expect(completeRes.statusCode).toBe(200);
			const completeBody = completeRes.json();
			expect(completeBody.asset.id).toBe(initBody.assetId);
			expect(completeBody.asset.objectKey).toBe('avatars/user.webp');

			// Get asset via v1 API key using initBody.assetId directly
			const getAssetRes = await app.inject({
				method: 'GET',
				url: `/api/v1/media/assets/${initBody.assetId}`,
				headers: apiHeaders,
			});
			expect(getAssetRes.statusCode).toBe(200);
			expect(getAssetRes.json().id).toBe(initBody.assetId);

			// Sign URL via v1 API key & Dashboard JWT
			const signV1Res = await app.inject({
				method: 'POST',
				url: '/api/v1/media/urls/sign',
				headers: apiHeaders,
				payload: {
					type: 'image',
					bucketId: bucket.id,
					key: 'avatars/user.webp',
					ops: { w: 200, f: 'webp' },
				},
			});
			expect(signV1Res.statusCode).toBe(200);
			expect(signV1Res.json().url).toContain('/s/');

			const signDashRes = await app.inject({
				method: 'POST',
				url: '/api/media/urls/sign',
				headers: jwtHeaders,
				payload: {
					type: 'image',
					bucketId: bucket.id,
					key: 'avatars/user.webp',
				},
			});
			expect(signDashRes.statusCode).toBe(200);

			// List assets via Dashboard JWT
			const listAssetsRes = await app.inject({
				method: 'GET',
				url: `/api/media/assets?bucketId=${bucket.id}`,
				headers: jwtHeaders,
			});
			expect(listAssetsRes.statusCode).toBe(200);
			expect(listAssetsRes.json()).toHaveLength(1);

			// Rotate webhook secret & revoke via Dashboard JWT
			const rotateRes = await app.inject({
				method: 'POST',
				url: `/api/media/keys/${createdKeyBody.key.id}/rotate-webhook-secret`,
				headers: jwtHeaders,
			});
			expect(rotateRes.statusCode).toBe(200);
			expect(rotateRes.json().webhookSecret).not.toBe(
				createdKeyBody.webhookSecret,
			);

			const revokeRes = await app.inject({
				method: 'DELETE',
				url: `/api/media/keys/${createdKeyBody.key.id}`,
				headers: jwtHeaders,
			});
			expect(revokeRes.statusCode).toBe(200);
			expect(revokeRes.json()).toEqual({ ok: true });
		});

		it('keeps upload session retryable on transient enqueue failure and preserves init.assetId on retry', async () => {
			const plan = await createTestPlan();
			const user = await createTestUser(plan.id);
			const bucket = await createTestBucket(user);

			vi.spyOn(rustfsS3, 'signPutObject').mockResolvedValue({
				url: 'https://s3.test.local/put-retry',
				expiresInSec: 900,
			});
			vi.spyOn(rustfsS3, 'headObject').mockResolvedValue({
				sizeBytes: 2048,
				etag: 'etag-retry-1',
				contentType: 'image/png',
			});

			const init = await mediaUploadsService.initUpload(user.id, bucket.id, {
				bucketId: bucket.id,
				key: 'avatars/retry.png',
				declaredSize: 2048,
				contentType: 'image/png',
			});
			const sessionKey = `media:upload:${init.assetId}`;
			createdRedisKeys.push(sessionKey);

			const enqueueSpy = vi
				.spyOn(mediaLifecycleService, 'enqueueVideoAssetAndJob')
				.mockRejectedValueOnce(new Error('Simulated transient DB error'));

			await expect(
				mediaUploadsService.completeUpload(user.id, bucket.id, init.assetId, {}),
			).rejects.toThrow('Simulated transient DB error');

			// Session key must remain intact in Redis for retry
			expect(await redis.get(sessionKey)).not.toBeNull();

			enqueueSpy.mockRestore();
			const retried = await mediaUploadsService.completeUpload(
				user.id,
				bucket.id,
				init.assetId,
				{},
			);
			expect(retried.asset.id).toBe(init.assetId);
			expect(await redis.get(sessionKey)).toBeNull();
		});
	});
});
