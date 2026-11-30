import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type {
	AdminSystemStatsDto,
	CreateAccessKeyResponseDto,
	PaginatedResponse,
	PlanDto,
	TenantSummaryDto,
} from '@rustfs-cloud/shared';
import { AwsClient } from 'aws4fetch';
import { and, eq, inArray, isNull } from 'drizzle-orm';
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
	authSessions,
	authTokens,
	buckets,
	mediaAssets,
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
import { AccessKeysModule } from '../../access-keys/access-keys.module';
import { AccessKeysService } from '../../access-keys/access-keys.service';
import { AuditLogsModule } from '../../audit-logs/audit-logs.module';
import { BucketsModule } from '../../buckets/buckets.module';
import { BucketsService } from '../../buckets/buckets.service';
import { AdminModule } from '../admin.module';
import { AdminService } from '../admin.service';
import { HousekeepingCron } from '../housekeeping.cron';

const GiB = 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

describe('AdminModule, 3-Layer Suspend, Quota Downgrade & Housekeeping Cron', () => {
	let app: NestFastifyApplication;
	let db: DrizzleDb;
	let redis: RedisService;
	let adminService: AdminService;
	let housekeepingCron: HousekeepingCron;
	let bucketsService: BucketsService;
	let accessKeysService: AccessKeysService;
	let rustfsS3: RustfsS3Service;
	let rustfsAdmin: RustfsAdminService;
	let env: EnvConfig;

	const createdPlanIds: string[] = [];
	const createdUserIds: string[] = [];
	const createdIamUsers: string[] = [];
	const createdLiveBuckets: string[] = [];
	const createdServiceAccounts: string[] = [];
	const createdRedisKeys: string[] = [];

	async function createTestPlan(overrides?: {
		code?: string;
		name?: string;
		maxStorageBytes?: number;
		maxBuckets?: number;
		maxAccessKeys?: number;
		maxFileSizeBytes?: number;
		allowVideoHls?: boolean;
		maxVideoTranscodeBytes?: number | null;
		maxVideoDurationSec?: number | null;
		isActive?: boolean;
	}) {
		const suffix = randomBytes(4).toString('hex');
		const [plan] = await db
			.insert(plans)
			.values({
				code: overrides?.code ?? `adm_${suffix}`,
				name: overrides?.name ?? `Admin Test Plan ${suffix}`,
				maxStorageBytes: overrides?.maxStorageBytes ?? 50 * GiB,
				maxBuckets: overrides?.maxBuckets ?? 5,
				maxAccessKeys: overrides?.maxAccessKeys ?? 5,
				maxFileSizeBytes: overrides?.maxFileSizeBytes ?? 1 * GiB,
				allowVideoHls: overrides?.allowVideoHls ?? false,
				maxVideoTranscodeBytes: overrides?.maxVideoTranscodeBytes ?? null,
				maxVideoDurationSec: overrides?.maxVideoDurationSec ?? null,
				isActive: overrides?.isActive ?? true,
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
			customStorageBytes?: number | null;
			isOverQuota?: boolean;
			iamProvisioned?: boolean;
			provisionLiveIam?: boolean;
			emailPrefix?: string;
			fullName?: string;
		},
	) {
		const suffix = randomBytes(4).toString('hex');
		const bucketPrefix = `u${suffix}-`;
		const rustfsIamUser = `u_${suffix}`;
		const iamProvisioned =
			overrides?.iamProvisioned ?? overrides?.status !== 'pending';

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

		const [user] = await db
			.insert(users)
			.values({
				email: `${overrides?.emailPrefix ?? 'adm-user'}-${suffix}@test.local`,
				passwordHash: 'argon2id-test-hash',
				fullName: overrides?.fullName ?? `Admin Tenant ${suffix}`,
				role: overrides?.role ?? 'user',
				status: overrides?.status ?? 'active',
				planId,
				customStorageBytes: overrides?.customStorageBytes ?? null,
				isOverQuota: overrides?.isOverQuota ?? false,
				rustfsIamUser,
				bucketPrefix,
				iamProvisionedAt: iamProvisioned ? new Date() : null,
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

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule,
				DatabaseModule,
				RedisModule,
				RustfsModule,
				AuditLogsModule,
				BucketsModule,
				AccessKeysModule,
				AdminModule,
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
		adminService = moduleRef.get<AdminService>(AdminService);
		housekeepingCron = moduleRef.get<HousekeepingCron>(HousekeepingCron);
		bucketsService = moduleRef.get<BucketsService>(BucketsService);
		accessKeysService = moduleRef.get<AccessKeysService>(AccessKeysService);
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
		if (db && createdUserIds.length > 0) {
			for (const uid of createdUserIds) {
				await redis.del(
					`usage:overview:${uid}`,
					`usage:sync_rl:${uid}`,
					`jwt:bl:${uid}`,
				);
			}
			await db
				.delete(auditLogs)
				.where(inArray(auditLogs.targetUserId, createdUserIds));
			await db
				.delete(auditLogs)
				.where(inArray(auditLogs.actorUserId, createdUserIds));
			await db
				.delete(accessKeys)
				.where(inArray(accessKeys.userId, createdUserIds));
			await db.delete(buckets).where(inArray(buckets.userId, createdUserIds));
			await db
				.delete(authSessions)
				.where(inArray(authSessions.userId, createdUserIds));
			await db
				.delete(authTokens)
				.where(inArray(authTokens.userId, createdUserIds));
			await db.delete(users).where(inArray(users.id, createdUserIds));
		}
		if (db && createdPlanIds.length > 0) {
			await db.delete(plans).where(inArray(plans.id, createdPlanIds));
		}
		if (app) {
			await app.close();
		}
	}, 30_000);

	it('guards /api/admin/* to super_admin only and prevents self-lockout on suspendTenant', async () => {
		const plan = await createTestPlan();
		const regularUser = await createTestUser(plan.id, { role: 'user' });
		const superAdmin = await createTestUser(plan.id, { role: 'super_admin' });

		const userToken = makeBearerToken(regularUser);
		const adminToken = makeBearerToken(superAdmin);

		const unauthRes = await app.inject({
			method: 'GET',
			url: '/api/admin/system',
		});
		expect(unauthRes.statusCode).toBe(401);

		for (const route of [
			{ method: 'GET' as const, url: '/api/admin/system' },
			{ method: 'GET' as const, url: '/api/admin/plans' },
			{ method: 'GET' as const, url: '/api/admin/tenants' },
			{
				method: 'PATCH' as const,
				url: `/api/admin/tenants/${regularUser.id}/quota`,
				payload: { customStorageBytes: 10 * GiB },
			},
			{
				method: 'POST' as const,
				url: `/api/admin/tenants/${regularUser.id}/suspend`,
			},
			{
				method: 'POST' as const,
				url: `/api/admin/tenants/${regularUser.id}/unsuspend`,
			},
		]) {
			const res = await app.inject({
				method: route.method,
				url: route.url,
				headers: { authorization: `Bearer ${userToken}` },
				payload: route.payload,
			});
			expect(res.statusCode).toBe(403);
			expect(res.json().error.code).toBe('FORBIDDEN');
		}

		// Self-lockout guard: super_admin cannot suspend themselves
		const selfSuspendRes = await app.inject({
			method: 'POST',
			url: `/api/admin/tenants/${superAdmin.id}/suspend`,
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(selfSuspendRes.statusCode).toBe(400);
		expect(selfSuspendRes.json().error.code).toBe('VALIDATION_ERROR');
	});

	it('enforces all 3 layers on suspendTenant against live RustFS 1.0.4 and keeps previously public buckets private on unsuspendTenant', async () => {
		const plan = await createTestPlan({ maxStorageBytes: 20 * GiB });
		const superAdmin = await createTestUser(plan.id, { role: 'super_admin' });
		const tenant = await createTestUser(plan.id, { provisionLiveIam: true });
		const unprovisionedTenant = await createTestUser(plan.id, {
			status: 'pending',
			iamProvisioned: false,
		});

		const adminToken = makeBearerToken(superAdmin);
		const tenantToken = makeBearerToken(tenant);

		// Seed active auth_sessions for tenant
		await db.insert(authSessions).values([
			{
				userId: tenant.id,
				refreshTokenHash: randomBytes(32).toString('hex'),
				expiresAt: new Date(Date.now() + 7 * DAY_MS),
			},
			{
				userId: tenant.id,
				refreshTokenHash: randomBytes(32).toString('hex'),
				expiresAt: new Date(Date.now() + 7 * DAY_MS),
			},
		]);

		// Create 1 public bucket + 1 private bucket on live RustFS
		const pubBucket = await bucketsService.createBucket(tenant.id, {
			displayName: 'pub-media',
			quotaBytes: 2 * GiB,
		});
		createdLiveBuckets.push(pubBucket.rustfsBucketName);
		await bucketsService.updateBucketPublicAccess(tenant.id, pubBucket.id, {
			isPublicRead: true,
		});

		const privBucket = await bucketsService.createBucket(tenant.id, {
			displayName: 'priv-docs',
			quotaBytes: 2 * GiB,
		});
		createdLiveBuckets.push(privBucket.rustfsBucketName);

		// Mint live S3 Service Account for tenant and upload a public object
		const mintedKey: CreateAccessKeyResponseDto =
			await accessKeysService.createAccessKey(tenant.id, {
				name: 'Live SDK Key',
				scope: 'read_write',
				bucketId: null,
			});
		createdServiceAccounts.push(mintedKey.key.accessKeyId);

		const tenantS3 = new S3Client({
			endpoint: env.RUSTFS_INTERNAL_ENDPOINT,
			region: env.RUSTFS_REGION,
			forcePathStyle: true,
			maxAttempts: 1,
			credentials: {
				accessKeyId: mintedKey.key.accessKeyId,
				secretAccessKey: mintedKey.secretAccessKey,
			},
		});

		const endpointBase = env.RUSTFS_INTERNAL_ENDPOINT.replace(/\/+$/, '');
		const publicObjectUrl = `${endpointBase}/${pubBucket.rustfsBucketName}/hello-public.txt`;

		try {
			await tenantS3.send(
				new PutObjectCommand({
					Bucket: pubBucket.rustfsBucketName,
					Key: 'hello-public.txt',
					Body: Buffer.from('public-payload-before-suspend'),
					ContentType: 'text/plain',
				}),
			);

			// Pre-check: Web JWT, S3 Service Account, and Anonymous HTTP GET all succeed
			const preJwtRes = await app.inject({
				method: 'GET',
				url: '/api/buckets',
				headers: { authorization: `Bearer ${tenantToken}` },
			});
			expect(preJwtRes.statusCode).toBe(200);

			const preAnonRes = await fetch(publicObjectUrl);
			expect(preAnonRes.status).toBe(200);
			expect(await preAnonRes.text()).toBe('public-payload-before-suspend');

			// Verify transient RustFS failure leaves users.status = 'active' so suspend is retryable
			vi.spyOn(rustfsS3, 'setPublicReadPolicy').mockRejectedValueOnce(
				new StorageDomainError('STORAGE_UNAVAILABLE', 'Simulated S3 timeout'),
			);
			const transientSuspendRes = await app.inject({
				method: 'POST',
				url: `/api/admin/tenants/${tenant.id}/suspend`,
				headers: { authorization: `Bearer ${adminToken}` },
			});
			expect(transientSuspendRes.statusCode).toBe(502);
			const userAfterTransientErr = await db.query.users.findFirst({
				where: eq(users.id, tenant.id),
			});
			expect(userAfterTransientErr?.status).toBe('active');
			vi.restoreAllMocks();

			// Execute full 3-layer suspend over HTTP
			const suspendRes = await app.inject({
				method: 'POST',
				url: `/api/admin/tenants/${tenant.id}/suspend`,
				headers: { authorization: `Bearer ${adminToken}` },
			});
			expect(suspendRes.statusCode, suspendRes.body).toBe(200);
			const suspendedDto = suspendRes.json() as TenantSummaryDto;
			expect(suspendedDto.status).toBe('suspended');

			// Layer 1: All auth_sessions revoked + Redis jwt:bl:<userId> set (TTL ~900s) + JWT immediately rejected
			const remainingActiveSessions = await db
				.select()
				.from(authSessions)
				.where(
					and(
						eq(authSessions.userId, tenant.id),
						isNull(authSessions.revokedAt),
					),
				);
			expect(remainingActiveSessions).toHaveLength(0);

			const blKey = `jwt:bl:${tenant.id}`;
			createdRedisKeys.push(blKey);
			expect(await redis.get(blKey)).toBe('1');
			const blTtl = Number(
				await redis.eval('return redis.call("TTL", KEYS[1])', 1, blKey),
			);
			expect(blTtl).toBeGreaterThan(850);
			expect(blTtl).toBeLessThanOrEqual(900);

			const blockedJwtRes = await app.inject({
				method: 'GET',
				url: '/api/buckets',
				headers: { authorization: `Bearer ${tenantToken}` },
			});
			expect(blockedJwtRes.statusCode).toBe(401);

			// Layer 2: S3 Service Account rejected on live RustFS 1.0.4
			let s3BlockedErr: StorageDomainError | undefined;
			try {
				await tenantS3.send(
					new GetObjectCommand({
						Bucket: pubBucket.rustfsBucketName,
						Key: 'hello-public.txt',
					}),
				);
			} catch (rawErr) {
				s3BlockedErr = mapStorageError(rawErr);
			}
			expect(s3BlockedErr).toBeInstanceOf(StorageDomainError);
			expect(['FORBIDDEN', 'UNAUTHORIZED']).toContain(s3BlockedErr?.code);

			// Layer 3: Anonymous HTTP GET on formerly public bucket returns 403 + DB updated to Private
			const blockedAnonRes = await fetch(publicObjectUrl);
			expect(blockedAnonRes.status).toBe(403);

			const pubBucketInDb = await db.query.buckets.findFirst({
				where: eq(buckets.id, pubBucket.id),
			});
			expect(pubBucketInDb?.isPublicRead).toBe(false);
			expect(pubBucketInDb?.publicAccessBlock).toBe(true);

			// Audit log recorded for suspend
			const suspendAudits = await db
				.select()
				.from(auditLogs)
				.where(
					and(
						eq(auditLogs.targetUserId, tenant.id),
						eq(auditLogs.action, 'admin.tenant_suspend'),
					),
				);
			expect(suspendAudits).toHaveLength(1);
			expect(suspendAudits[0]?.actorUserId).toBe(superAdmin.id);

			// Execute unsuspend over HTTP
			const unsuspendRes = await app.inject({
				method: 'POST',
				url: `/api/admin/tenants/${tenant.id}/unsuspend`,
				headers: { authorization: `Bearer ${adminToken}` },
			});
			expect(unsuspendRes.statusCode, unsuspendRes.body).toBe(200);
			const unsuspendedDto = unsuspendRes.json() as TenantSummaryDto;
			expect(unsuspendedDto.status).toBe('active');

			// JWT blacklist cleared -> Web JWT works again
			expect(await redis.get(blKey)).toBeNull();
			const restoredJwtRes = await app.inject({
				method: 'GET',
				url: '/api/buckets',
				headers: { authorization: `Bearer ${tenantToken}` },
			});
			expect(restoredJwtRes.statusCode).toBe(200);

			// S3 Service Account works again on live RustFS
			const restoredS3Get = await tenantS3.send(
				new GetObjectCommand({
					Bucket: pubBucket.rustfsBucketName,
					Key: 'hello-public.txt',
				}),
			);
			expect(await restoredS3Get.Body?.transformToString()).toBe(
				'public-payload-before-suspend',
			);

			// Formerly public bucket MUST remain Private both in DB and on live RustFS
			const pubBucketAfterUnsuspend = await db.query.buckets.findFirst({
				where: eq(buckets.id, pubBucket.id),
			});
			expect(pubBucketAfterUnsuspend?.isPublicRead).toBe(false);
			expect(pubBucketAfterUnsuspend?.publicAccessBlock).toBe(true);

			const postUnsuspendAnonRes = await fetch(publicObjectUrl);
			expect(postUnsuspendAnonRes.status).toBe(403);

			// Unprovisioned pending tenant suspend & unsuspend skips IAM calls and restores status = 'pending'
			const setStatusSpy = vi.spyOn(rustfsAdmin, 'setIamUserStatus');
			const attachPolicySpy = vi.spyOn(rustfsAdmin, 'attachUserPolicy');

			const pendingSuspend = await adminService.suspendTenant(
				superAdmin.id,
				unprovisionedTenant.id,
			);
			expect(pendingSuspend.status).toBe('suspended');
			expect(setStatusSpy).not.toHaveBeenCalled();
			expect(attachPolicySpy).not.toHaveBeenCalled();

			const pendingUnsuspend = await adminService.unsuspendTenant(
				superAdmin.id,
				unprovisionedTenant.id,
			);
			expect(pendingUnsuspend.status).toBe('pending');
			expect(setStatusSpy).not.toHaveBeenCalled();
			expect(attachPolicySpy).not.toHaveBeenCalled();
		} finally {
			tenantS3.destroy();
		}
	}, 30_000);

	it('applies Scenario 1 (isOverQuota + clamp RustFS quota to usedBytes before DB commit), Scenario 2 (Soft Downgrade vs Auto-rebalance), and Upgrade quota restoration', async () => {
		const proPlan = await createTestPlan({
			maxStorageBytes: 100 * GiB,
			maxBuckets: 5,
		});
		const starterPlan = await createTestPlan({
			maxStorageBytes: 50 * GiB,
			maxBuckets: 5,
		});
		const miniPlan = await createTestPlan({
			maxStorageBytes: 20 * GiB,
			maxBuckets: 5,
		});
		const superAdmin = await createTestUser(proPlan.id, {
			role: 'super_admin',
		});
		const tenant = await createTestUser(proPlan.id);
		const adminToken = makeBearerToken(superAdmin);

		const [b1, b2, bEmpty] = await db
			.insert(buckets)
			.values([
				{
					userId: tenant.id,
					displayName: 'alpha-data',
					rustfsBucketName: `${tenant.bucketPrefix}alpha-data`,
					quotaBytes: 40 * GiB,
					usedBytesCached: 18 * GiB,
					objectCountCached: 100,
				},
				{
					userId: tenant.id,
					displayName: 'beta-data',
					rustfsBucketName: `${tenant.bucketPrefix}beta-data`,
					quotaBytes: 30 * GiB,
					usedBytesCached: 12 * GiB,
					objectCountCached: 60,
				},
				{
					userId: tenant.id,
					displayName: 'empty-bkt',
					rustfsBucketName: `${tenant.bucketPrefix}empty-bkt`,
					quotaBytes: 5 * GiB,
					usedBytesCached: 0,
					objectCountCached: 0,
				},
			])
			.returning();

		if (!b1 || !b2 || !bEmpty) {
			throw new Error('Failed to seed test buckets');
		}

		// Prime overview cache to verify updateTenantQuota invalidates it
		const overviewKey = `usage:overview:${tenant.id}`;
		createdRedisKeys.push(overviewKey);
		await redis.setEx(overviewKey, 45, JSON.stringify({ stale: true }));

		vi.spyOn(rustfsAdmin, 'getBucketUsage').mockImplementation(
			async (bucketName) => {
				if (bucketName === b1.rustfsBucketName) {
					return { usedBytes: 18 * GiB, objectCount: 100 };
				}
				if (bucketName === b2.rustfsBucketName) {
					return { usedBytes: 12 * GiB, objectCount: 60 };
				}
				return { usedBytes: 0, objectCount: 0 };
			},
		);

		// 1) Scenario 1: newEffectiveLimit (20 GiB) < totalUsed (30 GiB)
		// Must clamp RustFS Hard Quotas to Math.max(usedBytes, 1) BEFORE committing isOverQuota = true in DB
		const scenario1Calls: Array<{ bucketName: string; quotaBytes: number }> =
			[];
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
			async (bucketName, quotaBytes) => {
				const committedUser = await db.query.users.findFirst({
					where: eq(users.id, tenant.id),
				});
				expect(committedUser?.isOverQuota).toBe(false);
				expect(committedUser?.planId).toBe(proPlan.id);
				scenario1Calls.push({ bucketName, quotaBytes });
			},
		);

		const s1Res = await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { planId: miniPlan.id },
		});
		expect(s1Res.statusCode, s1Res.body).toBe(200);
		const s1Dto = s1Res.json() as TenantSummaryDto;
		expect(s1Dto.isOverQuota).toBe(true);
		expect(s1Dto.planId).toBe(miniPlan.id);
		expect(s1Dto.effectiveStorageLimitBytes).toBe(20 * GiB);
		expect(s1Dto.allocatedQuotaBytes).toBe(75 * GiB);
		expect(await redis.get(overviewKey)).toBeNull();

		expect(scenario1Calls).toEqual(
			expect.arrayContaining([
				{ bucketName: b1.rustfsBucketName, quotaBytes: 18 * GiB },
				{ bucketName: b2.rustfsBucketName, quotaBytes: 12 * GiB },
				{ bucketName: bEmpty.rustfsBucketName, quotaBytes: 1 },
			]),
		);

		// 2) Upgrade from isOverQuota === true (newEffectiveLimit = 100 GiB >= totalAllocated = 75 GiB)
		// Must restore RustFS Hard Quotas to buckets.quotaBytes BEFORE committing isOverQuota = false in DB
		const upgradeCalls: Array<{ bucketName: string; quotaBytes: number }> = [];
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
			async (bucketName, quotaBytes) => {
				const committedUser = await db.query.users.findFirst({
					where: eq(users.id, tenant.id),
				});
				expect(committedUser?.isOverQuota).toBe(true);
				upgradeCalls.push({ bucketName, quotaBytes });
			},
		);

		const upgRes = await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { planId: proPlan.id },
		});
		expect(upgRes.statusCode, upgRes.body).toBe(200);
		const upgDto = upgRes.json() as TenantSummaryDto;
		expect(upgDto.isOverQuota).toBe(false);
		expect(upgDto.effectiveStorageLimitBytes).toBe(100 * GiB);
		expect(upgradeCalls).toEqual(
			expect.arrayContaining([
				{ bucketName: b1.rustfsBucketName, quotaBytes: 40 * GiB },
				{ bucketName: b2.rustfsBucketName, quotaBytes: 30 * GiB },
				{ bucketName: bEmpty.rustfsBucketName, quotaBytes: 5 * GiB },
			]),
		);

		// 3) Scenario 2a: Soft Downgrade (30 GiB <= 50 GiB < 75 GiB, autoRebalance omitted)
		const softSpy = vi
			.spyOn(rustfsAdmin, 'setBucketHardQuota')
			.mockResolvedValue(undefined);

		const s2SoftRes = await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { planId: starterPlan.id },
		});
		expect(s2SoftRes.statusCode, s2SoftRes.body).toBe(200);
		const s2SoftDto = s2SoftRes.json() as TenantSummaryDto;
		expect(s2SoftDto.isOverQuota).toBe(false);
		expect(s2SoftDto.effectiveStorageLimitBytes).toBe(50 * GiB);
		expect(s2SoftDto.allocatedQuotaBytes).toBe(75 * GiB);
		expect(softSpy).not.toHaveBeenCalled();

		// 4) Scenario 2b (unconstrained headroom): Auto-rebalance with 50 GiB limit
		// Desired: b1 = ceil(18 GiB * 1.05), b2 = ceil(12 GiB * 1.05), bEmpty = 1 GiB -> sum = 32.5 GiB <= 50 GiB
		const autoCalls50: Map<string, number> = new Map();
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
			async (bucketName, quotaBytes) => {
				autoCalls50.set(bucketName, quotaBytes);
			},
		);

		const s2Auto50Res = await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { customStorageBytes: 50 * GiB, autoRebalance: true },
		});
		expect(s2Auto50Res.statusCode, s2Auto50Res.body).toBe(200);

		const expectedB1Desired = Math.ceil(18 * GiB * 1.05);
		const expectedB2Desired = Math.ceil(12 * GiB * 1.05);
		expect(autoCalls50.get(b1.rustfsBucketName)).toBe(expectedB1Desired);
		expect(autoCalls50.get(b2.rustfsBucketName)).toBe(expectedB2Desired);
		expect(autoCalls50.get(bEmpty.rustfsBucketName)).toBe(1 * GiB);

		const b1After50 = await db.query.buckets.findFirst({
			where: eq(buckets.id, b1.id),
		});
		const b2After50 = await db.query.buckets.findFirst({
			where: eq(buckets.id, b2.id),
		});
		const bEmptyAfter50 = await db.query.buckets.findFirst({
			where: eq(buckets.id, bEmpty.id),
		});
		expect(b1After50?.quotaBytes).toBe(expectedB1Desired);
		expect(b2After50?.quotaBytes).toBe(expectedB2Desired);
		expect(bEmptyAfter50?.quotaBytes).toBe(1 * GiB);

		// 5) Scenario 2b (proportionally capped): Auto-rebalance down to 30.5 GiB
		// Total used = 30 GiB <= 30.5 GiB < current allocated (32.5 GiB), while sum(desired) = 32.5 GiB > 30.5 GiB
		const tightLimit = Math.floor(30.5 * GiB);
		const autoCallsTight: Map<string, number> = new Map();
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
			async (bucketName, quotaBytes) => {
				autoCallsTight.set(bucketName, quotaBytes);
			},
		);

		const s2TightRes = await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { customStorageBytes: tightLimit, autoRebalance: true },
		});
		expect(s2TightRes.statusCode, s2TightRes.body).toBe(200);
		const s2TightDto = s2TightRes.json() as TenantSummaryDto;
		expect(s2TightDto.isOverQuota).toBe(false);
		expect(s2TightDto.allocatedQuotaBytes).toBeLessThanOrEqual(tightLimit);

		const b1Tight = await db.query.buckets.findFirst({
			where: eq(buckets.id, b1.id),
		});
		const b2Tight = await db.query.buckets.findFirst({
			where: eq(buckets.id, b2.id),
		});
		const bEmptyTight = await db.query.buckets.findFirst({
			where: eq(buckets.id, bEmpty.id),
		});

		expect(b1Tight?.quotaBytes).toBeGreaterThanOrEqual(18 * GiB);
		expect(b2Tight?.quotaBytes).toBeGreaterThanOrEqual(12 * GiB);
		expect(bEmptyTight?.quotaBytes).toBeGreaterThanOrEqual(1);
		expect(
			(b1Tight?.quotaBytes ?? 0) +
				(b2Tight?.quotaBytes ?? 0) +
				(bEmptyTight?.quotaBytes ?? 0),
		).toBeLessThanOrEqual(tightLimit);
		expect(autoCallsTight.get(b1.rustfsBucketName)).toBe(b1Tight?.quotaBytes);
		expect(autoCallsTight.get(b2.rustfsBucketName)).toBe(b2Tight?.quotaBytes);
		expect(autoCallsTight.get(bEmpty.rustfsBucketName)).toBe(
			bEmptyTight?.quotaBytes,
		);

		// 5b) Multi-bucket Scenario 1 (clamped isOverQuota = true) -> Scenario 2 recovery with autoRebalance: false
		await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { customStorageBytes: 20 * GiB },
		});

		const recoveryLimit = Math.floor(30.2 * GiB);
		const recoveryCalls = new Map<string, number>();
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockImplementation(
			async (bucketName, quotaBytes) => {
				const committedUser = await db.query.users.findFirst({
					where: eq(users.id, tenant.id),
				});
				expect(committedUser?.isOverQuota).toBe(true);
				recoveryCalls.set(bucketName, quotaBytes);
			},
		);

		const multiRecoverRes = await app.inject({
			method: 'PATCH',
			url: `/api/admin/tenants/${tenant.id}/quota`,
			headers: { authorization: `Bearer ${adminToken}` },
			payload: { customStorageBytes: recoveryLimit, autoRebalance: false },
		});
		expect(multiRecoverRes.statusCode, multiRecoverRes.body).toBe(200);
		const multiRecoverDto = multiRecoverRes.json() as TenantSummaryDto;
		expect(multiRecoverDto.isOverQuota).toBe(false);
		expect(multiRecoverDto.allocatedQuotaBytes).toBeLessThanOrEqual(
			recoveryLimit,
		);
		expect(recoveryCalls.size).toBe(3);

		const b1Rec = await db.query.buckets.findFirst({
			where: eq(buckets.id, b1.id),
		});
		const b2Rec = await db.query.buckets.findFirst({
			where: eq(buckets.id, b2.id),
		});
		const bEmptyRec = await db.query.buckets.findFirst({
			where: eq(buckets.id, bEmpty.id),
		});
		expect(b1Rec?.quotaBytes).toBeGreaterThanOrEqual(18 * GiB);
		expect(b2Rec?.quotaBytes).toBeGreaterThanOrEqual(12 * GiB);
		expect(bEmptyRec?.quotaBytes).toBeGreaterThanOrEqual(1);
		expect(
			(b1Rec?.quotaBytes ?? 0) +
				(b2Rec?.quotaBytes ?? 0) +
				(bEmptyRec?.quotaBytes ?? 0),
		).toBeLessThanOrEqual(recoveryLimit);
		expect(recoveryCalls.get(b1.rustfsBucketName)).toBe(b1Rec?.quotaBytes);
		expect(recoveryCalls.get(b2.rustfsBucketName)).toBe(b2Rec?.quotaBytes);
		expect(recoveryCalls.get(bEmpty.rustfsBucketName)).toBe(
			bEmptyRec?.quotaBytes,
		);

		// 6) Live RustFS 1.0.4 end-to-end Scenario 1 clamp + customStorageBytes: null upgrade restoration
		vi.restoreAllMocks();
		const liveTenant = await createTestUser(proPlan.id, {
			provisionLiveIam: true,
		});
		const liveBucket = await bucketsService.createBucket(liveTenant.id, {
			displayName: 'live-quota',
			quotaBytes: 64 * 1024,
		});
		createdLiveBuckets.push(liveBucket.rustfsBucketName);

		const liveSa = await accessKeysService.createAccessKey(liveTenant.id, {
			name: 'Quota Live Key',
			scope: 'read_write',
			bucketId: liveBucket.id,
		});
		createdServiceAccounts.push(liveSa.key.accessKeyId);

		const liveS3 = new S3Client({
			endpoint: env.RUSTFS_INTERNAL_ENDPOINT,
			region: env.RUSTFS_REGION,
			forcePathStyle: true,
			maxAttempts: 1,
			credentials: {
				accessKeyId: liveSa.key.accessKeyId,
				secretAccessKey: liveSa.secretAccessKey,
			},
		});

		try {
			await liveS3.send(
				new PutObjectCommand({
					Bucket: liveBucket.rustfsBucketName,
					Key: 'seed.bin',
					Body: Buffer.alloc(4096, 'q'),
					ContentType: 'application/octet-stream',
				}),
			);

			// Wait for RustFS usage tracker to observe the 4096-byte object
			const usageDeadline = Date.now() + 8_000;
			while (Date.now() < usageDeadline) {
				const u = await rustfsAdmin.getBucketUsage(
					liveBucket.rustfsBucketName,
				);
				if (u.usedBytes >= 4096) {
					break;
				}
				await new Promise((r) => setTimeout(r, 200));
			}

			// Downgrade customStorageBytes to 1024 (< 4096 used) against live RustFS
			const liveClampRes = await app.inject({
				method: 'PATCH',
				url: `/api/admin/tenants/${liveTenant.id}/quota`,
				headers: { authorization: `Bearer ${adminToken}` },
				payload: { customStorageBytes: 1024 },
			});
			expect(liveClampRes.statusCode, liveClampRes.body).toBe(200);
			expect((liveClampRes.json() as TenantSummaryDto).isOverQuota).toBe(true);

			// Live PutObject must be blocked by clamped Hard Bucket Quota while GetObject still works
			let livePutBlocked: StorageDomainError | undefined;
			try {
				await liveS3.send(
					new PutObjectCommand({
						Bucket: liveBucket.rustfsBucketName,
						Key: 'blocked.bin',
						Body: Buffer.alloc(2048, 'x'),
					}),
				);
			} catch (rawErr) {
				livePutBlocked = mapStorageError(rawErr);
			}
			expect(livePutBlocked?.code).toBe('QUOTA_EXCEEDED');

			const stillReadable = await liveS3.send(
				new GetObjectCommand({
					Bucket: liveBucket.rustfsBucketName,
					Key: 'seed.bin',
				}),
			);
			expect((await stillReadable.Body?.transformToByteArray())?.length).toBe(
				4096,
			);

			// Scenario 1 (clamped isOverQuota = true) -> updateTenantQuota(totalUsed <= newEffectiveLimit < totalAllocated, autoRebalance: false)
			// Must proportionally shrink SUM(buckets.quotaBytes) <= 16 KiB, sync RustFS Hard Quota so uploads within 16 KiB succeed,
			// never restore old 64 KiB quota onto RustFS, and clear isOverQuota = false
			const liveRecoveryRes = await app.inject({
				method: 'PATCH',
				url: `/api/admin/tenants/${liveTenant.id}/quota`,
				headers: { authorization: `Bearer ${adminToken}` },
				payload: { customStorageBytes: 16 * 1024, autoRebalance: false },
			});
			expect(liveRecoveryRes.statusCode, liveRecoveryRes.body).toBe(200);
			const recoveredDto = liveRecoveryRes.json() as TenantSummaryDto;
			expect(recoveredDto.isOverQuota).toBe(false);
			expect(recoveredDto.effectiveStorageLimitBytes).toBe(16 * 1024);
			expect(recoveredDto.allocatedQuotaBytes).toBe(16 * 1024);

			const liveBucketAfterRecovery = await db.query.buckets.findFirst({
				where: eq(buckets.id, liveBucket.id),
			});
			expect(liveBucketAfterRecovery?.quotaBytes).toBe(16 * 1024);

			// Upload within the newly unlocked 16 KiB headroom must succeed (200 OK)
			const putWithinRecoveredHeadroom = await liveS3.send(
				new PutObjectCommand({
					Bucket: liveBucket.rustfsBucketName,
					Key: 'headroom-ok.bin',
					Body: Buffer.alloc(2048, 'h'),
				}),
			);
			expect(putWithinRecoveredHeadroom.$metadata.httpStatusCode).toBe(200);

			// Upload exceeding 16 KiB (but below old 64 KiB) must be blocked, proving 64 KiB was NOT restored onto RustFS
			let exceedShrunkCapErr: StorageDomainError | undefined;
			try {
				await liveS3.send(
					new PutObjectCommand({
						Bucket: liveBucket.rustfsBucketName,
						Key: 'exceeds-16k.bin',
						Body: Buffer.alloc(20 * 1024, 'z'),
					}),
				);
			} catch (rawErr) {
				exceedShrunkCapErr = mapStorageError(rawErr);
			}
			expect(exceedShrunkCapErr?.code).toBe('QUOTA_EXCEEDED');

			// Clamp again, then clear customStorageBytes override (null -> falls back to proPlan 100 GiB) -> Upgrade restores Hard Quota & PutObject
			const reClampRes = await app.inject({
				method: 'PATCH',
				url: `/api/admin/tenants/${liveTenant.id}/quota`,
				headers: { authorization: `Bearer ${adminToken}` },
				payload: { customStorageBytes: 1024 },
			});
			expect(reClampRes.statusCode).toBe(200);
			expect((reClampRes.json() as TenantSummaryDto).isOverQuota).toBe(true);

			const liveRestoreRes = await app.inject({
				method: 'PATCH',
				url: `/api/admin/tenants/${liveTenant.id}/quota`,
				headers: { authorization: `Bearer ${adminToken}` },
				payload: { customStorageBytes: null },
			});
			expect(liveRestoreRes.statusCode, liveRestoreRes.body).toBe(200);
			const restoredDto = liveRestoreRes.json() as TenantSummaryDto;
			expect(restoredDto.isOverQuota).toBe(false);
			expect(restoredDto.customStorageBytes).toBeNull();
			expect(restoredDto.effectiveStorageLimitBytes).toBe(100 * GiB);

			const putAfterRestore = await liveS3.send(
				new PutObjectCommand({
					Bucket: liveBucket.rustfsBucketName,
					Key: 'unblocked.bin',
					Body: Buffer.alloc(2048, 'y'),
				}),
			);
			expect(putAfterRestore.$metadata.httpStatusCode).toBe(200);
		} finally {
			liveS3.destroy();
		}
	}, 30_000);

	it('serves GET /api/admin/system, GET /api/admin/plans, GET /api/admin/tenants cursor pagination + search, and HousekeepingCron retention rules', async () => {
		const activePlan = await createTestPlan({ maxStorageBytes: 25 * GiB });
		const inactivePlan = await createTestPlan({
			maxStorageBytes: 10 * GiB,
			isActive: false,
		});
		const superAdmin = await createTestUser(activePlan.id, {
			role: 'super_admin',
		});
		const adminToken = makeBearerToken(superAdmin);

		const searchTag = `tag${randomBytes(3).toString('hex')}`;
		const t1 = await createTestUser(activePlan.id, {
			emailPrefix: `${searchTag}-one`,
			fullName: `One ${searchTag}`,
		});
		const t2 = await createTestUser(activePlan.id, {
			emailPrefix: `${searchTag}-two`,
			fullName: `Two ${searchTag}`,
			status: 'suspended',
		});
		const t3 = await createTestUser(activePlan.id, {
			emailPrefix: `${searchTag}-three`,
			fullName: `Three ${searchTag}`,
		});

		await db.insert(buckets).values({
			userId: t1.id,
			displayName: 'metrics-bkt',
			rustfsBucketName: `${t1.bucketPrefix}metrics-bkt`,
			quotaBytes: 8 * GiB,
			usedBytesCached: 3 * GiB,
			objectCountCached: 12,
			isPublicRead: true,
			publicAccessBlock: false,
		});

		// 1. GET /api/admin/plans returns only active plans
		const plansRes = await app.inject({
			method: 'GET',
			url: '/api/admin/plans',
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(plansRes.statusCode).toBe(200);
		const plansList = plansRes.json() as PlanDto[];
		expect(plansList.some((p) => p.id === activePlan.id)).toBe(true);
		expect(plansList.some((p) => p.id === inactivePlan.id)).toBe(false);

		// 2. GET /api/admin/system returns live cluster health and aggregated metrics
		const sysRes = await app.inject({
			method: 'GET',
			url: '/api/admin/system',
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(sysRes.statusCode).toBe(200);
		const sysStats = sysRes.json() as AdminSystemStatsDto;
		expect(sysStats.clusterHealthy).toBe(true);
		expect(sysStats.rustfsHealthy).toBe(true);
		expect(sysStats.redisHealthy).toBe(true);
		expect(sysStats.totalUsedBytes).toBeGreaterThanOrEqual(3 * GiB);
		expect(sysStats.totalAllocatedQuotaBytes).toBeGreaterThanOrEqual(8 * GiB);
		expect(sysStats.activeTenants).toBeGreaterThanOrEqual(3);
		expect(sysStats.suspendedTenants).toBeGreaterThanOrEqual(1);
		expect(sysStats.publicBuckets).toBeGreaterThanOrEqual(1);

		// 3. GET /api/admin/tenants supports cursor=&limit=2&search=<tag> across pages without duplicates
		const page1Res = await app.inject({
			method: 'GET',
			url: `/api/admin/tenants?cursor=&limit=2&search=${encodeURIComponent(searchTag)}`,
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(page1Res.statusCode).toBe(200);
		const page1 = page1Res.json() as PaginatedResponse<TenantSummaryDto>;
		expect(page1.data).toHaveLength(2);
		expect(page1.nextCursor).toBeTruthy();

		const page2Res = await app.inject({
			method: 'GET',
			url: `/api/admin/tenants?cursor=${encodeURIComponent(page1.nextCursor ?? '')}&limit=2&search=${encodeURIComponent(searchTag)}`,
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(page2Res.statusCode).toBe(200);
		const page2 = page2Res.json() as PaginatedResponse<TenantSummaryDto>;
		expect(page2.data).toHaveLength(1);
		expect(page2.nextCursor).toBeNull();

		const returnedIds = [...page1.data, ...page2.data].map((item) => item.id);
		expect(new Set(returnedIds)).toEqual(new Set([t1.id, t2.id, t3.id]));
		const t1Summary = [...page1.data, ...page2.data].find(
			(item) => item.id === t1.id,
		);
		expect(t1Summary).toMatchObject({
			usedBytes: 3 * GiB,
			allocatedQuotaBytes: 8 * GiB,
			activeBucketCount: 1,
		});

		// Malformed cursor rejected with 400 VALIDATION_ERROR
		const badCursorRes = await app.inject({
			method: 'GET',
			url: '/api/admin/tenants?cursor=not-a-valid-cursor',
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(badCursorRes.statusCode).toBe(400);
		expect(badCursorRes.json().error.code).toBe('VALIDATION_ERROR');

		// 4. HousekeepingCron purges expired/used auth_tokens (>7d), revoked/expired auth_sessions (>30d), and audit_logs (>180d)
		const now = new Date();
		const [oldUsedTok, oldExpiredTok, recentTok] = await db
			.insert(authTokens)
			.values([
				{
					userId: t1.id,
					type: 'verify_email',
					tokenHash: randomBytes(32).toString('hex'),
					usedAt: new Date(now.getTime() - 8 * DAY_MS),
					expiresAt: new Date(now.getTime() + 1 * DAY_MS),
				},
				{
					userId: t1.id,
					type: 'reset_password',
					tokenHash: randomBytes(32).toString('hex'),
					usedAt: null,
					expiresAt: new Date(now.getTime() - 8 * DAY_MS),
				},
				{
					userId: t1.id,
					type: 'verify_email',
					tokenHash: randomBytes(32).toString('hex'),
					usedAt: new Date(now.getTime() - 2 * DAY_MS),
					expiresAt: new Date(now.getTime() - 1 * DAY_MS),
				},
			])
			.returning();

		const [oldRevokedSess, oldExpiredSess, recentSess] = await db
			.insert(authSessions)
			.values([
				{
					userId: t1.id,
					refreshTokenHash: randomBytes(32).toString('hex'),
					revokedAt: new Date(now.getTime() - 31 * DAY_MS),
					expiresAt: new Date(now.getTime() + 5 * DAY_MS),
				},
				{
					userId: t1.id,
					refreshTokenHash: randomBytes(32).toString('hex'),
					revokedAt: null,
					expiresAt: new Date(now.getTime() - 31 * DAY_MS),
				},
				{
					userId: t1.id,
					refreshTokenHash: randomBytes(32).toString('hex'),
					revokedAt: new Date(now.getTime() - 5 * DAY_MS),
					expiresAt: new Date(now.getTime() - 2 * DAY_MS),
				},
			])
			.returning();

		const [oldAudit, recentAudit] = await db
			.insert(auditLogs)
			.values([
				{
					actorUserId: superAdmin.id,
					targetUserId: t1.id,
					action: 'test.old_audit',
					resourceType: 'user',
					resourceId: t1.id,
					createdAt: new Date(now.getTime() - 181 * DAY_MS),
				},
				{
					actorUserId: superAdmin.id,
					targetUserId: t1.id,
					action: 'test.recent_audit',
					resourceType: 'user',
					resourceId: t1.id,
					createdAt: new Date(now.getTime() - 30 * DAY_MS),
				},
			])
			.returning();

		if (
			!oldUsedTok ||
			!oldExpiredTok ||
			!recentTok ||
			!oldRevokedSess ||
			!oldExpiredSess ||
			!recentSess ||
			!oldAudit ||
			!recentAudit
		) {
			throw new Error('Failed to seed housekeeping rows');
		}

		await housekeepingCron.handleNightlyHousekeeping();

		const survivingTokens = await db
			.select()
			.from(authTokens)
			.where(
				inArray(authTokens.id, [
					oldUsedTok.id,
					oldExpiredTok.id,
					recentTok.id,
				]),
			);
		expect(survivingTokens.map((r) => r.id)).toEqual([recentTok.id]);

		const survivingSessions = await db
			.select()
			.from(authSessions)
			.where(
				inArray(authSessions.id, [
					oldRevokedSess.id,
					oldExpiredSess.id,
					recentSess.id,
				]),
			);
		expect(survivingSessions.map((r) => r.id)).toEqual([recentSess.id]);

		const survivingAudits = await db
			.select()
			.from(auditLogs)
			.where(inArray(auditLogs.id, [oldAudit.id, recentAudit.id]));
		expect(survivingAudits.map((r) => r.id)).toEqual([recentAudit.id]);
	});

	it('rolls back users.status, jwt:bl, and IAM policy when suspendTenant fails mid-way on RustFS', async () => {
		const plan = await createTestPlan();
		const superAdmin = await createTestUser(plan.id, { role: 'super_admin' });
		const tenant = await createTestUser(plan.id, {
			status: 'active',
			iamProvisioned: true,
		});

		vi.spyOn(rustfsAdmin, 'attachUserPolicy').mockResolvedValue(undefined);
		vi.spyOn(rustfsAdmin, 'setIamUserStatus').mockRejectedValueOnce(
			new StorageDomainError('STORAGE_UNAVAILABLE', 'Simulated IAM disable failure'),
		);

		await expect(
			adminService.suspendTenant(superAdmin.id, tenant.id),
		).rejects.toMatchObject({
			code: 'STORAGE_UNAVAILABLE',
		});

		const dbUser = await db.query.users.findFirst({ where: eq(users.id, tenant.id) });
		expect(dbUser?.status).toBe('active');
		expect(await redis.get(`jwt:bl:${tenant.id}`)).toBeNull();

		// (b) Retrying suspendTenant on an already-suspended user does NOT re-enable IAM or clear jwt:bl on Layer 3 failure
		const suspendedUser = await createTestUser(plan.id, {
			status: 'suspended',
			iamProvisioned: true,
		});
		const [pubBkt] = await db
			.insert(buckets)
			.values({
				userId: suspendedUser.id,
				displayName: 'resuspend-pub',
				rustfsBucketName: `${suspendedUser.bucketPrefix}resuspend-pub`,
				quotaBytes: 5 * GiB,
				isPublicRead: true,
				publicAccessBlock: false,
			})
			.returning();
		if (!pubBkt) {
			throw new Error('Failed to seed public bucket');
		}
		const suspendedBlKey = `jwt:bl:${suspendedUser.id}`;
		createdRedisKeys.push(suspendedBlKey);
		const setIamSpy = vi.spyOn(rustfsAdmin, 'setIamUserStatus').mockResolvedValue(undefined);
		vi.spyOn(rustfsS3, 'setPublicReadPolicy').mockRejectedValueOnce(
			new StorageDomainError('STORAGE_UNAVAILABLE', 'Simulated Layer 3 failure'),
		);

		await expect(
			adminService.suspendTenant(superAdmin.id, suspendedUser.id),
		).rejects.toMatchObject({
			code: 'STORAGE_UNAVAILABLE',
		});

		const dbSuspendedAfter = await db.query.users.findFirst({
			where: eq(users.id, suspendedUser.id),
		});
		expect(dbSuspendedAfter?.status).toBe('suspended');
		expect(await redis.get(suspendedBlKey)).toBe('1');
		expect(setIamSpy).not.toHaveBeenCalledWith(suspendedUser.rustfsIamUser, true);

		// (c) Serializes suspendTenant with concurrent updateBucketPublicAccess via withUserLock
		vi.restoreAllMocks();
		const raceUser = await createTestUser(plan.id, {
			status: 'active',
			iamProvisioned: false,
		});
		const [raceBucket] = await db
			.insert(buckets)
			.values({
				userId: raceUser.id,
				displayName: 'race-pub-bkt',
				rustfsBucketName: `${raceUser.bucketPrefix}race-pub-bkt`,
				quotaBytes: 5 * GiB,
				isPublicRead: true,
				publicAccessBlock: false,
			})
			.returning();
		if (!raceBucket) {
			throw new Error('Failed to seed raceBucket');
		}
		createdRedisKeys.push(`jwt:bl:${raceUser.id}`);
		vi.spyOn(rustfsS3, 'setPublicReadPolicy').mockImplementation(async () => {
			await new Promise((r) => setTimeout(r, 60));
		});

		const suspendPromise = adminService.suspendTenant(superAdmin.id, raceUser.id);
		await new Promise((r) => setTimeout(r, 15));
		const pubPromise = bucketsService.updateBucketPublicAccess(raceUser.id, raceBucket.id, {
			isPublicRead: true,
		});

		const [suspendRes, pubRes] = await Promise.allSettled([suspendPromise, pubPromise]);
		expect(suspendRes.status).toBe('fulfilled');
		expect(pubRes.status).toBe('rejected');
		const raceBucketAfter = await db.query.buckets.findFirst({
			where: eq(buckets.id, raceBucket.id),
		});
		expect(raceBucketAfter?.isPublicRead).toBe(false);

		// (d) Rolls back DB buckets.quotaBytes if over_quota_recovery_rebalance fails on RustFS
		vi.restoreAllMocks();
		const recoveryPlan = await createTestPlan({ maxStorageBytes: 50 * GiB });
		const recoveryUser = await createTestUser(recoveryPlan.id, { isOverQuota: true });
		const [recB1, recB2] = await db
			.insert(buckets)
			.values([
				{
					userId: recoveryUser.id,
					displayName: 'rec-b1',
					rustfsBucketName: `${recoveryUser.bucketPrefix}rec-b1`,
					quotaBytes: 40 * GiB,
					usedBytesCached: 15 * GiB,
					objectCountCached: 10,
				},
				{
					userId: recoveryUser.id,
					displayName: 'rec-b2',
					rustfsBucketName: `${recoveryUser.bucketPrefix}rec-b2`,
					quotaBytes: 30 * GiB,
					usedBytesCached: 10 * GiB,
					objectCountCached: 10,
				},
			])
			.returning();
		if (!recB1 || !recB2) {
			throw new Error('Failed to seed recovery buckets');
		}

		vi.spyOn(rustfsAdmin, 'getBucketUsage').mockImplementation(async (name) => {
			if (name === recB1.rustfsBucketName) {
				return { usedBytes: 15 * GiB, objectCount: 10 };
			}
			return { usedBytes: 10 * GiB, objectCount: 10 };
		});
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockRejectedValueOnce(
			new StorageDomainError('STORAGE_UNAVAILABLE', 'Simulated recovery RustFS error'),
		);

		await expect(
			adminService.updateTenantQuota(superAdmin.id, recoveryUser.id, {
				customStorageBytes: 50 * GiB,
			}),
		).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });

		const recB1After = await db.query.buckets.findFirst({ where: eq(buckets.id, recB1.id) });
		const recB2After = await db.query.buckets.findFirst({ where: eq(buckets.id, recB2.id) });
		expect(recB1After?.quotaBytes).toBe(40 * GiB);
		expect(recB2After?.quotaBytes).toBe(30 * GiB);
	});

	it('includes non-deleted media_assets.derivedBytes in updateTenantQuota, maps video plan fields in listPlans, and invalidates media:meta:bucket:* cache on suspend/unsuspend', async () => {
		const videoPlan = await createTestPlan({
			maxStorageBytes: 10 * GiB,
			allowVideoHls: true,
			maxVideoTranscodeBytes: 2 * GiB,
			maxVideoDurationSec: 600,
		});
		const superAdmin = await createTestUser(videoPlan.id, { role: 'super_admin' });
		const tenant = await createTestUser(videoPlan.id, {
			status: 'active',
			iamProvisioned: false,
		});

		// 1. listPlans maps allowVideoHls, maxVideoTranscodeBytes, maxVideoDurationSec
		const listedPlans = await adminService.listPlans();
		const mappedVideoPlan = listedPlans.find((p) => p.id === videoPlan.id);
		expect(mappedVideoPlan).toMatchObject({
			allowVideoHls: true,
			maxVideoTranscodeBytes: 2 * GiB,
			maxVideoDurationSec: 600,
		});

		// 2. updateTenantQuota sums non-deleted derivedBytes alongside bucket usedBytesCached
		const [bkt] = await db
			.insert(buckets)
			.values({
				userId: tenant.id,
				displayName: 'derived-quota-bkt',
				rustfsBucketName: `${tenant.bucketPrefix}derived-quota-bkt`,
				quotaBytes: 10 * GiB,
				usedBytesCached: 4 * GiB,
				objectCountCached: 2,
				isPublicRead: true,
				publicAccessBlock: false,
			})
			.returning();
		if (!bkt) {
			throw new Error('Failed to seed bucket');
		}

		await db.insert(mediaAssets).values([
			{
				userId: tenant.id,
				bucketId: bkt.id,
				objectKey: 'videos/active.mp4',
				kind: 'video',
				sourceSizeBytes: 1024,
				derivedBucket: 'zeno-media-derived',
				derivedPrefix: `${tenant.id}/${bkt.id}/active/`,
				derivedBytes: 8 * GiB,
				hlsStatus: 'ready',
			},
			{
				userId: tenant.id,
				bucketId: bkt.id,
				objectKey: 'videos/deleted.mp4',
				kind: 'video',
				sourceSizeBytes: 1024,
				derivedBucket: 'zeno-media-derived',
				derivedPrefix: `${tenant.id}/${bkt.id}/deleted/`,
				derivedBytes: 20 * GiB,
				hlsStatus: 'ready',
				deletedAt: new Date(),
			},
		]);

		vi.spyOn(rustfsAdmin, 'getBucketUsage').mockResolvedValue({
			usedBytes: 4 * GiB,
			objectCount: 2,
		});
		vi.spyOn(rustfsAdmin, 'setBucketHardQuota').mockResolvedValue(undefined);

		// bucketUsed (4 GiB) <= limit (10 GiB), but bucketUsed + active derivedBytes (4 + 8 = 12 GiB) > 10 GiB
		const updatedSummary = await adminService.updateTenantQuota(
			superAdmin.id,
			tenant.id,
			{ customStorageBytes: 10 * GiB },
		);
		expect(updatedSummary.isOverQuota).toBe(true);

		// 3. suspendTenant & unsuspendTenant invalidate media:meta:bucket:* cache
		vi.restoreAllMocks();
		vi.spyOn(rustfsS3, 'setPublicReadPolicy').mockResolvedValue(undefined);

		const metaCacheKey = `media:meta:bucket:${bkt.rustfsBucketName}`;
		createdRedisKeys.push(metaCacheKey);
		await redis.setBucketMediaMetaCache(
			bkt.rustfsBucketName,
			JSON.stringify({ userSuspended: false }),
		);
		const invalidateSpy = vi.spyOn(redis, 'invalidateBucketMediaMetaCache');
		createdRedisKeys.push(`jwt:bl:${tenant.id}`);

		await adminService.suspendTenant(superAdmin.id, tenant.id);
		expect(invalidateSpy).toHaveBeenCalledWith(bkt.rustfsBucketName);
		expect(await redis.get(metaCacheKey)).toBeNull();

		invalidateSpy.mockClear();
		await redis.setBucketMediaMetaCache(
			bkt.rustfsBucketName,
			JSON.stringify({ userSuspended: true }),
		);
		await adminService.unsuspendTenant(superAdmin.id, tenant.id);
		expect(invalidateSpy).toHaveBeenCalledWith(bkt.rustfsBucketName);
		expect(await redis.get(metaCacheKey)).toBeNull();
	});
});
