import { Inject, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { RustfsS3Service } from '../../infrastructure/rustfs/rustfs-s3.client';
import { BucketsModule } from '../buckets/buckets.module';
import { InternalMediaSecretGuard } from './guards/internal-media-secret.guard';
import { MediaApiKeyGuard } from './guards/media-api-key.guard';
import { InternalMediaController } from './internal-media.controller';
import { MediaKeysService } from './media-keys.service';
import { MediaSigningService } from './media-signing.service';
import { MediaUploadsService } from './media-uploads.service';
import { MediaWebhooksService } from './media-webhooks.service';
import { MediaController, MediaV1Controller } from './media.controller';

@Module({
	imports: [BucketsModule],
	controllers: [MediaController, MediaV1Controller, InternalMediaController],
	providers: [
		MediaKeysService,
		MediaUploadsService,
		MediaSigningService,
		MediaWebhooksService,
		MediaApiKeyGuard,
		InternalMediaSecretGuard,
		JwtAuthGuard,
	],
	exports: [
		MediaKeysService,
		MediaUploadsService,
		MediaSigningService,
		MediaWebhooksService,
	],
})
export class MediaModule implements OnModuleInit {
	private readonly logger = new Logger(MediaModule.name);

	constructor(
		@Inject(ENV_CONFIG) private readonly env: EnvConfig,
		@Inject(RustfsS3Service) private readonly rustfsS3: RustfsS3Service,
	) {}

	async onModuleInit(): Promise<void> {
		if (this.env.NODE_ENV === 'test') {
			return;
		}
		try {
			await this.rustfsS3.ensureDerivedBucketExists();
		} catch (err) {
			this.logger.warn(
				`Deferred derived bucket initialization (${this.env.MEDIA_DERIVED_BUCKET}): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
}
