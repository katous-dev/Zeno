import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import {
  type AuditLogDto,
  type PaginatedResponse,
  listAuditLogsQuerySchema,
} from '@rustfs-cloud/shared';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { AuditLogsService } from './audit-logs.service';

@Controller('api/admin/audit-logs')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('super_admin')
export class AuditLogsController {
  constructor(@Inject(AuditLogsService) private readonly auditLogsService: AuditLogsService) {}

  @Get()
  async list(@Query() rawQuery: unknown): Promise<PaginatedResponse<AuditLogDto>> {
    const query = listAuditLogsQuerySchema.parse(rawQuery ?? {});
    return this.auditLogsService.list(query);
  }
}
