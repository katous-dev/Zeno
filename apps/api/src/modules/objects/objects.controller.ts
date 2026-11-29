import {
	Body,
	Controller,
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
	type InitMultipartResponseDto,
	type ListObjectsResponseDto,
	type PresignUrlResponseDto,
	type SignPartResponseDto,
	abortMultipartSchema,
	completeMediaUploadSchema,
	completeMultipartSchema,
	createFolderSchema,
	deleteObjectsSchema,
	initMultipartSchema,
	listObjectsQuerySchema,
	presignGetSchema,
	presignPutSchema,
	signPartSchema,
	triggerTranscodeSchema,
} from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { CurrentUser, JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ObjectsService } from './objects.service';

@Controller('api/buckets/:bucketId/objects')
@UseGuards(JwtAuthGuard)
export class ObjectsController {
	constructor(
		@Inject(ObjectsService) private readonly objectsService: ObjectsService,
	) {}

	@Get()
	async list(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Query() rawQuery: unknown,
	): Promise<ListObjectsResponseDto> {
		const query = listObjectsQuerySchema.parse(rawQuery ?? {});
		return this.objectsService.listObjects(user.userId, bucketId, query);
	}

	@Post('folders')
	async createFolder(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<{ ok: true; prefix: string }> {
		const input = createFolderSchema.parse(body);
		return this.objectsService.createFolder(user.userId, bucketId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('delete')
	@HttpCode(200)
	async deleteObjects(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<{ ok: true; deletedCount: number }> {
		const input = deleteObjectsSchema.parse(body);
		return this.objectsService.deleteObjects(user.userId, bucketId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('presign-put')
	@HttpCode(200)
	async presignPut(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<PresignUrlResponseDto> {
		const input = presignPutSchema.parse(body);
		return this.objectsService.presignPut(user.userId, bucketId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('presign-get')
	@HttpCode(200)
	async presignGet(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
	): Promise<PresignUrlResponseDto> {
		const input = presignGetSchema.parse(body);
		return this.objectsService.presignGet(user.userId, bucketId, input);
	}

	@Post('multipart/init')
	@HttpCode(200)
	async initMultipart(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
	): Promise<InitMultipartResponseDto> {
		const input = initMultipartSchema.parse(body);
		return this.objectsService.initMultipart(user.userId, bucketId, input);
	}

	@Post('multipart/sign-part')
	@HttpCode(200)
	async signMultipartPart(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
	): Promise<SignPartResponseDto> {
		const input = signPartSchema.parse(body);
		return this.objectsService.signMultipartPart(user.userId, bucketId, input);
	}

	@Post('multipart/complete')
	@HttpCode(200)
	async completeMultipart(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<{
		ok: true;
		key: string;
		etag: string | null;
		assetId: string | null;
		jobId: string | null;
	}> {
		const input = completeMultipartSchema.parse(body);
		return this.objectsService.completeMultipart(user.userId, bucketId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('multipart/abort')
	@HttpCode(200)
	async abortMultipart(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
	): Promise<{ ok: true }> {
		const input = abortMultipartSchema.parse(body);
		return this.objectsService.abortMultipart(user.userId, bucketId, input);
	}

	@Post('complete-put')
	@HttpCode(200)
	async completePut(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<{
		ok: true;
		key: string;
		sizeBytes: number;
		etag: string | null;
		assetId: string | null;
		jobId: string | null;
	}> {
		const input = completeMediaUploadSchema.parse(body);
		return this.objectsService.completePut(user.userId, bucketId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('transcode')
	@HttpCode(200)
	async triggerManualTranscode(
		@CurrentUser() user: AuthUser,
		@Param('bucketId') bucketId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<{ ok: true; assetId: string; jobId: string | null }> {
		const input = triggerTranscodeSchema.parse(body);
		return this.objectsService.triggerManualTranscode(
			user.userId,
			bucketId,
			input,
			{
				ipAddress: req.ip,
				userAgent: req.headers['user-agent'] ?? null,
			},
		);
	}
}
