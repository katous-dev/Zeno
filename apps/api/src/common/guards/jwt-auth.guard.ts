import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import type { AuthUser, UserRole } from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AppError } from '../errors/app.error';

export type { AuthUser };

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export interface AccessTokenPayload {
  sub: string;
  email: string;
  role: UserRole;
  bucketPrefix: string;
  iat: number;
  iatMs: number;
  exp: number;
}

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

export function signAccessToken(user: AuthUser, secret: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ACCESS_TOKEN_TTL_SECONDS;
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: user.userId,
      email: user.email,
      role: user.role,
      bucketPrefix: user.bucketPrefix,
      iat,
      iatMs: nowMs,
      exp,
    } satisfies AccessTokenPayload),
  ).toString('base64url');

  const signatureB64 = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  return `${headerB64}.${payloadB64}.${signatureB64}`;
}

export function verifyAccessToken(token: string, secret: string): AccessTokenPayload {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid access token format');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid access token format');
  }

  let header: { alg?: unknown; typ?: unknown };
  let payload: Partial<AccessTokenPayload>;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: unknown;
      typ?: unknown;
    };
    payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as Partial<AccessTokenPayload>;
  } catch {
    throw new AppError('UNAUTHORIZED', 401, 'Malformed access token');
  }

  if (header.alg !== 'HS256') {
    throw new AppError('UNAUTHORIZED', 401, 'Unsupported access token algorithm');
  }

  const expectedSig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(signatureB64, 'base64url');
  } catch {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid access token signature');
  }

  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid access token signature');
  }

  if (
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    typeof payload.email !== 'string' ||
    (payload.role !== 'user' && payload.role !== 'super_admin') ||
    typeof payload.bucketPrefix !== 'string' ||
    typeof payload.iat !== 'number' ||
    (payload.iatMs !== undefined && typeof payload.iatMs !== 'number') ||
    typeof payload.exp !== 'number'
  ) {
    throw new AppError('UNAUTHORIZED', 401, 'Invalid access token claims');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) {
    throw new AppError('TOKEN_EXPIRED', 401, 'Access token has expired');
  }

  return payload as AccessTokenPayload;
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser => {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    if (!req.user) {
      throw new AppError('UNAUTHORIZED', 401, 'Authentication required');
    }
    return req.user;
  },
);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    @Inject(ENV_CONFIG) private readonly env: EnvConfig,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError('UNAUTHORIZED', 401, 'Missing or invalid Authorization header');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppError('UNAUTHORIZED', 401, 'Missing access token');
    }

    const payload = verifyAccessToken(token, this.env.JWT_ACCESS_SECRET);
    const blValue = await this.redis.get(`jwt:bl:${payload.sub}`);
    if (blValue !== null) {
      if (blValue === '1' || blValue === 'suspended') {
        throw new AppError('UNAUTHORIZED', 401, 'Session has been revoked');
      }
      if (/^\d{13,}$/.test(blValue)) {
        const cutoffMs = Number(blValue);
        const tokenIssuedMs =
          typeof payload.iatMs === 'number' ? payload.iatMs : payload.iat * 1000;
        if (!Number.isFinite(tokenIssuedMs) || tokenIssuedMs <= cutoffMs) {
          throw new AppError('UNAUTHORIZED', 401, 'Session has been revoked');
        }
      } else {
        throw new AppError('UNAUTHORIZED', 401, 'Session has been revoked');
      }
    }

    req.user = {
      userId: payload.sub,
      email: payload.email,
      role: payload.role,
      bucketPrefix: payload.bucketPrefix,
    };

    return true;
  }
}
