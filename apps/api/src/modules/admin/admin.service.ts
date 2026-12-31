import { Inject, Injectable } from '@nestjs/common';
import {
	type AdminSystemStatsDto,
	type ListTenantsQueryInput,
	type PaginatedResponse,
	type PlanDto,
	type TenantSummaryDto,
	type UpdateTenantQuotaInput,
	listTenantsQuerySchema,
	updateTenantQuotaSchema,
} from '@rustfs-cloud/shared';
import {
	type SQL,
	and,
	asc,
	desc,
	eq,
	ilike,
	inArray,
	isNull,
	lt,
	or,
	sql,
} from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import {
	authSessions,
	buckets,
	mediaAssets,
	plans,
	users,
} from '../../infrastructure/database/schema';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
	buildSuspendDenyPolicy,
	buildTenantIamPolicy,
} from '../../infrastructure/rustfs/policy-builder';
import { RustfsAdminService } from '../../infrastructure/rustfs/rustfs-admin.client';
import { RustfsS3Service } from '../../infrastructure/rustfs/rustfs-s3.client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import {
	type RequestMeta,
	shrinkQuotasToFit,
} from '../buckets/buckets.service';

export const ADMIN_JWT_BLACKLIST_TTL_SECONDS = 900;

const ONE_GIB = 1024 * 1024 * 1024;
const UUID_REGEX =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BucketQuotaSnapshot {
	id: string;
	rustfsBucketName: string;
	quotaBytes: number;
	usedBytes: number;
}

function encodeTenantCursor(createdAt: Date, id: string): string {
	return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString(
		'base64url',
	);
}

function parseTenantCursor(cursor: string): { createdAt: Date; id: string } {
	let decoded: string;
	try {
		decoded = Buffer.from(cursor, 'base64url').toString('utf8');
	} catch {
		throw new AppError('VALIDATION_ERROR', 400, 'Invalid pagination cursor');
	}

	if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) {
		throw new AppError('VALIDATION_ERROR', 400, 'Invalid pagination cursor');
	}

	const parts = decoded.split('|');
	if (parts.length !== 2) {
		throw new AppError('VALIDATION_ERROR', 400, 'Invalid pagination cursor');
	}

	const [isoDate, id] = parts;
	if (!isoDate || !id || !UUID_REGEX.test(id)) {
		throw new AppError('VALIDATION_ERROR', 400, 'Invalid pagination cursor');
	}

	const createdAt = new Date(isoDate);
	if (Number.isNaN(createdAt.getTime())) {
		throw new AppError('VALIDATION_ERROR', 400, 'Invalid pagination cursor');
	}

	return { createdAt, id };
}

function escapeIlikePattern(value: string): string {
	return value.replace(/[\\%_]/g, '\\$&');
}

export function computeAutoRebalanceQuotas(
	items: BucketQuotaSnapshot[],
	effectiveLimit: number,
): Map<string, number> {
	const result = new Map<string, number>();
	if (items.length === 0) {
		return result;
	}

	const desiredItems = items.map((item) => ({
		...item,
		quotaBytes: Math.max(Math.ceil(item.usedBytes * 1.05), ONE_GIB),
	}));

	const sumDesired = desiredItems.reduce(
		(sum, item) => sum + item.quotaBytes,
		0,
	);
	if (sumDesired <= effectiveLimit) {
		for (const item of desiredItems) {
			result.set(item.id, item.quotaBytes);
		}
		return result;
	}

	return shrinkQuotasToFit(desiredItems, effectiveLimit);
}

