import {
	Body,
	Controller,
	Delete,
	Get,
	Headers,
	Inject,
	Param,
	Post,
	Req,
	UseGuards,
} from '@nestjs/common';
import {
	type AccessKeyDto,
	type AuthUser,
	type CreateAccessKeyResponseDto,
	type PaginatedResponse,
	createAccessKeySchema,
} from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { CurrentUser, JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AccessKeysService } from './access-keys.service';

@Controller('api/access-keys')
@UseGuards(JwtAuthGuard)
export class AccessKeysController {
	constructor(
		@Inject(AccessKeysService)
		private readonly accessKeysService: AccessKeysService,
	) {}

	@Get()
	async list(
		@CurrentUser() user: AuthUser,
	): Promise<PaginatedResponse<AccessKeyDto>> {
		return this.accessKeysService.listAccessKeys(user.userId);
	}

	@Post()
	async create(
		@CurrentUser() user: AuthUser,
		@Body() body: unknown,
		@Headers('idempotency-key') idempotencyKey: string | undefined,
		@Req() req: FastifyRequest,
	): Promise<CreateAccessKeyResponseDto> {
		const input = createAccessKeySchema.parse(body);
		return this.accessKeysService.createAccessKey(user.userId, input, {
			idempotencyKey,
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Delete(':keyId')
	async remove(
		@CurrentUser() user: AuthUser,
		@Param('keyId') keyId: string,
		@Req() req: FastifyRequest,
	): Promise<{ ok: true }> {
		return this.accessKeysService.revokeAccessKey(user.userId, keyId, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}
}
