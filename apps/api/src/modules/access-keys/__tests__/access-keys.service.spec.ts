import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
	DeleteObjectCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from '@aws-sdk/client-s3';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type {
	AccessKeyDto,
	CreateAccessKeyResponseDto,
	PaginatedResponse,
} from '@rustfs-cloud/shared';
import { AwsClient } from 'aws4fetch';
import { and, eq } from 'drizzle-orm';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { AppError } from '../../../common/errors/app.error';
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
import { buildTenantIamPolicy } from '../../../infrastructure/rustfs/policy-builder';
import { RustfsAdminService } from '../../../infrastructure/rustfs/rustfs-admin.client';
import { RustfsS3Service } from '../../../infrastructure/rustfs/rustfs-s3.client';
import { RustfsModule } from '../../../infrastructure/rustfs/rustfs.module';
import {
	StorageDomainError,
	mapStorageError,
} from '../../../infrastructure/rustfs/storage.errors';
import { buildFastifyAdapter, configureFastifyApp } from '../../../main';
import { AuditLogsModule } from '../../audit-logs/audit-logs.module';
import { BucketsModule } from '../../buckets/buckets.module';
import { BucketsService } from '../../buckets/buckets.service';
import { AccessKeysCron } from '../access-keys.cron';
import { AccessKeysModule } from '../access-keys.module';
import { AccessKeysService } from '../access-keys.service';

const GiB = 1024 * 1024 * 1024;

