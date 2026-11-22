import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BucketsModule } from '../buckets/buckets.module';
import { AccessKeysController } from './access-keys.controller';
import { AccessKeysCron } from './access-keys.cron';
import { AccessKeysService } from './access-keys.service';

@Module({
	imports: [BucketsModule],
	controllers: [AccessKeysController],
	providers: [AccessKeysService, AccessKeysCron, JwtAuthGuard],
	exports: [AccessKeysService],
})
export class AccessKeysModule {}
