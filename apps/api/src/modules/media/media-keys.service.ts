import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
	type CreateMediaApiKeyInput,
	type CreateMediaApiKeyResponseDto,
	type MediaApiKeyDto,
	type MediaApiKeyScope,
	type RotateMediaWebhookSecretResponseDto,
	createMediaApiKeySchema,
} from '@rustfs-cloud/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { decryptSecret, encryptSecret } from '../../common/crypto/aes-gcm';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import { mediaApiKeys, users } from '../../infrastructure/database/schema';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { BucketsService, type RequestMeta } from '../buckets/buckets.service';

export const MEDIA_API_KEY_PREFIX = 'zeno_mk_';

const UUID_REGEX =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type MediaApiKeyRow = typeof mediaApiKeys.$inferSelect;
type UserRow = typeof users.$inferSelect;

export interface MediaAuthContext {
	userId: string;
	keyId: string;
	bucketId: string | null;
	scopes: MediaApiKeyScope[];
}

function hashMediaApiKey(rawKey: string): string {
	return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function toMediaApiKeyDto(row: MediaApiKeyRow): MediaApiKeyDto {
	return {
		id: row.id,
		userId: row.userId,
		bucketId: row.bucketId,
		name: row.name,
		keyPrefix: row.keyPrefix,
		scopes: row.scopes as MediaApiKeyScope[],
		status: row.status,
		lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
		createdAt: row.createdAt.toISOString(),
	};
}

@Injectable()
export class MediaKeysService {
	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(ENV_CONFIG) private readonly env: EnvConfig,
		@Inject(BucketsService) private readonly bucketsService: BucketsService,
		@Inject(AuditLogsService)
		private readonly auditLogsService: AuditLogsService,
	) {}

	private generateApiKey(): string {
		return `${MEDIA_API_KEY_PREFIX}${randomBytes(24).toString('hex')}`;
	}

	private generateWebhookSecret(): string {
		return randomBytes(32).toString('hex');
	}

	private assertActiveUserStatus(
		user: UserRow | undefined,
	): asserts user is UserRow {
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

	async listKeys(userId: string): Promise<MediaApiKeyDto[]> {
		await this.requireActiveUser(userId);

		const rows = await this.db
			.select()
			.from(mediaApiKeys)
			.where(eq(mediaApiKeys.userId, userId))
			.orderBy(desc(mediaApiKeys.createdAt));

		return rows.map(toMediaApiKeyDto);
	}

	async createKey(
		userId: string,
		rawInput: CreateMediaApiKeyInput,
		meta?: RequestMeta,
	): Promise<CreateMediaApiKeyResponseDto> {
		const parsed = createMediaApiKeySchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;

		await this.requireActiveUser(userId);

		if (input.bucketId) {
			await this.bucketsService.verifyOwnership(userId, input.bucketId);
		}

		const apiKey = this.generateApiKey();
		const keyPrefix = apiKey.slice(0, 16);
		const keyHash = hashMediaApiKey(apiKey);
		const webhookSecret = this.generateWebhookSecret();
		const webhookSecretEncrypted = encryptSecret(
			webhookSecret,
			this.env.MEDIA_SECRET_ENCRYPTION_KEY,
		);

		const [created] = await this.db
			.insert(mediaApiKeys)
			.values({
				userId,
				bucketId: input.bucketId ?? null,
				name: input.name,
				keyPrefix,
				keyHash,
				webhookSecretEncrypted,
				scopes: input.scopes,
				status: 'active',
			})
			.returning();

		if (!created) {
			throw new AppError(
				'INTERNAL_ERROR',
				500,
				'Failed to create media API key',
			);
		}

		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'media_key.create',
			resourceType: 'media_api_key',
			resourceId: created.id,
			metadata: {
				keyPrefix: created.keyPrefix,
				name: created.name,
				bucketId: created.bucketId,
				scopes: created.scopes,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return {
			key: toMediaApiKeyDto(created),
			apiKey,
			webhookSecret,
		};
	}

	async rotateWebhookSecret(
		userId: string,
		keyId: string,
		meta?: RequestMeta,
	): Promise<RotateMediaWebhookSecretResponseDto> {
		if (!UUID_REGEX.test(keyId)) {
			throw new AppError('NOT_FOUND', 404, 'Media API key not found');
		}

		await this.requireActiveUser(userId);

		const keyRow = await this.db.query.mediaApiKeys.findFirst({
			where: eq(mediaApiKeys.id, keyId),
		});
		if (!keyRow) {
			throw new AppError('NOT_FOUND', 404, 'Media API key not found');
		}
		if (keyRow.userId !== userId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Access denied to this media API key',
			);
		}
		if (keyRow.status !== 'active') {
			throw new AppError(
				'CONFLICT',
				409,
				'Cannot rotate webhook secret for a revoked media API key',
			);
		}

		const webhookSecret = this.generateWebhookSecret();
		const webhookSecretEncrypted = encryptSecret(
			webhookSecret,
			this.env.MEDIA_SECRET_ENCRYPTION_KEY,
		);

		await this.db
			.update(mediaApiKeys)
			.set({ webhookSecretEncrypted })
			.where(eq(mediaApiKeys.id, keyRow.id));

		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'media_key.rotate_webhook_secret',
			resourceType: 'media_api_key',
			resourceId: keyRow.id,
			metadata: {
				keyPrefix: keyRow.keyPrefix,
				name: keyRow.name,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return {
			keyId: keyRow.id,
			webhookSecret,
		};
	}

	async revokeKey(
		userId: string,
		keyId: string,
		meta?: RequestMeta,
	): Promise<{ ok: true }> {
		if (!UUID_REGEX.test(keyId)) {
			throw new AppError('NOT_FOUND', 404, 'Media API key not found');
		}

		await this.requireActiveUser(userId);

		const keyRow = await this.db.query.mediaApiKeys.findFirst({
			where: eq(mediaApiKeys.id, keyId),
		});
		if (!keyRow) {
			throw new AppError('NOT_FOUND', 404, 'Media API key not found');
		}
		if (keyRow.userId !== userId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Access denied to this media API key',
			);
		}

		await this.db
			.update(mediaApiKeys)
			.set({
				status: 'revoked',
				revokedAt: keyRow.revokedAt ?? new Date(),
			})
			.where(eq(mediaApiKeys.id, keyRow.id));

		await this.auditLogsService.record({
			actorUserId: userId,
			targetUserId: userId,
			action: 'media_key.revoke',
			resourceType: 'media_api_key',
			resourceId: keyRow.id,
			metadata: {
				keyPrefix: keyRow.keyPrefix,
				name: keyRow.name,
				bucketId: keyRow.bucketId,
			},
			ipAddress: meta?.ipAddress ?? undefined,
			userAgent: meta?.userAgent ?? undefined,
		});

		return { ok: true };
	}

	async authenticateApiKey(bearerToken: string): Promise<MediaAuthContext> {
		if (
			!bearerToken ||
			!bearerToken.startsWith(MEDIA_API_KEY_PREFIX) ||
			bearerToken.length <= MEDIA_API_KEY_PREFIX.length
		) {
			throw new AppError('UNAUTHORIZED', 401, 'Invalid media API key');
		}

		const keyHash = hashMediaApiKey(bearerToken);
		const [row] = await this.db
			.select({
				key: mediaApiKeys,
				user: users,
			})
			.from(mediaApiKeys)
			.innerJoin(users, eq(mediaApiKeys.userId, users.id))
			.where(eq(mediaApiKeys.keyHash, keyHash));

		if (!row) {
			throw new AppError('UNAUTHORIZED', 401, 'Invalid media API key');
		}
		if (row.key.status !== 'active') {
			throw new AppError(
				'UNAUTHORIZED',
				401,
				'Media API key has been revoked',
			);
		}

		this.assertActiveUserStatus(row.user);

		await this.db
			.update(mediaApiKeys)
			.set({ lastUsedAt: new Date() })
			.where(eq(mediaApiKeys.id, row.key.id));

		return {
			userId: row.key.userId,
			keyId: row.key.id,
			bucketId: row.key.bucketId,
			scopes: row.key.scopes as MediaApiKeyScope[],
		};
	}

	async getActiveWebhookSigningSecret(
		userId: string,
		bucketId: string,
	): Promise<string | null> {
		const activeKeys = await this.db
			.select()
			.from(mediaApiKeys)
			.where(
				and(
					eq(mediaApiKeys.userId, userId),
					eq(mediaApiKeys.status, 'active'),
				),
			)
			.orderBy(
				sql`${mediaApiKeys.lastUsedAt} DESC NULLS LAST`,
				desc(mediaApiKeys.createdAt),
			);

		const matchedKey =
			activeKeys.find((k) => k.bucketId === bucketId) ??
			activeKeys.find((k) => k.bucketId === null);

		if (!matchedKey) {
			return null;
		}

		return decryptSecret(
			matchedKey.webhookSecretEncrypted,
			this.env.MEDIA_SECRET_ENCRYPTION_KEY,
		);
	}
}
