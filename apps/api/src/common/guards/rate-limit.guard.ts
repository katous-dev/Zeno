import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AppError } from '../errors/app.error';

export const RATE_LIMIT_KEY = 'rate_limit_rules';

export interface RateLimitRule {
  namespace: string;
  limit: number;
  windowSeconds: number;
}

export const RateLimit = (...rules: RateLimitRule[]) => SetMetadata(RATE_LIMIT_KEY, rules);

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rules = this.reflector.getAllAndOverride<RateLimitRule[] | undefined>(RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!rules || rules.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const reply = context.switchToHttp().getResponse<FastifyReply>();
    const ipKey = req.ip?.trim() || 'unknown';

    for (const rule of rules) {
      const redisKey = `rl:${rule.namespace}:${ipKey}`;
      const { count, ttlSeconds } = await this.redis.incrementRateLimit(
        redisKey,
        rule.windowSeconds,
      );
      if (count > rule.limit) {
        reply.header('Retry-After', String(Math.max(1, ttlSeconds)));
        throw new AppError(
          'RATE_LIMITED',
          429,
          'Too many requests, please try again later',
        );
      }
    }

    return true;
  }
}
