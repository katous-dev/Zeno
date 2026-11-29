import {
	Body,
	Controller,
	HttpCode,
	Inject,
	Param,
	Post,
	UseGuards,
} from '@nestjs/common';
import type { MediaHlsStatus, MediaJobStatus } from '@rustfs-cloud/shared';
import { InternalMediaSecretGuard } from './guards/internal-media-secret.guard';
import { MediaUploadsService } from './media-uploads.service';

@Controller('api/internal/media')
@UseGuards(InternalMediaSecretGuard)
export class InternalMediaController {
	constructor(
		@Inject(MediaUploadsService)
		private readonly mediaUploadsService: MediaUploadsService,
	) {}

	@Post('jobs/:jobId/complete')
	@HttpCode(200)
	async completeJob(
		@Param('jobId') jobId: string,
		@Body() body: unknown,
	): Promise<{
		ok: true;
		jobStatus: MediaJobStatus;
		hlsStatus: MediaHlsStatus;
	}> {
		return this.mediaUploadsService.completeWorkerJob(jobId, body);
	}
}
