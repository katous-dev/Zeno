import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from './config/env';
import { DatabaseModule } from './infrastructure/database/database.module';
import { MailModule } from './infrastructure/mail/mail.module';
import { RedisModule } from './infrastructure/redis/redis.module';
import { RustfsModule } from './infrastructure/rustfs/rustfs.module';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { AuthModule } from './modules/auth/auth.module';

@Controller('api/health')
export class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    RedisModule,
    RustfsModule,
    MailModule,
    AuditLogsModule,
    AuthModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
