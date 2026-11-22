import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { UserRole } from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { AppError } from '../errors/app.error';

export const ROLES_KEY = 'roles';

export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest<FastifyRequest>();
    if (!req.user) {
      throw new AppError('UNAUTHORIZED', 401, 'Authentication required');
    }

    if (!requiredRoles.includes(req.user.role)) {
      throw new AppError('FORBIDDEN', 403, 'Insufficient permissions');
    }

    return true;
  }
}
