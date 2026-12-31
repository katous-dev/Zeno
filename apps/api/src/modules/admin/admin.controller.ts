import {
	Body,
	Controller,
	Get,
	HttpCode,
	Inject,
	Param,
	Patch,
	Post,
	Query,
	Req,
	UseGuards,
} from '@nestjs/common';
import {
	type AdminSystemStatsDto,
	type AuthUser,
	type PaginatedResponse,
	type PlanDto,
	type TenantSummaryDto,
	listTenantsQuerySchema,
	updateTenantQuotaSchema,
} from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import {
	CurrentUser,
	JwtAuthGuard,
} from '../../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { AdminService } from './admin.service';

@Controller('api/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('super_admin')
export class AdminController {
	constructor(
		@Inject(AdminService) private readonly adminService: AdminService,
	) {}

	@Get('system')
	async getSystemStats(): Promise<AdminSystemStatsDto> {
		return this.adminService.getClusterSystemStats();
	}

	@Get('plans')
	async listPlans(): Promise<PlanDto[]> {
		return this.adminService.listPlans();
	}

	@Get('tenants')
	async listTenants(
		@Query() rawQuery: unknown,
	): Promise<PaginatedResponse<TenantSummaryDto>> {
		const query = listTenantsQuerySchema.parse(rawQuery ?? {});
		return this.adminService.listTenants(query);
	}

	@Patch('tenants/:userId/quota')
	async updateTenantQuota(
		@CurrentUser() actor: AuthUser,
		@Param('userId') userId: string,
		@Body() body: unknown,
		@Req() req: FastifyRequest,
	): Promise<TenantSummaryDto> {
		const input = updateTenantQuotaSchema.parse(body);
		return this.adminService.updateTenantQuota(actor.userId, userId, input, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('tenants/:userId/suspend')
	@HttpCode(200)
	async suspendTenant(
		@CurrentUser() actor: AuthUser,
		@Param('userId') userId: string,
		@Req() req: FastifyRequest,
	): Promise<TenantSummaryDto> {
		return this.adminService.suspendTenant(actor.userId, userId, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}

	@Post('tenants/:userId/unsuspend')
	@HttpCode(200)
	async unsuspendTenant(
		@CurrentUser() actor: AuthUser,
		@Param('userId') userId: string,
		@Req() req: FastifyRequest,
	): Promise<TenantSummaryDto> {
		return this.adminService.unsuspendTenant(actor.userId, userId, {
			ipAddress: req.ip,
			userAgent: req.headers['user-agent'] ?? null,
		});
	}
}