describe('AccessKeysModule, Secret-Safe Idempotency Lock, Compensating Rollback & Expiry Cron', () => {
	let app: NestFastifyApplication;
	let db: DrizzleDb;
	let redis: RedisService;
	let bucketsService: BucketsService;
	let accessKeysService: AccessKeysService;
	let accessKeysCron: AccessKeysCron;
	let rustfsS3: RustfsS3Service;
	let rustfsAdmin: RustfsAdminService;
	let env: EnvConfig;
	let logChunks: string[];

	const createdPlanIds: string[] = [];
	const createdUserIds: string[] = [];
	const createdIamUsers: string[] = [];
	const createdLiveBuckets: string[] = [];
	const createdServiceAccounts: string[] = [];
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
				code: `ak_${suffix}`,
				name: `Access Key Plan ${suffix}`,
				maxStorageBytes: overrides?.maxStorageBytes ?? 20 * GiB,
				maxBuckets: overrides?.maxBuckets ?? 5,
				maxAccessKeys: overrides?.maxAccessKeys ?? 5,
				maxFileSizeBytes: overrides?.maxFileSizeBytes ?? 1 * GiB,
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
			role?: 'user' | 'super_admin';
			status?: 'pending' | 'active' | 'suspended';
			provisionLiveIam?: boolean;
			iamProvisionedAt?: Date | null;
		},
	) {
		const suffix = randomBytes(4).toString('hex');
		const bucketPrefix = `u${suffix}-`;
		const rustfsIamUser = `u_${suffix}`;

		if (overrides?.provisionLiveIam) {
			const iamSecret = randomBytes(24).toString('hex');
			await rustfsAdmin.upsertIamUser(rustfsIamUser, iamSecret);
			await rustfsAdmin.attachUserPolicy(
				rustfsIamUser,
				`tenant-${rustfsIamUser}`,
				buildTenantIamPolicy(bucketPrefix),
			);
			await rustfsAdmin.setIamUserStatus(rustfsIamUser, true);
			createdIamUsers.push(rustfsIamUser);
		}

		const iamProvisionedAt =
			overrides && 'iamProvisionedAt' in overrides
				? (overrides.iamProvisionedAt ?? null)
				: new Date();

		const [user] = await db
			.insert(users)
			.values({
				email: `ak-user-${suffix}@test.local`,
				passwordHash: 'argon2id-test-hash',
				fullName: `AccessKey Tenant ${suffix}`,
				role: overrides?.role ?? 'user',
				status: overrides?.status ?? 'active',
				planId,
				rustfsIamUser,
				bucketPrefix,
				iamProvisionedAt,
			})
			.returning();

		if (!user) {
			throw new Error('Failed to create test user');
		}
		createdUserIds.push(user.id);
		return user;
	}

	function makeBearerToken(user: {
		id: string;
		email: string;
		role: 'user' | 'super_admin';
		bucketPrefix: string;
	}): string {
		return signAccessToken(
			{
				userId: user.id,
				email: user.email,
				role: user.role,
				bucketPrefix: user.bucketPrefix,
			},
			env.JWT_ACCESS_SECRET,
		);
	}

	beforeAll(async () => {
		env = loadEnv();
		logChunks = [];
		const logStream = new PassThrough();
		logStream.on('data', (chunk: Buffer | string) => {
			logChunks.push(chunk.toString());
		});

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule,
				DatabaseModule,
				RedisModule,
				RustfsModule,
				AuditLogsModule,
				BucketsModule,
				AccessKeysModule,
			],
		}).compile();

		app = moduleRef.createNestApplication<NestFastifyApplication>(
			buildFastifyAdapter(logStream),
		);
		await configureFastifyApp(app, env);
		await app.init();
		await app.getHttpAdapter().getInstance().ready();

		db = moduleRef.get<DrizzleDb>(DRIZZLE_DB);
		redis = moduleRef.get<RedisService>(RedisService);
		bucketsService = moduleRef.get<BucketsService>(BucketsService);
		accessKeysService = moduleRef.get<AccessKeysService>(AccessKeysService);
		accessKeysCron = moduleRef.get<AccessKeysCron>(AccessKeysCron);
		rustfsS3 = moduleRef.get<RustfsS3Service>(RustfsS3Service);
		rustfsAdmin = moduleRef.get<RustfsAdminService>(RustfsAdminService);
	});

	beforeEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		vi.restoreAllMocks();

		const cleanupAws = new AwsClient({
			accessKeyId: env.RUSTFS_ACCESS_KEY,
			secretAccessKey: env.RUSTFS_SECRET_KEY,
			service: 's3',
			region: env.RUSTFS_REGION,
		});
		const baseUrl = env.RUSTFS_INTERNAL_ENDPOINT.replace(/\/+$/, '');

		for (const ak of createdServiceAccounts) {
			await rustfsAdmin.deleteServiceAccount(ak).catch(() => undefined);
		}
		for (const bName of createdLiveBuckets) {
			await rustfsS3.emptyBucketAll(bName).catch(() => undefined);
			await rustfsS3.deleteBucket(bName).catch(() => undefined);
		}
		for (const iamUser of createdIamUsers) {
			await cleanupAws
				.fetch(
					`${baseUrl}/rustfs/admin/v3/remove-user?accessKey=${encodeURIComponent(iamUser)}`,
					{ method: 'DELETE' },
				)
				.catch(() => undefined);
			await cleanupAws
				.fetch(
					`${baseUrl}/rustfs/admin/v3/remove-canned-policy?name=${encodeURIComponent(`tenant-${iamUser}`)}`,
					{ method: 'DELETE' },
				)
				.catch(() => undefined);
		}

		if (redis && createdRedisKeys.length > 0) {
			await redis.del(...createdRedisKeys);
		}
		if (db) {
			for (const uid of createdUserIds) {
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

	it('blocks duplicate Idempotency-Key both in-flight and after completion using "done" marker without storing secretAccessKey in Redis, audit_logs, or Pino logs', async () => {
		const plan = await createTestPlan({ maxAccessKeys: 5 });
		const user = await createTestUser(plan.id);
		const token = makeBearerToken(user);

		let releaseCreateSa!: () => void;
		const createSaEntered = new Promise<void>((resolve) => {
			vi.spyOn(rustfsAdmin, 'createServiceAccount').mockImplementationOnce(
				async () => {
					resolve();
					await new Promise<void>((r) => {
						releaseCreateSa = r;
					});
				},
			);
		});

		const idemKey = `idem-ak-${randomBytes(4).toString('hex')}`;
		const lockKey = `lock:key:${user.id}:${idemKey}`;
		createdRedisKeys.push(lockKey);

		// 1. Launch first POST /api/access-keys and inspect in-flight 'processing' lock (TTL <= 30s)
		const firstReqPromise = app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: {
				authorization: `Bearer ${token}`,
				'idempotency-key': idemKey,
			},
			payload: {
				name: 'Production Uploader',
				scope: 'read_write',
			},
		});

		await createSaEntered;

		const inFlightVal = await redis.get(lockKey);
		const inFlightTtl = Number(
			await redis.eval('return redis.call("TTL", KEYS[1])', 1, lockKey),
		);
		expect(inFlightVal).toBe('processing');
		expect(inFlightTtl).toBeGreaterThan(15);
		expect(inFlightTtl).toBeLessThanOrEqual(30);

		// 2. Concurrent duplicate request with same Idempotency-Key throws 409 CONFLICT and preserves lock
		const inFlightDupRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: {
				authorization: `Bearer ${token}`,
				'idempotency-key': idemKey,
			},
			payload: {
				name: 'Production Uploader',
				scope: 'read_write',
			},
		});
		expect(inFlightDupRes.statusCode).toBe(409);
		expect(inFlightDupRes.json().error.code).toBe('CONFLICT');
		expect(await redis.get(lockKey)).toBe('processing');

		// 3. Complete first request -> returns secretAccessKey once, sets Redis marker to 'done' (EX 60)
		releaseCreateSa();
		const firstRes = await firstReqPromise;
		expect(firstRes.statusCode).toBe(201);

		const createdBody = firstRes.json() as CreateAccessKeyResponseDto;
		expect(createdBody.key.accessKeyId).toMatch(/^RFSK_[0-9A-F]{16,32}$/);
		expect(createdBody.secretAccessKey).toHaveLength(40);
		expect(createdBody.key.status).toBe('active');
		expect(createdBody.key.scope).toBe('read_write');

		const doneVal = await redis.get(lockKey);
		const doneTtl = Number(
			await redis.eval('return redis.call("TTL", KEYS[1])', 1, lockKey),
		);
		expect(doneVal).toBe('done');
		expect(doneVal).not.toContain(createdBody.secretAccessKey);
		expect(doneTtl).toBeGreaterThan(45);
		expect(doneTtl).toBeLessThanOrEqual(60);

		// 4. Subsequent duplicate request with same Idempotency-Key also throws 409 CONFLICT and keeps 'done'
		const postDoneDupRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: {
				authorization: `Bearer ${token}`,
				'idempotency-key': idemKey,
			},
			payload: {
				name: 'Production Uploader',
				scope: 'read_write',
			},
		});
		expect(postDoneDupRes.statusCode).toBe(409);
		expect(postDoneDupRes.json().error.code).toBe('CONFLICT');
		expect(await redis.get(lockKey)).toBe('done');

		// 5. Failed request deletes lock so client retry with same Idempotency-Key succeeds
		const retryIdemKey = `idem-retry-${randomBytes(4).toString('hex')}`;
		const retryLockKey = `lock:key:${user.id}:${retryIdemKey}`;
		createdRedisKeys.push(retryLockKey);

		const createSaSpy = vi
			.spyOn(rustfsAdmin, 'createServiceAccount')
			.mockRejectedValueOnce(
				new StorageDomainError('STORAGE_UNAVAILABLE', 'RustFS temporary outage'),
			)
			.mockResolvedValueOnce(undefined);

		const failedRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: {
				authorization: `Bearer ${token}`,
				'idempotency-key': retryIdemKey,
			},
			payload: {
				name: 'Retryable Key',
				scope: 'read_only',
			},
		});
		expect(failedRes.statusCode).toBe(502);
		expect(await redis.get(retryLockKey)).toBeNull();

		const retriedRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: {
				authorization: `Bearer ${token}`,
				'idempotency-key': retryIdemKey,
			},
			payload: {
				name: 'Retryable Key',
				scope: 'read_only',
			},
		});
		expect(retriedRes.statusCode).toBe(201);
		expect(createSaSpy).toHaveBeenCalledTimes(2);
		expect(await redis.get(retryLockKey)).toBe('done');

		// 6. Overlong Idempotency-Key (> 128 chars) rejected with 400 VALIDATION_ERROR
		const overlongRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: {
				authorization: `Bearer ${token}`,
				'idempotency-key': 'k'.repeat(129),
			},
			payload: {
				name: 'Overlong Idem',
				scope: 'read_only',
			},
		});
		expect(overlongRes.statusCode).toBe(400);
		expect(overlongRes.json().error.code).toBe('VALIDATION_ERROR');

		// 7. Zero secret leakage in GET /api/access-keys, PostgreSQL audit_logs, and Fastify Pino logs
		const listRes = await app.inject({
			method: 'GET',
			url: '/api/access-keys',
			headers: { authorization: `Bearer ${token}` },
		});
		expect(listRes.statusCode).toBe(200);
		const listBody = listRes.json() as PaginatedResponse<AccessKeyDto>;
		expect(listBody.data).toHaveLength(2);
		expect(JSON.stringify(listBody)).not.toContain(createdBody.secretAccessKey);

		const audits = await db
			.select()
			.from(auditLogs)
			.where(
				and(
					eq(auditLogs.targetUserId, user.id),
					eq(auditLogs.action, 'key.create'),
				),
			);
		expect(audits).toHaveLength(2);
		const serializedAudits = JSON.stringify(audits, (_k, v) =>
			typeof v === 'bigint' ? v.toString() : v,
		);
		expect(serializedAudits).not.toContain(createdBody.secretAccessKey);
		expect(logChunks.join('')).not.toContain(createdBody.secretAccessKey);
	});

	it('serializes concurrent createAccessKey calls via FOR UPDATE against plan.maxAccessKeys, ignores un-swept past-expired keys, and validates user status, expiresAt, and bucket ownership', async () => {
		const plan = await createTestPlan({ maxAccessKeys: 2 });
		const user = await createTestUser(plan.id);
		const otherUser = await createTestUser(plan.id);
		const pendingUser = await createTestUser(plan.id, { status: 'pending' });
		const suspendedUser = await createTestUser(plan.id, {
			status: 'suspended',
		});

		vi.spyOn(rustfsS3, 'createBucketWithDefaults').mockResolvedValue(undefined);
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);
		vi.spyOn(rustfsAdmin, 'createServiceAccount').mockImplementation(
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
			},
		);

		const otherBucket = await bucketsService.createBucket(otherUser.id, {
			displayName: 'foreign-bkt',
			quotaBytes: 2 * GiB,
		});

		// Reject non-active users
		await expect(
			accessKeysService.createAccessKey(pendingUser.id, {
				name: 'Pending Key',
				scope: 'read_only',
			}),
		).rejects.toMatchObject({ code: 'EMAIL_NOT_VERIFIED', status: 403 });

		await expect(
			accessKeysService.createAccessKey(suspendedUser.id, {
				name: 'Suspended Key',
				scope: 'read_only',
			}),
		).rejects.toMatchObject({ code: 'ACCOUNT_SUSPENDED', status: 403 });

		// Reject past expiresAt
		await expect(
			accessKeysService.createAccessKey(user.id, {
				name: 'Past Expiry Key',
				scope: 'read_only',
				expiresAt: new Date(Date.now() - 60_000).toISOString(),
			}),
		).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

		// Reject cross-tenant bucketId and unknown bucketId via BucketsService.verifyOwnership
		const verifySpy = vi.spyOn(bucketsService, 'verifyOwnership');
		await expect(
			accessKeysService.createAccessKey(user.id, {
				name: 'Cross Tenant Key',
				scope: 'read_only',
				bucketId: otherBucket.id,
			}),
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		expect(verifySpy).toHaveBeenCalledWith(user.id, otherBucket.id);

		await expect(
			accessKeysService.createAccessKey(user.id, {
				name: 'Missing Bucket Key',
				scope: 'read_only',
				bucketId: '00000000-0000-4000-8000-000000000000',
			}),
		).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

		// Seed 1 active non-expired key + 1 active-but-already-expired key (not yet swept by cron)
		await db.insert(accessKeys).values([
			{
				userId: user.id,
				name: 'Existing Active Key',
				accessKeyId: `RFSK_EXIST_${randomBytes(6).toString('hex').toUpperCase()}`,
				scope: 'read_only',
				status: 'active',
				expiresAt: new Date(Date.now() + 3_600_000),
			},
			{
				userId: user.id,
				name: 'Unswept Expired Key',
				accessKeyId: `RFSK_OLD_${randomBytes(6).toString('hex').toUpperCase()}`,
				scope: 'read_only',
				status: 'active',
				expiresAt: new Date(Date.now() - 3_600_000),
			},
		]);

		// Now 1 active non-expired key exists under maxAccessKeys = 2.
		// Firing two concurrent createAccessKey calls must allow exactly 1 and reject 1 with ACCESS_KEY_LIMIT_REACHED.
		const concurrent = await Promise.allSettled([
			accessKeysService.createAccessKey(user.id, {
				name: 'Race Key A',
				scope: 'read_write',
			}),
			accessKeysService.createAccessKey(user.id, {
				name: 'Race Key B',
				scope: 'read_write',
			}),
		]);

		const fulfilled = concurrent.filter((r) => r.status === 'fulfilled');
		const rejected = concurrent.filter(
			(r): r is PromiseRejectedResult => r.status === 'rejected',
		);
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect(rejected[0]?.reason).toBeInstanceOf(AppError);
		expect((rejected[0]?.reason as AppError).code).toBe(
			'ACCESS_KEY_LIMIT_REACHED',
		);
		expect((rejected[0]?.reason as AppError).status).toBe(403);
	});

	it('executes compensating rustfsAdmin.deleteServiceAccount rollback when PostgreSQL INSERT fails after Service Account creation', async () => {
		const plan = await createTestPlan({ maxAccessKeys: 5 });
		const user = await createTestUser(plan.id);

		const seededKeyId = `RFSK_${'A'.repeat(32)}`;
		await db.insert(accessKeys).values({
			userId: user.id,
			name: 'Collision Seed',
			accessKeyId: seededKeyId,
			scope: 'read_only',
			status: 'active',
		});

		let mintedAccessKeyId: string | undefined;
		vi.spyOn(rustfsAdmin, 'createServiceAccount').mockImplementationOnce(
			async (params) => {
				mintedAccessKeyId = params.accessKey;
			},
		);
		const deleteSaSpy = vi
			.spyOn(rustfsAdmin, 'deleteServiceAccount')
			.mockResolvedValueOnce(undefined);

		// Force accessKeyId collision on DB INSERT so INSERT fails after createServiceAccount succeeds
		vi.spyOn(
			accessKeysService as unknown as { generateAccessKeyId: () => string },
			'generateAccessKeyId',
		).mockReturnValueOnce(seededKeyId);

		await expect(
			accessKeysService.createAccessKey(user.id, {
				name: 'Rollback Candidate',
				scope: 'read_write',
			}),
		).rejects.toThrow();

		expect(mintedAccessKeyId).toBe(seededKeyId);
		expect(deleteSaSpy).toHaveBeenCalledTimes(1);
		expect(deleteSaSpy).toHaveBeenCalledWith(seededKeyId);
	});

	it('mints live Service Accounts on RustFS 1.0.4 enforcing bucket & read/write session policy scopes and immediately invalidates S3 access upon DELETE /api/access-keys/:keyId', async () => {
		const plan = await createTestPlan({ maxAccessKeys: 5 });
		const user = await createTestUser(plan.id, { provisionLiveIam: true });
		const otherUser = await createTestUser(plan.id);
		const userToken = makeBearerToken(user);
		const otherToken = makeBearerToken(otherUser);

		const bucketOne = await bucketsService.createBucket(user.id, {
			displayName: 'live-alpha',
			quotaBytes: 1 * GiB,
		});
		createdLiveBuckets.push(bucketOne.rustfsBucketName);

		const bucketTwo = await bucketsService.createBucket(user.id, {
			displayName: 'live-beta',
			quotaBytes: 1 * GiB,
		});
		createdLiveBuckets.push(bucketTwo.rustfsBucketName);

		// Mint 3 live keys over HTTP:
		// 1) read_write scoped to bucketOne
		const rwRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: { authorization: `Bearer ${userToken}` },
			payload: {
				name: 'Alpha RW Key',
				scope: 'read_write',
				bucketId: bucketOne.id,
				expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			},
		});
		expect(rwRes.statusCode, rwRes.body).toBe(201);
		const rwCreated = rwRes.json() as CreateAccessKeyResponseDto;
		createdServiceAccounts.push(rwCreated.key.accessKeyId);

		// 2) read_only scoped to bucketOne (with spaces, dot, leading digit, and Unicode label)
		const roRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: { authorization: `Bearer ${userToken}` },
			payload: {
				name: '1. Next.js RO Khóa',
				scope: 'read_only',
				bucketId: bucketOne.id,
			},
		});
		expect(roRes.statusCode, roRes.body).toBe(201);
		const roCreated = roRes.json() as CreateAccessKeyResponseDto;
		expect(roCreated.key.name).toBe('1. Next.js RO Khóa');
		createdServiceAccounts.push(roCreated.key.accessKeyId);

		// 3) write_only across all tenant buckets (bucketId: null)
		const woRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: { authorization: `Bearer ${userToken}` },
			payload: {
				name: 'Tenant WO Key',
				scope: 'write_only',
				bucketId: null,
			},
		});
		expect(woRes.statusCode).toBe(201);
		const woCreated = woRes.json() as CreateAccessKeyResponseDto;
		createdServiceAccounts.push(woCreated.key.accessKeyId);

		const makeS3 = (creds: CreateAccessKeyResponseDto) =>
			new S3Client({
				endpoint: env.RUSTFS_INTERNAL_ENDPOINT,
				region: env.RUSTFS_REGION,
				forcePathStyle: true,
				credentials: {
					accessKeyId: creds.key.accessKeyId,
					secretAccessKey: creds.secretAccessKey,
				},
			});

		const rwS3 = makeS3(rwCreated);
		const roS3 = makeS3(roCreated);
		const woS3 = makeS3(woCreated);

		try {
			// rwS3 can PutObject + GetObject + ListObjectsV2 in bucketOne, but is denied on bucketTwo
			await rwS3.send(
				new PutObjectCommand({
					Bucket: bucketOne.rustfsBucketName,
					Key: 'docs/hello.txt',
					Body: Buffer.from('hello-rustfs'),
					ContentType: 'text/plain',
				}),
			);
			const gotObj = await rwS3.send(
				new GetObjectCommand({
					Bucket: bucketOne.rustfsBucketName,
					Key: 'docs/hello.txt',
				}),
			);
			expect(await gotObj.Body?.transformToString()).toBe('hello-rustfs');

			let rwCrossBucketErr: StorageDomainError | undefined;
			try {
				await rwS3.send(
					new ListObjectsV2Command({ Bucket: bucketTwo.rustfsBucketName }),
				);
			} catch (rawErr) {
				rwCrossBucketErr = mapStorageError(rawErr);
			}
			expect(rwCrossBucketErr?.code).toBe('FORBIDDEN');

			// roS3 can GetObject + ListObjectsV2 in bucketOne, but cannot PutObject or DeleteObject
			const roListed = await roS3.send(
				new ListObjectsV2Command({ Bucket: bucketOne.rustfsBucketName }),
			);
			expect(roListed.Contents?.map((c) => c.Key)).toContain('docs/hello.txt');

			let roPutErr: StorageDomainError | undefined;
			try {
				await roS3.send(
					new PutObjectCommand({
						Bucket: bucketOne.rustfsBucketName,
						Key: 'docs/forbidden.txt',
						Body: Buffer.from('nope'),
					}),
				);
			} catch (rawErr) {
				roPutErr = mapStorageError(rawErr);
			}
			expect(roPutErr?.code).toBe('FORBIDDEN');

			let roDelErr: StorageDomainError | undefined;
			try {
				await roS3.send(
					new DeleteObjectCommand({
						Bucket: bucketOne.rustfsBucketName,
						Key: 'docs/hello.txt',
					}),
				);
			} catch (rawErr) {
				roDelErr = mapStorageError(rawErr);
			}
			expect(roDelErr?.code).toBe('FORBIDDEN');

			// woS3 (prefix-wide) can PutObject to bucketTwo, but cannot ListObjectsV2 or GetObject
			await woS3.send(
				new PutObjectCommand({
					Bucket: bucketTwo.rustfsBucketName,
					Key: 'ingest/log.txt',
					Body: Buffer.from('write-only-ok'),
				}),
			);

			let woGetErr: StorageDomainError | undefined;
			try {
				await woS3.send(
					new GetObjectCommand({
						Bucket: bucketTwo.rustfsBucketName,
						Key: 'ingest/log.txt',
					}),
				);
			} catch (rawErr) {
				woGetErr = mapStorageError(rawErr);
			}
			expect(woGetErr?.code).toBe('FORBIDDEN');

			// Cross-tenant DELETE /api/access-keys/:keyId must return 403 FORBIDDEN without revoking
			const crossDelRes = await app.inject({
				method: 'DELETE',
				url: `/api/access-keys/${rwCreated.key.id}`,
				headers: { authorization: `Bearer ${otherToken}` },
			});
			expect(crossDelRes.statusCode).toBe(403);
			expect(crossDelRes.json().error.code).toBe('FORBIDDEN');

			// If RustFS deleteServiceAccount fails first, DB status stays 'active'
			vi.spyOn(rustfsAdmin, 'deleteServiceAccount').mockRejectedValueOnce(
				new StorageDomainError('STORAGE_UNAVAILABLE', 'Admin endpoint timeout'),
			);
			const transientDelRes = await app.inject({
				method: 'DELETE',
				url: `/api/access-keys/${rwCreated.key.id}`,
				headers: { authorization: `Bearer ${userToken}` },
			});
			expect(transientDelRes.statusCode).toBe(502);
			const stillActiveRow = await db.query.accessKeys.findFirst({
				where: eq(accessKeys.id, rwCreated.key.id),
			});
			expect(stillActiveRow?.status).toBe('active');
			vi.restoreAllMocks();

			// Legitimate DELETE /api/access-keys/:keyId deletes SA on RustFS FIRST, marks 'revoked', and logs 'key.revoke'
			const revokeRes = await app.inject({
				method: 'DELETE',
				url: `/api/access-keys/${rwCreated.key.id}`,
				headers: { authorization: `Bearer ${userToken}` },
			});
			expect(revokeRes.statusCode).toBe(200);
			expect(revokeRes.json()).toEqual({ ok: true });

			const revokedRow = await db.query.accessKeys.findFirst({
				where: eq(accessKeys.id, rwCreated.key.id),
			});
			expect(revokedRow?.status).toBe('revoked');
			expect(revokedRow?.revokedAt).toBeInstanceOf(Date);

			const revokeAudits = await db
				.select()
				.from(auditLogs)
				.where(
					and(
						eq(auditLogs.targetUserId, user.id),
						eq(auditLogs.action, 'key.revoke'),
					),
				);
			expect(revokeAudits).toHaveLength(1);
			expect(revokeAudits[0]?.resourceId).toBe(rwCreated.key.id);

			// Revoked key immediately fails against live RustFS 1.0.4
			let afterRevokeErr: unknown;
			try {
				await rwS3.send(
					new GetObjectCommand({
						Bucket: bucketOne.rustfsBucketName,
						Key: 'docs/hello.txt',
					}),
				);
			} catch (err) {
				afterRevokeErr = err;
			}
			expect(afterRevokeErr).toBeDefined();
		} finally {
			rwS3.destroy();
			roS3.destroy();
			woS3.destroy();
		}
	}, 30_000);

	it('sweeps expired active keys in AccessKeysCron with per-key error isolation and re-entrancy protection', async () => {
		const plan = await createTestPlan({ maxAccessKeys: 10 });
		const user = await createTestUser(plan.id);
		const suffix = randomBytes(4).toString('hex').toUpperCase();

		const [kExp1, kExp2, kFuture, kNoExpiry] = await db
			.insert(accessKeys)
			.values([
				{
					userId: user.id,
					name: 'Expired One',
					accessKeyId: `RFSK_EXP1_${suffix}`,
					scope: 'read_only',
					status: 'active',
					expiresAt: new Date(Date.now() - 120_000),
				},
				{
					userId: user.id,
					name: 'Expired Two',
					accessKeyId: `RFSK_EXP2_${suffix}`,
					scope: 'read_write',
					status: 'active',
					expiresAt: new Date(Date.now() - 60_000),
				},
				{
					userId: user.id,
					name: 'Future Active',
					accessKeyId: `RFSK_FUT_${suffix}`,
					scope: 'read_write',
					status: 'active',
					expiresAt: new Date(Date.now() + 3_600_000),
				},
				{
					userId: user.id,
					name: 'Never Expires',
					accessKeyId: `RFSK_PERM_${suffix}`,
					scope: 'read_only',
					status: 'active',
					expiresAt: null,
				},
			])
			.returning();

		if (!kExp1 || !kExp2 || !kFuture || !kNoExpiry) {
			throw new Error('Failed to seed cron test keys');
		}

		// Sweep 1: kExp1 fails transiently on RustFS; kExp2 still succeeds due to per-key isolation
		const deleteSaSpy = vi
			.spyOn(rustfsAdmin, 'deleteServiceAccount')
			.mockImplementation(async (akId) => {
				if (akId === kExp1.accessKeyId) {
					throw new StorageDomainError(
						'STORAGE_UNAVAILABLE',
						'Simulated failure for kExp1',
					);
				}
			});

		await accessKeysCron.handleExpiredKeys();

		const exp1AfterFirst = await db.query.accessKeys.findFirst({
			where: eq(accessKeys.id, kExp1.id),
		});
		const exp2AfterFirst = await db.query.accessKeys.findFirst({
			where: eq(accessKeys.id, kExp2.id),
		});
		const futureAfterFirst = await db.query.accessKeys.findFirst({
			where: eq(accessKeys.id, kFuture.id),
		});
		const permAfterFirst = await db.query.accessKeys.findFirst({
			where: eq(accessKeys.id, kNoExpiry.id),
		});

		expect(exp1AfterFirst?.status).toBe('active');
		expect(exp2AfterFirst?.status).toBe('expired');
		expect(futureAfterFirst?.status).toBe('active');
		expect(permAfterFirst?.status).toBe('active');
		expect(deleteSaSpy).not.toHaveBeenCalledWith(kFuture.accessKeyId);
		expect(deleteSaSpy).not.toHaveBeenCalledWith(kNoExpiry.accessKeyId);

		// Sweep 2 + re-entrancy check: overlapping invocation returns immediately without double-processing
		let unblockSweep!: () => void;
		let callCount = 0;
		deleteSaSpy.mockImplementation(async () => {
			callCount += 1;
			await new Promise<void>((r) => {
				unblockSweep = r;
			});
		});

		const firstRun = accessKeysCron.handleExpiredKeys();
		// Give firstRun a microtask tick to enter running = true and reach deleteServiceAccount
		await new Promise((r) => setTimeout(r, 25));
		const overlappingRun = await accessKeysCron.handleExpiredKeys();
		expect(overlappingRun).toBeUndefined();

		unblockSweep();
		await firstRun;

		expect(callCount).toBe(1);
		const exp1AfterSecond = await db.query.accessKeys.findFirst({
			where: eq(accessKeys.id, kExp1.id),
		});
		expect(exp1AfterSecond?.status).toBe('expired');
	});

	it('lazy-provisions parent IAM user and tenant policy on RustFS when creating an access key for an active user with iamProvisionedAt === null, and skips upsertIamUser once provisioned', async () => {
		const plan = await createTestPlan({ maxAccessKeys: 5 });
		const seededAdmin = await createTestUser(plan.id, {
			role: 'super_admin',
			status: 'active',
			provisionLiveIam: false,
			iamProvisionedAt: null,
		});
		createdIamUsers.push(seededAdmin.rustfsIamUser);
		const adminToken = makeBearerToken(seededAdmin);

		const adminBucket = await bucketsService.createBucket(seededAdmin.id, {
			displayName: 'admin-lazy-iam',
			quotaBytes: 1 * GiB,
		});
		createdLiveBuckets.push(adminBucket.rustfsBucketName);

		const upsertSpy = vi.spyOn(rustfsAdmin, 'upsertIamUser');
		const attachSpy = vi.spyOn(rustfsAdmin, 'attachUserPolicy');

		const firstRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: { authorization: `Bearer ${adminToken}` },
			payload: {
				name: 'Seeded Admin Key 1',
				scope: 'read_write',
				bucketId: adminBucket.id,
			},
		});
		expect(firstRes.statusCode, firstRes.body).toBe(201);
		const firstCreated = firstRes.json() as CreateAccessKeyResponseDto;
		createdServiceAccounts.push(firstCreated.key.accessKeyId);

		expect(upsertSpy).toHaveBeenCalledTimes(1);
		expect(upsertSpy).toHaveBeenCalledWith(
			seededAdmin.rustfsIamUser,
			expect.any(String),
		);
		expect(attachSpy).toHaveBeenCalledTimes(1);
		expect(attachSpy).toHaveBeenCalledWith(
			seededAdmin.rustfsIamUser,
			`tenant-${seededAdmin.rustfsIamUser}`,
			buildTenantIamPolicy(seededAdmin.bucketPrefix),
		);

		const updatedAdmin = await db.query.users.findFirst({
			where: eq(users.id, seededAdmin.id),
		});
		expect(updatedAdmin?.iamProvisionedAt).toBeInstanceOf(Date);

		const adminS3 = new S3Client({
			endpoint: env.RUSTFS_INTERNAL_ENDPOINT,
			region: env.RUSTFS_REGION,
			forcePathStyle: true,
			credentials: {
				accessKeyId: firstCreated.key.accessKeyId,
				secretAccessKey: firstCreated.secretAccessKey,
			},
		});
		try {
			await adminS3.send(
				new PutObjectCommand({
					Bucket: adminBucket.rustfsBucketName,
					Key: 'seed/check.txt',
					Body: Buffer.from('lazy-iam-ok'),
					ContentType: 'text/plain',
				}),
			);
		} finally {
			adminS3.destroy();
		}

		// Second key creation for now-provisioned user skips upsertIamUser / attachUserPolicy
		const secondRes = await app.inject({
			method: 'POST',
			url: '/api/access-keys',
			headers: { authorization: `Bearer ${adminToken}` },
			payload: {
				name: 'Seeded Admin Key 2',
				scope: 'read_only',
				bucketId: adminBucket.id,
			},
		});
		expect(secondRes.statusCode, secondRes.body).toBe(201);
		const secondCreated = secondRes.json() as CreateAccessKeyResponseDto;
		createdServiceAccounts.push(secondCreated.key.accessKeyId);

		expect(upsertSpy).toHaveBeenCalledTimes(1);
		expect(attachSpy).toHaveBeenCalledTimes(1);
	}, 30_000);
});
