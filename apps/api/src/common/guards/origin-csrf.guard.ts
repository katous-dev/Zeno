import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { AppError } from '../errors/app.error';

@Injectable()
export class OriginCsrfGuard implements CanActivate {
  private readonly allowedOrigin: string;

  constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
    this.allowedOrigin = env.APP_URL.replace(/\/+$/, '');
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const origin = req.headers.origin;

    if (typeof origin !== 'string' || origin !== this.allowedOrigin) {
      throw new AppError('CSRF_ORIGIN_MISMATCH', 403, 'CSRF origin mismatch');
    }

    return true;
  }
}
