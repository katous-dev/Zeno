import { Module } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OriginCsrfGuard } from '../../common/guards/origin-csrf.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { MailModule } from '../../infrastructure/mail/mail.module';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

@Module({
  imports: [MailModule, AuditLogsModule],
  controllers: [AuthController],
  providers: [AuthService, JwtAuthGuard, RolesGuard, OriginCsrfGuard],
  exports: [AuthService, JwtAuthGuard, RolesGuard, OriginCsrfGuard],
})
export class AuthModule {}
