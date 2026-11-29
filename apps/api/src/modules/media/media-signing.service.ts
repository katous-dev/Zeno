import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
	type ImageTransformOps,
	type MediaSignedUrlResponseDto,
	type SignMediaUrlInput,
	buildImageSignMessage,
	buildVideoHlsSignMessage,
	signMediaUrlSchema,
} from '@rustfs-cloud/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import {
	DRIZZLE_DB,
	type DrizzleDb,
} from '../../infrastructure/database/database.module';
import { mediaAssets, users } from '../../infrastructure/database/schema';
import { BucketsService } from '../buckets/buckets.service';

function encodeTransformOps(ops?: ImageTransformOps): string {
	const normalized: Record<string, number | string> = {};
	if (ops?.w !== undefined) {
		normalized.w = ops.w;
	}
	if (ops?.h !== undefined) {
		normalized.h = ops.h;
	}
	if (ops?.fit !== undefined) {
		normalized.fit = ops.fit;
	}
	if (ops?.q !== undefined) {
		normalized.q = ops.q;
	}
	if (ops?.f !== undefined) {
		normalized.f = ops.f;
	}
	return Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url');
}

function signCdnMessage(secret: string, canonicalMessage: string): string {
	return createHmac('sha256', secret)
		.update(canonicalMessage, 'utf8')
		.digest('base64url')
		.replace(/=+$/, '');
}

@Injectable()
export class MediaSigningService {
	private readonly cdnBaseUrl: string;

	constructor(
		@Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
		@Inject(ENV_CONFIG) private readonly env: EnvConfig,
		@Inject(BucketsService) private readonly bucketsService: BucketsService,
	) {
		this.cdnBaseUrl = env.CDN_PUBLIC_ENDPOINT.replace(/\/+$/, '');
	}

	async signUrl(
		userId: string,
		bucketScopeId: string | null,
		rawInput: SignMediaUrlInput,
	): Promise<MediaSignedUrlResponseDto> {
		const parsed = signMediaUrlSchema.safeParse(rawInput);
		if (!parsed.success) {
			throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', {
				issues: parsed.error.issues,
			});
		}
		const input = parsed.data;
		const exp = Math.floor(Date.now() / 1000) + input.expiresInSec;
		const expiresAt = new Date(exp * 1000).toISOString();

		if ('assetId' in input) {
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

			const asset = await this.db.query.mediaAssets.findFirst({
				where: and(
					eq(mediaAssets.id, input.assetId),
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
			if (asset.kind !== 'video') {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'HLS signing is only supported for video assets',
				);
			}

			const canonical = buildVideoHlsSignMessage(exp, asset.id);
			const sig = signCdnMessage(this.env.MEDIA_CDN_HMAC_SECRET, canonical);

			return {
				url: `${this.cdnBaseUrl}/vs/${sig}/${exp}/${asset.id}/hls/master.m3u8`,
				expiresAt,
				expiresInSec: input.expiresInSec,
			};
		}

		if (bucketScopeId !== null && input.bucketId !== bucketScopeId) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Media API key is scoped to a different bucket',
			);
		}

		const { bucket } = await this.bucketsService.verifyOwnership(
			userId,
			input.bucketId,
		);
		const opsB64 = encodeTransformOps(input.ops);
		const canonical = buildImageSignMessage(
			exp,
			opsB64,
			bucket.rustfsBucketName,
			input.key,
		);
		const sig = signCdnMessage(this.env.MEDIA_CDN_HMAC_SECRET, canonical);
		const encodedKey = input.key.split('/').map(encodeURIComponent).join('/');

		return {
			url: `${this.cdnBaseUrl}/s/${sig}/${exp}/${opsB64}/${bucket.rustfsBucketName}/${encodedKey}`,
			expiresAt,
			expiresInSec: input.expiresInSec,
		};
	}
}
