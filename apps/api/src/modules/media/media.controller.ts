import {
	Body,
	Controller,
	Delete,
	Get,
	HttpCode,
	Inject,
	Param,
	Post,
	Query,
	Req,
	UseGuards,
} from '@nestjs/common';
import {
	type AuthUser,
	type CreateMediaApiKeyResponseDto,
	type MediaApiKeyDto,
	type MediaAssetDto,
	type MediaSignedUrlResponseDto,
	type MediaUploadInitResponseDto,
	type RotateMediaWebhookSecretResponseDto,
	completeMediaUploadSchema,
	createMediaApiKeySchema,
	initMediaUploadSchema,
	signMediaUrlSchema,
} from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { CurrentUser, JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
	CurrentMediaAuth,
	MediaApiKeyGuard,
	RequireMediaScopes,
} from './guards/media-api-key.guard';
import { type MediaAuthContext, MediaKeysService } from './media-keys.service';
import { MediaSigningService } from './media-signing.service';
import { MediaUploadsService } from './media-uploads.service';

@Controller('api/media')
@UseGuards(JwtAuthGuard)
export class MediaController {
	constructor(
		@Inject(MediaKeysService)
		private readonly mediaKeysService: MediaKeysService,
		@Inject(MediaUploadsService)
		private readonly mediaUploadsService: MediaUploadsService,
		@Inject(MediaSigningService)
		private readonly mediaSigningService: MediaSigningService,
	) {}

	@Get('keys')
	async listKeys(@CurrentUser() user: AuthUser): Promise<MediaApiKeyDto[]> {
		return this.mediaKeysService.listKeys(user.userId);
	}

	@Post('keys')
	async createKey(
		@CurrentUser() user: AuthUser,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<CreateMediaApiKeyResponseDto> {
		const input = createMediaApiKeySchema.parse(body);
		return this.mediaKeysService.createKey(user.userId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('keys/:keyId/rotate-webhook-secret')
	@HttpCode(200)
	async rotateWebhookSecret(
		@CurrentUser() user: AuthUser,
		@Param('keyId') keyId: string,
		@Req() req: FastifyRequest,
	): Promise<RotateMediaWebhookSecretResponseDto> {
		return this.mediaKeysService.rotateWebhookSecret(user.userId, keyId, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Delete('keys/:keyId')
	async revokeKey(
		@CurrentUser() user: AuthUser,
		@Param('keyId') keyId: string,
		@Req() req: FastifyRequest,
	): Promise<{ ok: true }> {
		return this.mediaKeysService.revokeKey(user.userId, keyId, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Get('assets')
	async listAssets(
		@CurrentUser() user: AuthUser,
		@Query('bucketId') bucketId?: string,
	): Promise<MediaAssetDto[]> {
		const normalizedBucketId =
			bucketId && bucketId.trim().length > 0 ? bucketId.trim() : undefined;
		return this.mediaUploadsService.listAssets(user.userId, normalizedBucketId);
	}

	@Post('urls/sign')
	@HttpCode(200)
	async signUrl(
		@CurrentUser() user: AuthUser,
		@Body() body: unknown,
	): Promise<MediaSignedUrlResponseDto> {
		const input = signMediaUrlSchema.parse(body);
		return this.mediaSigningService.signUrl(user.userId, null, input);
	}
}

@Controller('api/v1/media')
@UseGuards(MediaApiKeyGuard)
export class MediaV1Controller {
	constructor(
		@Inject(MediaUploadsService)
		private readonly mediaUploadsService: MediaUploadsService,
		@Inject(MediaSigningService)
		private readonly mediaSigningService: MediaSigningService,
	) {}

	@Post('uploads/init')
	@HttpCode(200)
	@RequireMediaScopes('upload')
	async initUpload(
		@CurrentMediaAuth() auth: MediaAuthContext,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<MediaUploadInitResponseDto> {
		const input = initMediaUploadSchema.parse(body);
		return this.mediaUploadsService.initUpload(
			auth.userId,
			auth.bucketId,
			input,
			{
				ipAddress: req.ip,
				userAgent: req.headers['user-agent'] ?? null,
			},
		);
	}

	@Post('uploads/:assetId/complete')
	@HttpCode(200)
	@RequireMediaScopes('upload')
	async completeUpload(
		@CurrentMediaAuth() auth: MediaAuthContext,
		@Param('assetId') assetId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<{ asset: MediaAssetDto; jobId: string | null }> {
		const input = completeMediaUploadSchema.parse(body ?? {});
		return this.mediaUploadsService.completeUpload(
			auth.userId,
			auth.bucketId,
			assetId,
			input,
			{
				ipAddress: req.ip,
				userAgent: req.headers['user-agent'] ?? null,
			},
		);
	}

	@Get('assets/:assetId')
	@RequireMediaScopes('read_jobs')
	async getAsset(
		@CurrentMediaAuth() auth: MediaAuthContext,
		@Param('assetId') assetId: string,
	): Promise<MediaAssetDto> {
		return this.mediaUploadsService.getAsset(
			auth.userId,
			auth.bucketId,
			assetId,
		);
	}

	@Post('urls/sign')
	@HttpCode(200)
	@RequireMediaScopes('sign_url')
	async signUrl(
		@CurrentMediaAuth() auth: MediaAuthContext,
		@Body() body: unknown,
	): Promise<MediaSignedUrlResponseDto> {
		const input = signMediaUrlSchema.parse(body);
		return this.mediaSigningService.signUrl(auth.userId, auth.bucketId, input);
	}
}