@Injectable()
export class AdminService {
	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(RedisService) private readonly redis: RedisService,
		@Inject(RustfsAdminService)
		private readonly rustfsAdmin: RustfsAdminService,
		@Inject(RustfsS3Service) private readonly rustfsS3: RustfsS3Service,
		@Inject(AuditLogsService)
		private readonly auditLogsService: AuditLogsService,
	) {}

	private overviewCacheKey(userId: string): string {
		return `usage:overview:${userId}`;
	}

	private jwtBlacklistKey(userId: string): string {
		return `jwt:bl:${userId}`;
	}

	async listPlans(): Promise<PlanDto[]> {
		const rows = await this.db
			.select()
			.from(plans)
			.where(eq(plans.isActive, true))
			.orderBy(asc(plans.maxStorageBytes), asc(plans.code));

		return rows.map((row) => ({
			id: row.id,
			code: row.code,
			name: row.name,
			maxStorageBytes: row.maxStorageBytes,
			maxBuckets: row.maxBuckets,
			maxAccessKeys: row.maxAccessKeys,
			maxFileSizeBytes: row.maxFileSizeBytes,
			allowVideoHls: row.allowVideoHls,
			maxVideoTranscodeBytes: row.maxVideoTranscodeBytes,
			maxVideoDurationSec: row.maxVideoDurationSec,
			isActive: row.isActive,
		}));
	}

	async getClusterSystemStats(): Promise<AdminSystemStatsDto> {
		const [rustfsHealth, redisHealthy, [tenantStats], [bucketStats]] =
			await Promise.all([
				this.rustfsAdmin.checkClusterHealth(),
				this.redis
					.ping()
					.then((res) => res === 'PONG')
					.catch(() => false),
				this.db
					.select({
						totalTenants: sql<number>`COUNT(*)::int`,
						activeTenants: sql<number>`COUNT(*) FILTER (WHERE ${users.status} = 'active')::int`,
						suspendedTenants: sql<number>`COUNT(*) FILTER (WHERE ${users.status} = 'suspended')::int`,
						pendingTenants: sql<number>`COUNT(*) FILTER (WHERE ${users.status} = 'pending')::int`,
						overQuotaTenants: sql<number>`COUNT(*) FILTER (WHERE ${users.isOverQuota} = true)::int`,
						totalEffectiveLimitBytes: sql<string>`COALESCE(SUM(COALESCE(${users.customStorageBytes}, ${plans.maxStorageBytes})), 0)::text`,
					})
					.from(users)
					.innerJoin(plans, eq(users.planId, plans.id)),
				this.db
					.select({
						totalBuckets: sql<number>`COUNT(*)::int`,
						publicBuckets: sql<number>`COUNT(*) FILTER (WHERE ${buckets.isPublicRead} = true)::int`,
						totalUsedBytes: sql<string>`COALESCE(SUM(${buckets.usedBytesCached}), 0)::text`,
						totalAllocatedQuotaBytes: sql<string>`COALESCE(SUM(${buckets.quotaBytes}), 0)::text`,
					})
					.from(buckets)
					.where(isNull(buckets.deletedAt)),
			]);

		return {
			clusterHealthy: rustfsHealth.healthy && redisHealthy,
			rustfsHealthy: rustfsHealth.healthy,
			redisHealthy,
			totalUsedBytes: Number(bucketStats?.totalUsedBytes ?? 0),
			totalAllocatedQuotaBytes: Number(
				bucketStats?.totalAllocatedQuotaBytes ?? 0,
			),
			totalEffectiveLimitBytes: Number(
				tenantStats?.totalEffectiveLimitBytes ?? 0,
			),
			totalBuckets: Number(bucketStats?.totalBuckets ?? 0),
			publicBuckets: Number(bucketStats?.publicBuckets ?? 0),
			totalTenants: Number(tenantStats?.totalTenants ?? 0),
			activeTenants: Number(tenantStats?.activeTenants ?? 0),
			suspendedTenants: Number(tenantStats?.suspendedTenants ?? 0),
			pendingTenants: Number(tenantStats?.pendingTenants ?? 0),
			overQuotaTenants: Number(tenantStats?.overQuotaTenants ?? 0),
		};
	}

	async listTenants(
		rawQuery: ListTenantsQueryInput = {},
	): Promise<PaginatedResponse<TenantSummaryDto>> {
		const parsed = listTenantsQuerySchema.safeParse(rawQuery);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}

		const { cursor, limit, search } = parsed.data;
		const conditions: SQL[] = [];

		if (cursor !== undefined) {
			const decoded = parseTenantCursor(cursor);
			const cursorCond = or(
				lt(users.createdAt, decoded.createdAt),
				and(eq(users.createdAt, decoded.createdAt), lt(users.id, decoded.id)),
			);
			if (cursorCond) {
				conditions.push(cursorCond);
			}
		}

		if (search !== undefined) {
			const pattern = `%${escapeIlikePattern(search)}%`;
			const searchCond = or(
				ilike(users.email, pattern),
				ilike(users.fullName, pattern),
				ilike(users.rustfsIamUser, pattern),
				ilike(users.bucketPrefix, pattern),
			);
			if (searchCond) {
				conditions.push(searchCond);
			}
		}

		const rows = await this.db
			.select({
				user: users,
				plan: plans,
			})
			.from(users)
			.innerJoin(plans, eq(users.planId, plans.id))
			.where(conditions.length > 0 ? and(...conditions) : undefined)
			.orderBy(desc(users.createdAt), desc(users.id))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const pageRows = hasMore ? rows.slice(0, limit) : rows;
		const lastRow = pageRows[pageRows.length - 1];

		const bucketAggByUser = new Map<
			string,
			{ usedBytes: number; allocatedQuotaBytes: number; activeBucketCount: number }
		>();

		if (pageRows.length > 0) {
			const userIds = pageRows.map((r) => r.user.id);
			const bucketAggs = await this.db
				.select({
					userId: buckets.userId,
					usedBytes: sql<string>`COALESCE(SUM(${buckets.usedBytesCached}), 0)::text`,
					allocatedQuotaBytes: sql<string>`COALESCE(SUM(${buckets.quotaBytes}), 0)::text`,
					activeBucketCount: sql<number>`COUNT(*)::int`,
				})
				.from(buckets)
				.where(and(inArray(buckets.userId, userIds), isNull(buckets.deletedAt)))
				.groupBy(buckets.userId);

			for (const agg of bucketAggs) {
				bucketAggByUser.set(agg.userId, {
					usedBytes: Number(agg.usedBytes),
					allocatedQuotaBytes: Number(agg.allocatedQuotaBytes),
					activeBucketCount: Number(agg.activeBucketCount),
				});
			}
		}

		return {
			data: pageRows.map(({ user, plan }) => {
				const agg = bucketAggByUser.get(user.id);
				return {
					id: user.id,
					email: user.email,
					fullName: user.fullName,
					role: user.role,
					status: user.status,
					planId: user.planId,
					planCode: plan.code,
					planName: plan.name,
					customStorageBytes: user.customStorageBytes,
					effectiveStorageLimitBytes:
						user.customStorageBytes ?? plan.maxStorageBytes,
					usedBytes: agg?.usedBytes ?? 0,
					allocatedQuotaBytes: agg?.allocatedQuotaBytes ?? 0,
					activeBucketCount: agg?.activeBucketCount ?? 0,
					isOverQuota: user.isOverQuota,
					rustfsIamUser: user.rustfsIamUser,
					bucketPrefix: user.bucketPrefix,
					iamProvisionedAt: user.iamProvisionedAt
						? user.iamProvisionedAt.toISOString()
						: null,
					createdAt: user.createdAt.toISOString(),
					updatedAt: user.updatedAt.toISOString(),
				};
			}),
			nextCursor:
				hasMore && lastRow
					? encodeTenantCursor(lastRow.user.createdAt, lastRow.user.id)
					: null,
		};
	}

	private async getTenantSummaryById(
		userId: string,
	): Promise<TenantSummaryDto> {
		const [row] = await this.db
			.select({
				user: users,
				plan: plans,
			})
			.from(users)
			.innerJoin(plans, eq(users.planId, plans.id))
			.where(eq(users.id, userId));

		if (!row) {
			throw new AppError('NOT_FOUND', 404, 'Tenant not found');
		}

		const [agg] = await this.db
			.select({
				usedBytes: sql<string>`COALESCE(SUM(${buckets.usedBytesCached}), 0)::text`,
				allocatedQuotaBytes: sql<string>`COALESCE(SUM(${buckets.quotaBytes}), 0)::text`,
				activeBucketCount: sql<number>`COUNT(*)::int`,
			})
			.from(buckets)
			.where(and(eq(buckets.userId, userId), isNull(buckets.deletedAt)));

		const { user, plan } = row;
		return {
			id: user.id,
			email: user.email,
			fullName: user.fullName,
			role: user.role,
			status: user.status,
			planId: user.planId,
			planCode: plan.code,
			planName: plan.name,
			customStorageBytes: user.customStorageBytes,
			effectiveStorageLimitBytes:
				user.customStorageBytes ?? plan.maxStorageBytes,
			usedBytes: Number(agg?.usedBytes ?? 0),
			allocatedQuotaBytes: Number(agg?.allocatedQuotaBytes ?? 0),
			activeBucketCount: Number(agg?.activeBucketCount ?? 0),
			isOverQuota: user.isOverQuota,
			rustfsIamUser: user.rustfsIamUser,
			bucketPrefix: user.bucketPrefix,
			iamProvisionedAt: user.iamProvisionedAt
				? user.iamProvisionedAt.toISOString()
				: null,
			createdAt: user.createdAt.toISOString(),
			updatedAt: user.updatedAt.toISOString(),
		};
	}

	async suspendTenant(
		actorUserId: string,
		targetUserId: string,
		meta?: RequestMeta,
	): Promise<TenantSummaryDto> {
		if (targetUserId === actorUserId) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Cannot suspend your own account',
			);
		}
		if (!UUID_REGEX.test(targetUserId)) {
			throw new AppError('NOT_FOUND', 404, 'Tenant not found');
		}

		return this.redis.withUserLock(targetUserId, async () => {
			const user = await this.db.query.users.findFirst({
				where: eq(users.id, targetUserId),
			});
			if (!user) {
				throw new AppError('NOT_FOUND', 404, 'Tenant not found');
			}

			const previousStatus = user.status;
			const activeBuckets = await this.db
				.select()
				.from(buckets)
				.where(and(eq(buckets.userId, user.id), isNull(buckets.deletedAt)));
			const publicBuckets = activeBuckets.filter((b) => b.isPublicRead);

			const now = new Date();

			// Layer 1: Commit DB suspension + revoke sessions + 15m Redis JWT blacklist
			await this.db.transaction(async (tx) => {
				await tx
					.update(users)
					.set({
						status: 'suspended',
						updatedAt: now,
					})
					.where(eq(users.id, user.id));

				await tx
					.update(authSessions)
					.set({ revokedAt: now })
					.where(
						and(
							eq(authSessions.userId, user.id),
							isNull(authSessions.revokedAt),
						),
					);
			});

			let iamPolicyMutated = false;
			let iamDisabled = false;
			let blacklistSet = false;
			const privatizedBuckets: string[] = [];

			try {
				await this.redis.setEx(
					this.jwtBlacklistKey(user.id),
					ADMIN_JWT_BLACKLIST_TTL_SECONDS,
					'1',
				);
				blacklistSet = true;

				// Layer 2: Attach Explicit Deny policy + disable parent IAM user (blocks IAM & child Service Accounts)
				if (user.iamProvisionedAt !== null) {
					await this.rustfsAdmin.attachUserPolicy(
						user.rustfsIamUser,
						`tenant-${user.rustfsIamUser}`,
						buildSuspendDenyPolicy(user.bucketPrefix),
					);
					iamPolicyMutated = true;
					await this.rustfsAdmin.setIamUserStatus(user.rustfsIamUser, false);
					iamDisabled = true;
				}

				// Layer 3: Strip public Bucket Policies and re-enable PublicAccessBlock on all public buckets
				for (const bucket of publicBuckets) {
					await this.rustfsS3.setPublicReadPolicy(
						bucket.rustfsBucketName,
						false,
					);
					await this.db
						.update(buckets)
						.set({
							isPublicRead: false,
							publicAccessBlock: true,
							updatedAt: new Date(),
						})
						.where(eq(buckets.id, bucket.id));
					privatizedBuckets.push(bucket.rustfsBucketName);
				}
			} catch (err) {
				// Compensating rollback to avoid split-brain between DB/Redis and RustFS
				if (previousStatus !== 'suspended') {
					if (iamDisabled) {
						await this.rustfsAdmin
							.setIamUserStatus(user.rustfsIamUser, true)
							.catch(() => undefined);
					}
					if (iamPolicyMutated) {
						await this.rustfsAdmin
							.attachUserPolicy(
								user.rustfsIamUser,
								`tenant-${user.rustfsIamUser}`,
								buildTenantIamPolicy(user.bucketPrefix),
							)
							.catch(() => undefined);
					}
					if (blacklistSet) {
						await this.redis
							.del(this.jwtBlacklistKey(user.id))
							.catch(() => undefined);
					}
					await this.db
						.update(users)
						.set({
							status: previousStatus,
							updatedAt: new Date(),
						})
						.where(eq(users.id, user.id))
						.catch(() => undefined);
				}
				await Promise.all(
					activeBuckets.map((b) =>
						this.redis
							.invalidateBucketMediaMetaCache(b.rustfsBucketName)
							.catch(() => undefined),
					),
				);
				throw err;
			}

			await this.redis.del(this.overviewCacheKey(user.id));
			await Promise.all(
				activeBuckets.map((b) =>
					this.redis.invalidateBucketMediaMetaCache(b.rustfsBucketName),
				),
			);
			await this.auditLogsService.record({
				actorUserId,
				targetUserId: user.id,
				action: 'admin.tenant_suspend',
				resourceType: 'user',
				resourceId: user.id,
				metadata: {
					rustfsIamUser: user.rustfsIamUser,
					previousStatus,
					privatizedBuckets,
				},
				ipAddress: meta?.ipAddress ?? undefined,
				userAgent: meta?.userAgent ?? undefined,
			});

			return this.getTenantSummaryById(user.id);
		});
	}

	async unsuspendTenant(
		actorUserId: string,
		targetUserId: string,
		meta?: RequestMeta,
	): Promise<TenantSummaryDto> {
		if (!UUID_REGEX.test(targetUserId)) {
			throw new AppError('NOT_FOUND', 404, 'Tenant not found');
		}

		return this.redis.withUserLock(targetUserId, async () => {
			const user = await this.db.query.users.findFirst({
				where: eq(users.id, targetUserId),
			});
			if (!user) {
				throw new AppError('NOT_FOUND', 404, 'Tenant not found');
			}

			// Restore IAM user status + tenant prefix policy BEFORE committing DB status
			if (user.iamProvisionedAt !== null) {
				await this.rustfsAdmin.setIamUserStatus(user.rustfsIamUser, true);
				await this.rustfsAdmin.attachUserPolicy(
					user.rustfsIamUser,
					`tenant-${user.rustfsIamUser}`,
					buildTenantIamPolicy(user.bucketPrefix),
				);
			}

			await this.redis.del(this.jwtBlacklistKey(user.id));

			const nextStatus = user.iamProvisionedAt !== null ? 'active' : 'pending';
			await this.db
				.update(users)
				.set({
					status: nextStatus,
					updatedAt: new Date(),
				})
				.where(eq(users.id, user.id));

			// Previously public buckets intentionally remain Private (isPublicRead = false)
			const activeBuckets = await this.db
				.select({ rustfsBucketName: buckets.rustfsBucketName })
				.from(buckets)
				.where(and(eq(buckets.userId, user.id), isNull(buckets.deletedAt)));
			await this.redis.del(this.overviewCacheKey(user.id));
			await Promise.all(
				activeBuckets.map((b) =>
					this.redis.invalidateBucketMediaMetaCache(b.rustfsBucketName),
				),
			);
			await this.auditLogsService.record({
				actorUserId,
				targetUserId: user.id,
				action: 'admin.tenant_unsuspend',
				resourceType: 'user',
				resourceId: user.id,
				metadata: {
					rustfsIamUser: user.rustfsIamUser,
					previousStatus: user.status,
					nextStatus,
				},
				ipAddress: meta?.ipAddress ?? undefined,
				userAgent: meta?.userAgent ?? undefined,
			});

			return this.getTenantSummaryById(user.id);
		});
	}

	async updateTenantQuota(
		actorUserId: string,
		targetUserId: string,
		rawInput: UpdateTenantQuotaInput,
		meta?: RequestMeta,
	): Promise<TenantSummaryDto> {
		const parsed = updateTenantQuotaSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		if (!UUID_REGEX.test(targetUserId)) {
			throw new AppError('NOT_FOUND', 404, 'Tenant not found');
		}

		const auditMeta = await this.redis.withUserLock(targetUserId, async () => {
			const existingUser = await this.db.query.users.findFirst({
				where: eq(users.id, targetUserId),
			});
			if (!existingUser) {
				throw new AppError('NOT_FOUND', 404, 'Tenant not found');
			}

			// Sync latest bucket usage from RustFS outside DB transaction
			const initialBuckets = await this.db
				.select()
				.from(buckets)
				.where(and(eq(buckets.userId, targetUserId), isNull(buckets.deletedAt)));

			const usageMap = new Map<
				string,
				{ usedBytes: number; objectCount: number }
			>();
			for (const bucket of initialBuckets) {
				const usage = await this.rustfsAdmin.getBucketUsage(
					bucket.rustfsBucketName,
				);
				usageMap.set(bucket.id, usage);
			}

			// Phase 1: Short DB FOR UPDATE transaction — compute scenario and cache usage
			const planState = await this.db.transaction(async (tx) => {
				const [lockedUser] = await tx
					.select()
					.from(users)
					.where(eq(users.id, targetUserId))
					.for('update');

				if (!lockedUser) {
					throw new AppError('NOT_FOUND', 404, 'Tenant not found');
				}

				const nextPlanId = input.planId ?? lockedUser.planId;
				const [nextPlan] = await tx
					.select()
					.from(plans)
					.where(eq(plans.id, nextPlanId));
				if (!nextPlan) {
					throw new AppError('NOT_FOUND', 404, 'Subscription plan not found');
				}
				if (
					input.planId !== undefined &&
					input.planId !== lockedUser.planId &&
					!nextPlan.isActive
				) {
					throw new AppError(
						'VALIDATION_ERROR',
						400,
						'Selected subscription plan is inactive',
					);
				}

				const nextCustomStorageBytes =
					input.customStorageBytes !== undefined
						? input.customStorageBytes
						: lockedUser.customStorageBytes;
				const newEffectiveLimit =
					nextCustomStorageBytes ?? nextPlan.maxStorageBytes;

				const activeBuckets = await tx
					.select()
					.from(buckets)
					.where(
						and(eq(buckets.userId, targetUserId), isNull(buckets.deletedAt)),
					);

				const now = new Date();
				let totalUsed = 0;
				let totalAllocated = 0;
				const bucketSnapshots: BucketQuotaSnapshot[] = [];

				for (const b of activeBuckets) {
					const freshUsage = usageMap.get(b.id) ?? {
						usedBytes: b.usedBytesCached,
						objectCount: b.objectCountCached,
					};

					totalUsed += freshUsage.usedBytes;
					totalAllocated += b.quotaBytes;
					bucketSnapshots.push({
						id: b.id,
						rustfsBucketName: b.rustfsBucketName,
						quotaBytes: b.quotaBytes,
						usedBytes: freshUsage.usedBytes,
					});

					await tx
						.update(buckets)
						.set({
							usedBytesCached: freshUsage.usedBytes,
							objectCountCached: freshUsage.objectCount,
							usageSyncedAt: now,
							updatedAt: now,
						})
						.where(eq(buckets.id, b.id));
				}

				const [derivedRow] = await tx
					.select({
						total: sql<string>`COALESCE(SUM(${mediaAssets.derivedBytes}), 0)::text`,
					})
					.from(mediaAssets)
					.where(
						and(
							eq(mediaAssets.userId, targetUserId),
							isNull(mediaAssets.deletedAt),
						),
					);
				totalUsed += Number(derivedRow?.total ?? 0);

				let nextIsOverQuota = false;
				let nextAllocatedBytes = totalAllocated;
				let scenario:
					| 'over_quota_clamp'
					| 'soft_downgrade'
					| 'auto_rebalance'
					| 'over_quota_recovery_rebalance'
					| 'upgrade_or_within_limit';
				let quotaTargets: Array<{
					bucketId: string;
					rustfsBucketName: string;
					nextBytes: number;
					restoreBytes: number;
					originalQuotaBytes: number;
				}> = [];
				let persistBucketQuotasInPhase2 = false;

				if (newEffectiveLimit < totalUsed) {
					scenario = 'over_quota_clamp';
					nextIsOverQuota = true;
					quotaTargets = bucketSnapshots.map((b) => ({
						bucketId: b.id,
						rustfsBucketName: b.rustfsBucketName,
						nextBytes: Math.max(Math.trunc(b.usedBytes), 1),
						restoreBytes: lockedUser.isOverQuota
							? Math.max(Math.trunc(b.usedBytes), 1)
							: b.quotaBytes,
						originalQuotaBytes: b.quotaBytes,
					}));
				} else if (newEffectiveLimit < totalAllocated) {
					nextIsOverQuota = false;
					if (input.autoRebalance === true || lockedUser.isOverQuota) {
						scenario =
							input.autoRebalance === true
								? 'auto_rebalance'
								: 'over_quota_recovery_rebalance';
						const shrunkMap =
							input.autoRebalance === true
								? computeAutoRebalanceQuotas(bucketSnapshots, newEffectiveLimit)
								: shrinkQuotasToFit(bucketSnapshots, newEffectiveLimit);

						quotaTargets = bucketSnapshots.map((b) => ({
							bucketId: b.id,
							rustfsBucketName: b.rustfsBucketName,
							nextBytes:
								shrunkMap.get(b.id) ?? Math.max(Math.trunc(b.usedBytes), 1),
							restoreBytes: lockedUser.isOverQuota
								? Math.max(Math.trunc(b.usedBytes), 1)
								: b.quotaBytes,
							originalQuotaBytes: b.quotaBytes,
						}));
						nextAllocatedBytes = quotaTargets.reduce(
							(sum, item) => sum + item.nextBytes,
							0,
						);

						if (scenario === 'over_quota_recovery_rebalance') {
							for (const target of quotaTargets) {
								await tx
									.update(buckets)
									.set({
										quotaBytes: target.nextBytes,
										updatedAt: now,
									})
									.where(eq(buckets.id, target.bucketId));
							}
						} else {
							persistBucketQuotasInPhase2 = true;
						}
					} else {
						scenario = 'soft_downgrade';
					}
				} else {
					scenario = 'upgrade_or_within_limit';
					nextIsOverQuota = false;
					if (lockedUser.isOverQuota) {
						quotaTargets = bucketSnapshots.map((b) => ({
							bucketId: b.id,
							rustfsBucketName: b.rustfsBucketName,
							nextBytes: b.quotaBytes,
							restoreBytes: Math.max(Math.trunc(b.usedBytes), 1),
							originalQuotaBytes: b.quotaBytes,
						}));
					}
				}

				return {
					previousPlanId: lockedUser.planId,
					nextPlanId,
					previousCustomStorageBytes: lockedUser.customStorageBytes,
					nextCustomStorageBytes,
					newEffectiveLimit,
					totalUsedBytes: totalUsed,
					previousAllocatedBytes: totalAllocated,
					nextAllocatedBytes,
					previousIsOverQuota: lockedUser.isOverQuota,
					nextIsOverQuota,
					scenario,
					quotaTargets,
					persistBucketQuotasInPhase2,
				};
			});

			// Phase 2: External RustFS quota sync outside PostgreSQL connection/transaction
			const appliedRustfsQuotas: Array<{
				rustfsBucketName: string;
				restoreBytes: number;
			}> = [];
			const rollbackRustfsQuotas = async () => {
				for (const prev of [...appliedRustfsQuotas].reverse()) {
					await this.rustfsAdmin
						.setBucketHardQuota(prev.rustfsBucketName, prev.restoreBytes)
						.catch(() => undefined);
				}
			};
			const rollbackDbRecoveryQuotas = async () => {
				if (planState.scenario !== 'over_quota_recovery_rebalance') {
					return;
				}
				const rollbackNow = new Date();
				for (const target of planState.quotaTargets) {
					await this.db
						.update(buckets)
						.set({
							quotaBytes: target.originalQuotaBytes,
							updatedAt: rollbackNow,
						})
						.where(eq(buckets.id, target.bucketId))
						.catch(() => undefined);
				}
			};

			try {
				for (const t of planState.quotaTargets) {
					await this.rustfsAdmin.setBucketHardQuota(
						t.rustfsBucketName,
						t.nextBytes,
					);
					appliedRustfsQuotas.push({
						rustfsBucketName: t.rustfsBucketName,
						restoreBytes: t.restoreBytes,
					});
				}
			} catch (err) {
				await rollbackRustfsQuotas();
				await rollbackDbRecoveryQuotas();
				throw err;
			}

			// Phase 3: Short DB FOR UPDATE commit with compensating RustFS rollback on failure
			try {
				await this.db.transaction(async (tx) => {
					const [lockedUser] = await tx
						.select()
						.from(users)
						.where(eq(users.id, targetUserId))
						.for('update');

					if (!lockedUser) {
						throw new AppError('NOT_FOUND', 404, 'Tenant not found');
					}

					const commitNow = new Date();
					if (planState.persistBucketQuotasInPhase2) {
						for (const target of planState.quotaTargets) {
							await tx
								.update(buckets)
								.set({
									quotaBytes: target.nextBytes,
									updatedAt: commitNow,
								})
								.where(eq(buckets.id, target.bucketId));
						}
					}

					await tx
						.update(users)
						.set({
							planId: planState.nextPlanId,
							customStorageBytes: planState.nextCustomStorageBytes,
							isOverQuota: planState.nextIsOverQuota,
							updatedAt: commitNow,
						})
						.where(eq(users.id, targetUserId));
				});
			} catch (dbErr) {
				await rollbackRustfsQuotas();
				await rollbackDbRecoveryQuotas();
				throw dbErr;
			}

			return {
				previousPlanId: planState.previousPlanId,
				nextPlanId: planState.nextPlanId,
				previousCustomStorageBytes: planState.previousCustomStorageBytes,
				nextCustomStorageBytes: planState.nextCustomStorageBytes,
				newEffectiveLimit: planState.newEffectiveLimit,
				totalUsedBytes: planState.totalUsedBytes,
				previousAllocatedBytes: planState.previousAllocatedBytes,
				nextAllocatedBytes: planState.nextAllocatedBytes,
				previousIsOverQuota: planState.previousIsOverQuota,
				nextIsOverQuota: planState.nextIsOverQuota,
				autoRebalance: Boolean(input.autoRebalance),
				scenario: planState.scenario,
			};
		});

		await this.redis.del(this.overviewCacheKey(targetUserId));
		await this.auditLogsService.record({
			actorUserId,
			targetUserId,
			action: 'admin.tenant_quota_update',
			resourceType: 'user',
			resourceId: targetUserId,
			metadata: auditMeta,
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return this.getTenantSummaryById(targetUserId);
	}
}
