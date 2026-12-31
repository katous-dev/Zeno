import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
	type AccessKeyDto,
	type CreateAccessKeyInput,
	type CreateAccessKeyResponseDto,
	type PaginatedResponse,
	createAccessKeySchema,
} from '@rustfs-cloud/shared';
import { and, count, desc, eq, gt, isNull, or } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import {
	accessKeys,
	buckets,
	plans,
	users,
} from '../../infrastructure/database/schema';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
	buildServiceAccountSessionPolicy,
	buildTenantIamPolicy,
} from '../../infrastructure/rustfs/policy-builder';
import { RustfsAdminService } from '../../infrastructure/rustfs/rustfs-admin.client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { BucketsService, type RequestMeta } from '../buckets/buckets.service';

export const ACCESS_KEY_LOCK_PROCESSING_TTL_SECONDS = 30;
export const ACCESS_KEY_LOCK_DONE_TTL_SECONDS = 60;

const UUID_REGEX =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CreateAccessKeyOptions extends RequestMeta {
	idempotencyKey?: string;
}

type AccessKeyRow = typeof accessKeys.$inferSelect;
type UserRow = typeof users.$inferSelect;

function randomHex(byteLength: number): string {
	return randomBytes(byteLength).toString('hex');
}

// RustFS 1.0.4 add-service-account requires `name` to match ^[A-Za-z][A-Za-z0-9_-]*$
function toRustfsServiceAccountName(
	displayName: string,
	accessKeyId: string,
): string {
	const slug = displayName
		.replace(/đ/g, 'd')
		.replace(/Đ/g, 'D')
		.normalize('NFKD')
		.replace(/\p{Diacritic}/gu, '')
		.replace(/[^A-Za-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	const prefixed = /^[A-Za-z]/.test(slug)
		? slug
		: `sa-${slug || accessKeyId.toLowerCase()}`;
	return prefixed.slice(0, 32);
}

function toAccessKeyDto(row: AccessKeyRow): AccessKeyDto {
	return {
		id: row.id,
		userId: row.userId,
		bucketId: row.bucketId,
		name: row.name,
		accessKeyId: row.accessKeyId,
		scope: row.scope,
		status: row.status,
		expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
		lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
		revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
		createdAt: row.createdAt.toISOString(),
	};
}

@Injectable()
export class AccessKeysService {
	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(RedisService) private readonly redis: RedisService,
		@Inject(RustfsAdminService)
		private readonly rustfsAdmin: RustfsAdminService,
		@Inject(BucketsService) private readonly bucketsService: BucketsService,
		@Inject(AuditLogsService)
		private readonly auditLogsService: AuditLogsService,
	) {}

	private idempotencyLockKey(userId: string, idemKey: string): string {
		return `lock:key:${userId}:${idemKey}`;
	}

	private generateAccessKeyId(): string {
		return `RFSK_${randomHex(16).toUpperCase()}`;
	}

	private generateSecretAccessKey(): string {
		return randomHex(20);
	}

	private assertActiveUserStatus(user: UserRow | undefined): asserts user is UserRow {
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
	}

	private async requireActiveUser(userId: string): Promise<UserRow> {
		const user = await this.db.query.users.findFirst({
			where: eq(users.id, userId),
		});
		this.assertActiveUserStatus(user);
		return user;
	}

	private async ensureUserIamProvisioned(user: UserRow): Promise<void> {
		if (user.iamProvisionedAt) {
			return;
		}
		await this.rustfsAdmin.upsertIamUser(
			user.rustfsIamUser,
			randomBytes(24).toString('hex'),
		);
		await this.rustfsAdmin.attachUserPolicy(
			user.rustfsIamUser,
			`tenant-${user.rustfsIamUser}`,
			buildTenantIamPolicy(user.bucketPrefix),
		);
		const provisionedAt = new Date();
		await this.db
			.update(users)
			.set({
				iamProvisionedAt: provisionedAt,
				updatedAt: provisionedAt,
			})
			.where(and(eq(users.id, user.id), isNull(users.iamProvisionedAt)));
	}

	async listAccessKeys(userId: string): Promise<PaginatedResponse<AccessKeyDto>> {
		await this.requireActiveUser(userId);

		const rows = await this.db
			.select()
			.from(accessKeys)
			.where(eq(accessKeys.userId, userId))
			.orderBy(desc(accessKeys.createdAt));

		return {
			data: rows.map(toAccessKeyDto),
			nextCursor: null,
		};
	}

	async createAccessKey(
		userId: string,
		rawInput: CreateAccessKeyInput,
		opts?: CreateAccessKeyOptions,
	): Promise<CreateAccessKeyResponseDto> {
		const idemKey = opts?.idempotencyKey?.trim() || undefined;
		let lockKey: string | undefined;

		if (idemKey) {
			if (idemKey.length > 128) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'Idempotency-Key must be at most 128 characters',
				);
			}
			lockKey = this.idempotencyLockKey(userId, idemKey);
			const acquired = await this.redis.setNxEx(
				lockKey,
				ACCESS_KEY_LOCK_PROCESSING_TTL_SECONDS,
				'processing',
			);
			if (!acquired) {
				throw new AppError(
					'CONFLICT',
					409,
					'Duplicate access key creation request',
				);
			}
		}

		try {
			const parsed = createAccessKeySchema.safeParse(rawInput);
			if (!parsed.success) {
				throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
					issues: parsed.error.issues,
				});
			}
			const input = parsed.data;

			const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
			if (
				expiresAt !== null &&
				(Number.isNaN(expiresAt.getTime()) ||
					expiresAt.getTime() <= Date.now())
			) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'Expiration timestamp must be in the future',
				);
			}

			if (input.bucketId) {
				const { user: bucketOwner } = await this.bucketsService.verifyOwnership(
					userId,
					input.bucketId,
				);
				this.assertActiveUserStatus(bucketOwner);
			}

			const activeUser = await this.requireActiveUser(userId);
			await this.ensureUserIamProvisioned(activeUser);

			const secretAccessKey = this.generateSecretAccessKey();
			let createdRustfsAccessKeyId: string | null = null;
			let insertedRow: AccessKeyRow;

			try {
				insertedRow = await this.db.transaction(async (tx) => {
					const [lockedUser] = await tx
						.select()
						.from(users)
						.where(eq(users.id, userId))
						.for('update');

					this.assertActiveUserStatus(lockedUser);

					const [plan] = await tx
						.select()
						.from(plans)
						.where(eq(plans.id, lockedUser.planId));
					if (!plan) {
						throw new AppError(
							'NOT_FOUND',
							404,
							'Subscription plan not found',
						);
					}

					const now = new Date();
					const [activeCountRow] = await tx
						.select({ total: count() })
						.from(accessKeys)
						.where(
							and(
								eq(accessKeys.userId, userId),
								eq(accessKeys.status, 'active'),
								or(
									isNull(accessKeys.expiresAt),
									gt(accessKeys.expiresAt, now),
								),
							),
						);

					if (Number(activeCountRow?.total ?? 0) >= plan.maxAccessKeys) {
						throw new AppError(
							'ACCESS_KEY_LIMIT_REACHED',
							403,
							`Maximum limit of ${plan.maxAccessKeys} active access keys reached`,
						);
					}

					let targetRustfsBucketName: string | undefined;
					if (input.bucketId) {
						const [activeBucket] = await tx
							.select()
							.from(buckets)
							.where(
								and(
									eq(buckets.id, input.bucketId),
									isNull(buckets.deletedAt),
								),
							);
						if (!activeBucket) {
							throw new AppError('NOT_FOUND', 404, 'Bucket not found');
						}
						if (
							activeBucket.userId !== userId ||
							!activeBucket.rustfsBucketName.startsWith(
								lockedUser.bucketPrefix,
							)
						) {
							throw new AppError(
								'FORBIDDEN',
								403,
								'Access denied to this bucket',
							);
						}
						targetRustfsBucketName = activeBucket.rustfsBucketName;
					}

					if (!lockedUser.iamProvisionedAt) {
						await this.rustfsAdmin.upsertIamUser(
							lockedUser.rustfsIamUser,
							randomBytes(24).toString('hex'),
						);
						await this.rustfsAdmin.attachUserPolicy(
							lockedUser.rustfsIamUser,
							`tenant-${lockedUser.rustfsIamUser}`,
							buildTenantIamPolicy(lockedUser.bucketPrefix),
						);
						await tx
							.update(users)
							.set({
								iamProvisionedAt: now,
								updatedAt: now,
							})
							.where(
								and(eq(users.id, lockedUser.id), isNull(users.iamProvisionedAt)),
							);
					}

					const accessKeyId = this.generateAccessKeyId();
					const policyDoc = buildServiceAccountSessionPolicy(
						lockedUser.bucketPrefix,
						input.scope,
						targetRustfsBucketName,
					);

					await this.rustfsAdmin.createServiceAccount({
						targetUser: lockedUser.rustfsIamUser,
						accessKey: accessKeyId,
						secretKey: secretAccessKey,
						policyDoc,
						...(expiresAt ? { expiresAt } : {}),
						name: toRustfsServiceAccountName(input.name, accessKeyId),
					});
					createdRustfsAccessKeyId = accessKeyId;

					const [created] = await tx
						.insert(accessKeys)
						.values({
							userId,
							bucketId: input.bucketId ?? null,
							name: input.name,
							accessKeyId,
							scope: input.scope,
							status: 'active',
							expiresAt,
						})
						.returning();

					if (!created) {
						throw new AppError(
							'INTERNAL_ERROR',
							500,
							'Failed to persist access key record',
						);
					}

					return created;
				});
			} catch (txErr) {
				if (createdRustfsAccessKeyId) {
					try {
						await this.rustfsAdmin.deleteServiceAccount(
							createdRustfsAccessKeyId,
						);
					} catch {
						// Best-effort compensating rollback; preserve original error
					}
				}
				throw txErr;
			}

			await this.bucketsService.invalidateOverviewCache(userId);
			await this.auditLogsService.record({
				actorUserId: userId,
				targetUserId: userId,
				action: 'key.create',
				resourceType: 'access_key',
				resourceId: insertedRow.id,
				metadata: {
					accessKeyId: insertedRow.accessKeyId,
					name: insertedRow.name,
					scope: insertedRow.scope,
					bucketId: insertedRow.bucketId,
					expiresAt: insertedRow.expiresAt
						? insertedRow.expiresAt.toISOString()
						: null,
				},
				ipAddress: opts?.ipAddress ?? undefined,
				userAgent: opts?.userAgent ?? undefined,
			});

			if (lockKey) {
				await this.redis.setEx(
					lockKey,
					ACCESS_KEY_LOCK_DONE_TTL_SECONDS,
					'done',
				);
			}

			return {
				key: toAccessKeyDto(insertedRow),
				secretAccessKey,
			};
		} catch (err) {
			if (lockKey) {
				await this.redis.del(lockKey).catch(() => undefined);
			}
			throw err;
		}
	}

	async revokeAccessKey(
		userId: string,
		keyId: string,
		meta?: RequestMeta,
	): Promise<{ ok: true }> {
		if (!UUID_REGEX.test(keyId)) {
			throw new AppError('NOT_FOUND', 404, 'Access key not found');
		}

		await this.requireActiveUser(userId);

		const keyRow = await this.db.query.accessKeys.findFirst({
			where: eq(accessKeys.id, keyId),
		});
		if (!keyRow) {
			throw new AppError('NOT_FOUND', 404, 'Access key not found');
		}
		if (keyRow.userId !== userId) {
			throw new AppError('FORBIDDEN', 403, 'Access denied to this access key');
		}

		await this.rustfsAdmin.deleteServiceAccount(keyRow.accessKeyId);

		await this.db
			.update(accessKeys)
			.set({
				status: 'revoked',
				revokedAt: keyRow.revokedAt ?? new Date(),
			})
			.where(eq(accessKeys.id, keyRow.id));

		await this.bucketsService.invalidateOverviewCache(userId);
		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'key.revoke',
			resourceType: 'access_key',
			resourceId: keyRow.id,
			metadata: {
				accessKeyId: keyRow.accessKeyId,
				name: keyRow.name,
				bucketId: keyRow.bucketId,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return { ok: true };
	}
}
