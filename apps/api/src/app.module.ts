import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from './config/env';
import { DatabaseModule } from './infrastructure/database/database.module';
import { RedisModule } from './infrastructure/redis/redis.module';
import { RustfsModule } from './infrastructure/rustfs/rustfs.module';

@Controller('api/health')
export class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}

@Module({
  imports: [ConfigModule, DatabaseModule, RedisModule, RustfsModule],
  controllers: [HealthController],
})
export class AppModule {}
