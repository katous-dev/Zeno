import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { HousekeepingCron } from './housekeeping.cron';

@Module({
	controllers: [AdminController],
	providers: [AdminService, HousekeepingCron, JwtAuthGuard, RolesGuard],
	exports: [AdminService, HousekeepingCron],
})
export class AdminModule {}
