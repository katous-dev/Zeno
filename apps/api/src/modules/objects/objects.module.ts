import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BucketsModule } from '../buckets/buckets.module';
import { ObjectsController } from './objects.controller';
import { ObjectsService } from './objects.service';

@Module({
	imports: [BucketsModule],
	controllers: [ObjectsController],
	providers: [ObjectsService, JwtAuthGuard],
	exports: [ObjectsService],
})
export class ObjectsModule {}
