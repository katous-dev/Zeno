import { Controller, Get, Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigModule } from './config/env';
import { DatabaseModule } from './infrastructure/database/database.module';
import { MailModule } from './infrastructure/mail/mail.module';
import { RedisModule } from './infrastructure/redis/redis.module';
import { RustfsModule } from './infrastructure/rustfs/rustfs.module';
import { AccessKeysModule } from './modules/access-keys/access-keys.module';
import { AdminModule } from './modules/admin/admin.module';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { AuthModule } from './modules/auth/auth.module';
import { BucketsModule } from './modules/buckets/buckets.module';
import { MediaModule } from './modules/media/media.module';
import { ObjectsModule } from './modules/objects/objects.module';

@Controller('api/health')
export class HealthController {
	@Get()
	check() {
		return { status: 'ok' };
	}
}

@Module({
	imports: [
		ScheduleModule.forRoot(),
		ConfigModule,
		DatabaseModule,
		RedisModule,
		RustfsModule,
		MailModule,
		AuditLogsModule,
		AuthModule,
		BucketsModule,
		ObjectsModule,
		AccessKeysModule,
		AdminModule,
		MediaModule,
	],
	controllers: [HealthController],
})
export class AppModule {}
