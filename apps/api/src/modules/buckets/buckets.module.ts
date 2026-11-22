import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BucketsUsageCron } from './buckets-usage.cron';
import { BucketsController } from './buckets.controller';
import { BucketsService } from './buckets.service';

@Module({
  controllers: [BucketsController],
  providers: [BucketsService, BucketsUsageCron, JwtAuthGuard],
  exports: [BucketsService],
})
export class BucketsModule {}
