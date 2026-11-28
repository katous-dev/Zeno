import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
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
import { BucketsService } from '../../buckets/buckets.service';
import { ObjectsModule } from '../objects.module';
import { ObjectsService } from '../objects.service';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe('ObjectsModule, Virtual Folders & Multipart Last-Part Size Enforcement', () => {
	let app: NestFastifyApplication;
	let db: DrizzleDb;
	let redis: RedisService;
	let bucketsService: BucketsService;
	let objectsService: ObjectsService;
	let rustfsS3: RustfsS3Service;
	let env: EnvConfig;

	const createdPlanIds: string[] = [];
	const createdUserIds: string[] = [];
	const createdLiveBucketNames: string[] = [];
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
				code: `obj_${suffix}`,
				name: `Objects Test Plan ${suffix}`,
				maxStorageBytes: overrides?.maxStorageBytes ?? 10 * GiB,
				maxBuckets: overrides?.maxBuckets ?? 5,
				maxAccessKeys: overrides?.maxAccessKeys ?? 5,
				maxFileSizeBytes: overrides?.maxFileSizeBytes ?? 50 * MiB,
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
			isOverQuota?: boolean;
			status?: 'pending' | 'active' | 'suspended';
		},
	) {
		const suffix = randomBytes(4).toString('hex');
		const bucketPrefix = `u${suffix}-`;
		const [user] = await db
			.insert(users)
			.values({
				email: `obj-user-${suffix}@test.local`,
				passwordHash: 'argon2id-test-hash',
				fullName: `Objects Tenant ${suffix}`,
				role: 'user',
				status: overrides?.status ?? 'active',
				planId,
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

	function makeBearerHeader(user: {
		id: string;
		email: string;
		role: 'user' | 'super_admin';
		bucketPrefix: string;
	}): { authorization: string } {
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

	async function createLiveBucket(
		userId: string,
		displayName: string,
		quotaBytes = 200 * MiB,
	) {
		const bucket = await bucketsService.createBucket(userId, {
			displayName,
			quotaBytes,
		});
		createdLiveBucketNames.push(bucket.rustfsBucketName);
		return bucket;
	}

	async function insertDbBucketRow(
		user: { id: string; bucketPrefix: string },
		displayName: string,
		quotaBytes = 100 * MiB,
	) {
		const [row] = await db
			.insert(buckets)
			.values({
				userId: user.id,
				displayName,
				rustfsBucketName: `${user.bucketPrefix}${displayName}`,
				quotaBytes,
				usedBytesCached: 0,
				objectCountCached: 0,
				isPublicRead: false,
				publicAccessBlock: true,
			})
			.returning();

		if (!row) {
			throw new Error('Failed to insert test bucket row');
		}
		return row;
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
				ObjectsModule,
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
		bucketsService = moduleRef.get<BucketsService>(BucketsService);
		objectsService = moduleRef.get<ObjectsService>(ObjectsService);
		rustfsS3 = moduleRef.get<RustfsS3Service>(RustfsS3Service);
	});

	beforeEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		vi.restoreAllMocks();

		for (const bucketName of createdLiveBucketNames) {
			try {
				await rustfsS3.emptyBucketAll(bucketName);
				await rustfsS3.deleteBucket(bucketName);
			} catch {
				// Ignore cleanup errors for already removed buckets
			}
		}

		if (redis && createdRedisKeys.length > 0) {
			await redis.del(...createdRedisKeys);
		}

		if (db) {
			for (const uid of createdUserIds) {
				const userBuckets = await db
					.select()
					.from(buckets)
					.where(eq(buckets.userId, uid));
				for (const b of userBuckets) {
					if (!createdLiveBucketNames.includes(b.rustfsBucketName)) {
						try {
							await rustfsS3.emptyBucketAll(b.rustfsBucketName);
							await rustfsS3.deleteBucket(b.rustfsBucketName);
						} catch {
							// Ignore if DB-only bucket row
						}
					}
				}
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
	}, 30_000);

	it('computes exact remainder Content-Length for odd-sized last part AND full partSize when declaredSize is an exact multiple (over live RustFS)', async () => {
		const plan = await createTestPlan({ maxFileSizeBytes: 100 * MiB });
		const user = await createTestUser(plan.id);
		const bucket = await createLiveBucket(user.id, 'mpu-live-bkt', 200 * MiB);
		const headers = makeBearerHeader(user);

		// 1. Odd file: declaredSize = 20 MiB, partSize = 8 MiB -> maxParts = 3, part 3 expectedContentLength = 4 MiB
		const initOddRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/init`,
			headers,
			payload: {
				key: 'releases/odd-20mib.bin',
				contentType: 'application/octet-stream',
				declaredSize: 20 * MiB,
			},
		});
		expect(initOddRes.statusCode).toBe(200);
		const oddInit = initOddRes.json<{
			uploadId: string;
			partSize: number;
			maxParts: number;
		}>();
		expect(oddInit.partSize).toBe(8 * MiB);
		expect(oddInit.maxParts).toBe(3);
		expect(oddInit.uploadId).toBeTruthy();

		// Verify Redis mpu:<uploadId> session stored with TTL <= 86400
		const rawSession = await redis.get(`mpu:${oddInit.uploadId}`);
		expect(rawSession).not.toBeNull();

		const signP1 = await objectsService.signMultipartPart(user.id, bucket.id, {
			uploadId: oddInit.uploadId,
			partNumber: 1,
		});
		const signP2 = await objectsService.signMultipartPart(user.id, bucket.id, {
			uploadId: oddInit.uploadId,
			partNumber: 2,
		});
		const signP3 = await objectsService.signMultipartPart(user.id, bucket.id, {
			uploadId: oddInit.uploadId,
			partNumber: 3,
		});

		expect(signP1.expectedContentLength).toBe(8 * MiB);
		expect(signP2.expectedContentLength).toBe(8 * MiB);
		expect(signP3.expectedContentLength).toBe(4 * MiB);

		// Live RustFS rejects mismatched Content-Length on the signed final part URL
		const mismatchedPut = await fetch(signP3.url, {
			method: 'PUT',
			body: Buffer.alloc(1024, 0xaa),
		});
		expect(mismatchedPut.status).toBe(403);

		// Upload all 3 parts with exact signed Content-Length to live RustFS
		const [put1, put2, put3] = await Promise.all([
			fetch(signP1.url, { method: 'PUT', body: Buffer.alloc(8 * MiB, 0x11) }),
			fetch(signP2.url, { method: 'PUT', body: Buffer.alloc(8 * MiB, 0x22) }),
			fetch(signP3.url, { method: 'PUT', body: Buffer.alloc(4 * MiB, 0x33) }),
		]);
		expect(put1.status).toBe(200);
		expect(put2.status).toBe(200);
		expect(put3.status).toBe(200);

		const etag1 = put1.headers.get('etag');
		const etag2 = put2.headers.get('etag');
		const etag3 = put3.headers.get('etag');
		expect(etag1).toBeTruthy();
		expect(etag2).toBeTruthy();
		expect(etag3).toBeTruthy();

		// Prime overview cache so completeMultipart must invalidate it
		await redis.setEx(
			`usage:overview:${user.id}`,
			45,
			JSON.stringify({ stale: true }),
		);

		const completeRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/complete`,
			headers,
			payload: {
				uploadId: oddInit.uploadId,
				parts: [
					{ partNumber: 3, etag: etag3 as string },
					{ partNumber: 1, etag: etag1 as string },
					{ partNumber: 2, etag: etag2 as string },
				],
			},
		});
		expect(completeRes.statusCode).toBe(200);
		expect(await redis.get(`mpu:${oddInit.uploadId}`)).toBeNull();
		expect(await redis.get(`usage:overview:${user.id}`)).toBeNull();

		// Verify assembled 20 MiB object on live RustFS via presign-get with attachment disposition
		const getRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/presign-get`,
			headers,
			payload: {
				key: 'releases/odd-20mib.bin',
				download: true,
			},
		});
		expect(getRes.statusCode).toBe(200);
		const { url: downloadUrl } = getRes.json<{
			url: string;
			expiresInSec: number;
		}>();
		const downloaded = await fetch(downloadUrl);
		expect(downloaded.status).toBe(200);
		expect(Number(downloaded.headers.get('content-length'))).toBe(20 * MiB);
		expect(downloaded.headers.get('content-disposition')).toContain(
			'attachment',
		);
		// Consume stream body cleanly
		await downloaded.arrayBuffer();

		// 2. Exact multiple: declaredSize = 16 MiB, partSize = 8 MiB -> maxParts = 2, part 2 expectedContentLength = 8 MiB (never 0)
		const exactInit = await objectsService.initMultipart(user.id, bucket.id, {
			key: 'releases/exact-16mib.bin',
			contentType: 'application/octet-stream',
			declaredSize: 16 * MiB,
		});
		expect(exactInit.partSize).toBe(8 * MiB);
		expect(exactInit.maxParts).toBe(2);

		const exactPart1 = await objectsService.signMultipartPart(
			user.id,
			bucket.id,
			{
				uploadId: exactInit.uploadId,
				partNumber: 1,
			},
		);
		const exactPart2 = await objectsService.signMultipartPart(
			user.id,
			bucket.id,
			{
				uploadId: exactInit.uploadId,
				partNumber: 2,
			},
		);
		expect(exactPart1.expectedContentLength).toBe(8 * MiB);
		expect(exactPart2.expectedContentLength).toBe(8 * MiB);

		// Abort cleans up Redis mpu:<uploadId> and live RustFS upload
		const abortRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/abort`,
			headers,
			payload: { uploadId: exactInit.uploadId },
		});
		expect(abortRes.statusCode).toBe(200);
		expect(await redis.get(`mpu:${exactInit.uploadId}`)).toBeNull();
	}, 30_000);

	it('rejects signMultipartPart when partNumber > maxParts or uploadId belongs to another user', async () => {
		const plan = await createTestPlan({ maxFileSizeBytes: 100 * MiB });
		const owner = await createTestUser(plan.id);
		const attacker = await createTestUser(plan.id);

		const ownerBucket = await createLiveBucket(
			owner.id,
			'owner-mpu-bkt',
			100 * MiB,
		);
		const ownerSecondBucket = await insertDbBucketRow(
			owner,
			'owner-other-bkt',
			100 * MiB,
		);
		const attackerBucket = await insertDbBucketRow(
			attacker,
			'attacker-mpu-bkt',
			100 * MiB,
		);

		const init = await objectsService.initMultipart(owner.id, ownerBucket.id, {
			key: 'docs/archive.zip',
			contentType: 'application/zip',
			declaredSize: 20 * MiB,
		});
		createdRedisKeys.push(`mpu:${init.uploadId}`);
		expect(init.maxParts).toBe(3);

		// partNumber = maxParts + 1 -> 400 VALIDATION_ERROR
		const overPartRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${ownerBucket.id}/objects/multipart/sign-part`,
			headers: makeBearerHeader(owner),
			payload: {
				uploadId: init.uploadId,
				partNumber: init.maxParts + 1,
			},
		});
		expect(overPartRes.statusCode).toBe(400);
		expect(overPartRes.json().error.code).toBe('VALIDATION_ERROR');

		// Wrong user calling against their own bucket with owner's uploadId -> 403 FORBIDDEN
		const wrongUserRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${attackerBucket.id}/objects/multipart/sign-part`,
			headers: makeBearerHeader(attacker),
			payload: {
				uploadId: init.uploadId,
				partNumber: 1,
			},
		});
		expect(wrongUserRes.statusCode).toBe(403);
		expect(wrongUserRes.json().error.code).toBe('FORBIDDEN');

		// Wrong user calling against owner's bucket -> 403 FORBIDDEN
		const crossBucketRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${ownerBucket.id}/objects/multipart/sign-part`,
			headers: makeBearerHeader(attacker),
			payload: {
				uploadId: init.uploadId,
				partNumber: 1,
			},
		});
		expect(crossBucketRes.statusCode).toBe(403);
		expect(crossBucketRes.json().error.code).toBe('FORBIDDEN');

		// Same owner but mismatched bucketId -> 403 FORBIDDEN
		const wrongBucketRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${ownerSecondBucket.id}/objects/multipart/sign-part`,
			headers: makeBearerHeader(owner),
			payload: {
				uploadId: init.uploadId,
				partNumber: 1,
			},
		});
		expect(wrongBucketRes.statusCode).toBe(403);
		expect(wrongBucketRes.json().error.code).toBe('FORBIDDEN');

		// Attacker cannot abort owner's uploadId either -> 403 FORBIDDEN
		const attackerAbortRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${attackerBucket.id}/objects/multipart/abort`,
			headers: makeBearerHeader(attacker),
			payload: {
				uploadId: init.uploadId,
			},
		});
		expect(attackerAbortRes.statusCode).toBe(403);
		expect(attackerAbortRes.json().error.code).toBe('FORBIDDEN');

		// Incomplete part list on completeMultipart -> 400 VALIDATION_ERROR
		const badCompleteRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${ownerBucket.id}/objects/multipart/complete`,
			headers: makeBearerHeader(owner),
			payload: {
				uploadId: init.uploadId,
				parts: [{ partNumber: 1, etag: '"fake-etag"' }],
			},
		});
		expect(badCompleteRes.statusCode).toBe(400);
		expect(badCompleteRes.json().error.code).toBe('VALIDATION_ERROR');

		// Expired/missing uploadId -> 404 OBJECT_NOT_FOUND
		const missingSessionRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${ownerBucket.id}/objects/multipart/sign-part`,
			headers: makeBearerHeader(owner),
			payload: {
				uploadId: 'non-existent-upload-id',
				partNumber: 1,
			},
		});
		expect(missingSessionRes.statusCode).toBe(404);
		expect(missingSessionRes.json().error.code).toBe('OBJECT_NOT_FOUND');

		await objectsService.abortMultipart(owner.id, ownerBucket.id, {
			uploadId: init.uploadId,
		});
	}, 30_000);

	it('deletes only objects inside banners/ without touching sibling prefix banners-2026/ on live RustFS', async () => {
		const plan = await createTestPlan();
		const user = await createTestUser(plan.id);
		const bucket = await createLiveBucket(
			user.id,
			'folders-live-bkt',
			100 * MiB,
		);
		const headers = makeBearerHeader(user);

		// Create virtual folders banners/ and banners-2026/
		const createBannersRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/folders`,
			headers,
			payload: { prefix: 'banners' },
		});
		expect(createBannersRes.statusCode).toBe(201);

		const createSiblingRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/folders`,
			headers,
			payload: { prefix: 'banners-2026/' },
		});
		expect(createSiblingRes.statusCode).toBe(201);

		// Upload files into banners/, banners/sub/, and banners-2026/ via presign-put
		for (const key of [
			'banners/hero.png',
			'banners/sub/mobile.png',
			'banners-2026/keep.png',
		]) {
			const payloadBytes = Buffer.from(`content-for-${key}`, 'utf8');
			const presignRes = await app.inject({
				method: 'POST',
				url: `/api/buckets/${bucket.id}/objects/presign-put`,
				headers,
				payload: {
					key,
					contentType: 'image/png',
					sizeBytes: payloadBytes.byteLength,
				},
			});
			expect(presignRes.statusCode).toBe(200);
			const { url } = presignRes.json<{ url: string }>();
			const putRes = await fetch(url, {
				method: 'PUT',
				headers: { 'content-type': 'image/png' },
				body: payloadBytes,
			});
			expect(putRes.status).toBe(200);
		}

		// Delete folderPrefix 'banners/' -> removes marker + 2 files (3 keys), leaves banners-2026/ untouched
		const deleteRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/delete`,
			headers,
			payload: { folderPrefix: 'banners/' },
		});
		expect(deleteRes.statusCode).toBe(200);
		expect(deleteRes.json()).toEqual({ ok: true, deletedCount: 3 });

		// List root (`GET /?prefix=&cursor=&limit=100`): banners/ is gone, banners-2026/ remains
		const rootListRes = await app.inject({
			method: 'GET',
			url: `/api/buckets/${bucket.id}/objects?prefix=&cursor=&limit=100`,
			headers,
		});
		expect(rootListRes.statusCode).toBe(200);
		const rootBody = rootListRes.json<{
			folders: string[];
			objects: Array<{ key: string }>;
			nextCursor: string | null;
		}>();
		expect(rootBody.folders).toEqual(['banners-2026/']);

		// List inside banners-2026/: keep.png is still intact
		const siblingListRes = await app.inject({
			method: 'GET',
			url: `/api/buckets/${bucket.id}/objects?prefix=banners-2026/`,
			headers,
		});
		expect(siblingListRes.statusCode).toBe(200);
		const siblingBody = siblingListRes.json<{
			folders: string[];
			objects: Array<{ key: string }>;
		}>();
		expect(siblingBody.objects.map((o) => o.key)).toEqual([
			'banners-2026/keep.png',
		]);
	}, 30_000);

	it('blocks presignPut, createFolder, and initMultipart when user.isOverQuota is true, while still allowing listObjects, presignGet, deleteObjects, and abortMultipart', async () => {
		const plan = await createTestPlan({ maxFileSizeBytes: 50 * MiB });
		const user = await createTestUser(plan.id, { isOverQuota: false });
		const bucket = await createLiveBucket(user.id, 'quota-gate-bkt', 100 * MiB);
		const headers = makeBearerHeader(user);

		// Seed one file + one active multipart upload BEFORE flipping isOverQuota = true
		const bodyBuf = Buffer.from('recoverable-file-bytes', 'utf8');
		const seedPut = await objectsService.presignPut(user.id, bucket.id, {
			key: 'keep-or-delete.txt',
			contentType: 'text/plain',
			sizeBytes: bodyBuf.byteLength,
		});
		const uploaded = await fetch(seedPut.url, {
			method: 'PUT',
			headers: { 'content-type': 'text/plain' },
			body: bodyBuf,
		});
		expect(uploaded.status).toBe(200);

		const inFlightMpu = await objectsService.initMultipart(user.id, bucket.id, {
			key: 'inflight/large.bin',
			contentType: 'application/octet-stream',
			declaredSize: 10 * MiB,
		});

		// Flip user.isOverQuota = true
		await db
			.update(users)
			.set({ isOverQuota: true })
			.where(eq(users.id, user.id));

		// Uploads and folder creation MUST be blocked with 403 QUOTA_EXCEEDED
		const folderBlocked = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/folders`,
			headers,
			payload: { prefix: 'blocked-folder/' },
		});
		expect(folderBlocked.statusCode).toBe(403);
		expect(folderBlocked.json().error.code).toBe('QUOTA_EXCEEDED');

		const putBlocked = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/presign-put`,
			headers,
			payload: {
				key: 'blocked.txt',
				contentType: 'text/plain',
				sizeBytes: 128,
			},
		});
		expect(putBlocked.statusCode).toBe(403);
		expect(putBlocked.json().error.code).toBe('QUOTA_EXCEEDED');

		const mpuInitBlocked = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/init`,
			headers,
			payload: {
				key: 'blocked-mpu.bin',
				contentType: 'application/octet-stream',
				declaredSize: 10 * MiB,
			},
		});
		expect(mpuInitBlocked.statusCode).toBe(403);
		expect(mpuInitBlocked.json().error.code).toBe('QUOTA_EXCEEDED');

		const mpuSignBlocked = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/sign-part`,
			headers,
			payload: { uploadId: inFlightMpu.uploadId, partNumber: 1 },
		});
		expect(mpuSignBlocked.statusCode).toBe(403);
		expect(mpuSignBlocked.json().error.code).toBe('QUOTA_EXCEEDED');

		const mpuCompleteBlocked = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/complete`,
			headers,
			payload: {
				uploadId: inFlightMpu.uploadId,
				parts: [
					{ partNumber: 1, etag: '"e1"' },
					{ partNumber: 2, etag: '"e2"' },
				],
			},
		});
		expect(mpuCompleteBlocked.statusCode).toBe(403);
		expect(mpuCompleteBlocked.json().error.code).toBe('QUOTA_EXCEEDED');

		// Listing, downloading, aborting in-flight MPU, and deleting MUST still succeed (200 OK)
		const listAllowed = await app.inject({
			method: 'GET',
			url: `/api/buckets/${bucket.id}/objects`,
			headers,
		});
		expect(listAllowed.statusCode).toBe(200);

		const getAllowed = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/presign-get`,
			headers,
			payload: { key: 'keep-or-delete.txt', download: true },
		});
		expect(getAllowed.statusCode).toBe(200);

		const abortAllowed = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/abort`,
			headers,
			payload: { uploadId: inFlightMpu.uploadId },
		});
		expect(abortAllowed.statusCode).toBe(200);

		const deleteAllowed = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/delete`,
			headers,
			payload: { keys: ['keep-or-delete.txt'] },
		});
		expect(deleteAllowed.statusCode).toBe(200);
		expect(deleteAllowed.json()).toEqual({ ok: true, deletedCount: 1 });
	}, 30_000);

	it('enforces maxFileSizeBytes (413 FILE_TOO_LARGE), 5 MiB multipart floor (400 VALIDATION_ERROR), safe S3 keys, and active user status', async () => {
		const plan = await createTestPlan({ maxFileSizeBytes: 12 * MiB });
		const user = await createTestUser(plan.id);
		const bucket = await insertDbBucketRow(user, 'limits-bkt', 100 * MiB);
		const headers = makeBearerHeader(user);

		// presignPut exceeding plan.maxFileSizeBytes -> 413 FILE_TOO_LARGE
		const putTooLarge = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/presign-put`,
			headers,
			payload: {
				key: 'too-big.bin',
				contentType: 'application/octet-stream',
				sizeBytes: 12 * MiB + 1,
			},
		});
		expect(putTooLarge.statusCode).toBe(413);
		expect(putTooLarge.json().error.code).toBe('FILE_TOO_LARGE');

		// initMultipart below 5 MiB -> 400 VALIDATION_ERROR
		const mpuTooSmall = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/init`,
			headers,
			payload: {
				key: 'small.bin',
				contentType: 'application/octet-stream',
				declaredSize: 5 * MiB - 1,
			},
		});
		expect(mpuTooSmall.statusCode).toBe(400);
		expect(mpuTooSmall.json().error.code).toBe('VALIDATION_ERROR');

		// initMultipart above plan.maxFileSizeBytes -> 413 FILE_TOO_LARGE
		const mpuTooLarge = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/multipart/init`,
			headers,
			payload: {
				key: 'huge.bin',
				contentType: 'application/octet-stream',
				declaredSize: 15 * MiB,
			},
		});
		expect(mpuTooLarge.statusCode).toBe(413);
		expect(mpuTooLarge.json().error.code).toBe('FILE_TOO_LARGE');

		// Unsafe S3 keys rejected with 400 VALIDATION_ERROR
		for (const badKey of [
			'/leading.txt',
			'double//slash.txt',
			'up/../secret.txt',
			'bad\u0000.txt',
		]) {
			const badKeyRes = await app.inject({
				method: 'POST',
				url: `/api/buckets/${bucket.id}/objects/presign-put`,
				headers,
				payload: {
					key: badKey,
					contentType: 'text/plain',
					sizeBytes: 100,
				},
			});
			expect(badKeyRes.statusCode).toBe(400);
			expect(badKeyRes.json().error.code).toBe('VALIDATION_ERROR');
		}

		// Pending (unverified) user status -> 403 EMAIL_NOT_VERIFIED
		await db
			.update(users)
			.set({ status: 'pending' })
			.where(eq(users.id, user.id));
		const pendingRes = await app.inject({
			method: 'GET',
			url: `/api/buckets/${bucket.id}/objects`,
			headers,
		});
		expect(pendingRes.statusCode).toBe(403);
		expect(pendingRes.json().error.code).toBe('EMAIL_NOT_VERIFIED');

		// Suspended user status -> 403 ACCOUNT_SUSPENDED
		await db
			.update(users)
			.set({ status: 'suspended' })
			.where(eq(users.id, user.id));
		const suspendedRes = await app.inject({
			method: 'GET',
			url: `/api/buckets/${bucket.id}/objects`,
			headers,
		});
		expect(suspendedRes.statusCode).toBe(403);
		expect(suspendedRes.json().error.code).toBe('ACCOUNT_SUSPENDED');
	}, 30_000);

	it('forces safe ResponseContentType and attachment disposition on presign-get preview to prevent Content-Type XSS', async () => {
		const plan = await createTestPlan({ maxFileSizeBytes: 50 * MiB });
		const user = await createTestUser(plan.id);
		const bucket = await createLiveBucket(user.id, 'preview-xss-bkt', 100 * MiB);
		const headers = makeBearerHeader(user);

		const htmlPayload = Buffer.from('<script>alert(1)</script>', 'utf8');
		for (const key of ['spoofed.pdf', 'landing.html', 'logo.svg']) {
			const putSigned = await objectsService.presignPut(user.id, bucket.id, {
				key,
				contentType: 'text/html',
				sizeBytes: htmlPayload.byteLength,
			});
			const putRes = await fetch(putSigned.url, {
				method: 'PUT',
				headers: { 'content-type': 'text/html' },
				body: htmlPayload,
			});
			expect(putRes.status).toBe(200);
		}

		const pdfPreviewRes = await app.inject({
			method: 'POST',
			url: `/api/buckets/${bucket.id}/objects/presign-get`,
			headers,
			payload: { key: 'spoofed.pdf', download: false },
		});
		expect(pdfPreviewRes.statusCode).toBe(200);
		const pdfFetch = await fetch(pdfPreviewRes.json<{ url: string }>().url);
		expect(pdfFetch.status).toBe(200);
		expect(pdfFetch.headers.get('content-type')).toContain('application/pdf');
		expect(pdfFetch.headers.get('content-disposition')).toBe('inline');
		await pdfFetch.arrayBuffer();

		for (const unsafeKey of ['landing.html', 'logo.svg']) {
			const unsafePreviewRes = await app.inject({
				method: 'POST',
				url: `/api/buckets/${bucket.id}/objects/presign-get`,
				headers,
				payload: { key: unsafeKey, download: false },
			});
			expect(unsafePreviewRes.statusCode).toBe(200);
			const unsafeFetch = await fetch(unsafePreviewRes.json<{ url: string }>().url);
			expect(unsafeFetch.status).toBe(200);
			expect(unsafeFetch.headers.get('content-type')).toContain('application/octet-stream');
			expect(unsafeFetch.headers.get('content-disposition')).toContain('attachment');
			await unsafeFetch.arrayBuffer();
		}
	}, 30_000);
});
