import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  type AuthUser,
  type BucketDto,
  type PaginatedResponse,
  type StorageOverviewDto,
  createBucketSchema,
  emptyBucketSchema,
  updateBucketMediaSettingsSchema,
  updateBucketPublicAccessSchema,
  updateBucketQuotaSchema,
} from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { CurrentUser, JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BucketsService } from './buckets.service';

@Controller('api/buckets')
@UseGuards(JwtAuthGuard)
export class BucketsController {
  constructor(@Inject(BucketsService) private readonly bucketsService: BucketsService) {}

  @Get()
  async list(@CurrentUser() user: AuthUser): Promise<PaginatedResponse<BucketDto>> {
    return this.bucketsService.listBuckets(user.userId);
  }

  @Get('overview')
  async overview(@CurrentUser() user: AuthUser): Promise<StorageOverviewDto> {
    return this.bucketsService.getOverview(user.userId);
  }

  @Post('sync-usage')
  @HttpCode(200)
  async syncUsage(@CurrentUser() user: AuthUser): Promise<StorageOverviewDto> {
    return this.bucketsService.triggerManualSync(user.userId);
  }

  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: FastifyRequest,
  ): Promise<BucketDto> {
    const input = createBucketSchema.parse(body);
    return this.bucketsService.createBucket(user.userId, input, {
      idempotencyKey,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }

  @Patch(':bucketId/quota')
  async updateQuota(
    @CurrentUser() user: AuthUser,
    @Param('bucketId') bucketId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<BucketDto> {
    const input = updateBucketQuotaSchema.parse(body);
    return this.bucketsService.updateBucketQuota(user.userId, bucketId, input, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }

  @Patch(':bucketId/public-access')
  async updatePublicAccess(
    @CurrentUser() user: AuthUser,
    @Param('bucketId') bucketId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<BucketDto> {
    const input = updateBucketPublicAccessSchema.parse(body);
    return this.bucketsService.updateBucketPublicAccess(user.userId, bucketId, input, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }

  @Patch(':bucketId/media-settings')
  async updateMediaSettings(
    @CurrentUser() user: AuthUser,
    @Param('bucketId') bucketId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<BucketDto> {
    const input = updateBucketMediaSettingsSchema.parse(body);
    return this.bucketsService.updateBucketMediaSettings(user.userId, bucketId, input, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }

  @Post(':bucketId/empty')
  @HttpCode(200)
  async empty(
    @CurrentUser() user: AuthUser,
    @Param('bucketId') bucketId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<{ ok: true }> {
    const input = emptyBucketSchema.parse(body);
    return this.bucketsService.emptyBucket(user.userId, bucketId, input, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }

  @Delete(':bucketId')
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('bucketId') bucketId: string,
    @Req() req: FastifyRequest,
  ): Promise<{ ok: true }> {
    return this.bucketsService.deleteBucket(user.userId, bucketId, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }
}
