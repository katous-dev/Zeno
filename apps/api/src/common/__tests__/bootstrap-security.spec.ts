import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
  BadRequestException,
  Controller,
  Get,
  InternalServerErrorException,
  Post,
  Req,
} from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError, z } from 'zod';
import { AppModule } from '../../app.module';
import { loadEnv } from '../../config/env';
import { PG_POOL } from '../../infrastructure/database/database.module';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { buildFastifyAdapter, configureFastifyApp } from '../../main';
import { AppError } from '../errors/app.error';
import { GlobalExceptionFilter } from '../filters/global-exception.filter';

@Controller('api/test')
class SecurityTestController {
  @Post('redact')
  logSensitive(@Req() req: FastifyRequest) {
    req.log.info(
      {
        payload: {
          password: 'PlainPassword123!',
          passwordHash: '$argon2id$v=19$supersecret',
          secretKey: 'RFSK_SECRET_VALUE',
          refreshToken: 'raw-refresh-token-value',
        },
      },
      'sensitive test event',
    );
    return { ok: true };
  }

  @Get('app-error')
  throwAppError() {
    throw new AppError('BUCKET_NOT_EMPTY', 409, 'Bucket still has objects', { count: 3 });
  }

  @Get('zod-error')
  throwZodError() {
    z.object({ quotaBytes: z.number().positive() }).parse({ quotaBytes: -5 });
  }

  @Get('http-error')
  throwHttpError() {
    throw new BadRequestException('Invalid parameter');
  }

  @Get('http-500-error')
  throwHttp500Error() {
    throw new InternalServerErrorException('sensitive db host 10.0.1.9');
  }

  @Get('auth-domain-error')
  throwAuthDomainError() {
    throw Object.assign(new Error('Refresh token reuse detected'), {
      code: 'TOKEN_REUSE_DETECTED' as const,
    });
  }

  @Get('unknown-error')
  throwUnknownError() {
    throw new Error('pg internal connection detail leaked');
  }

  @Get('client-ip')
  getClientIp(@Req() req: FastifyRequest) {
    return { ip: req.ip };
  }
}

describe('Fastify Pino redaction, GlobalExceptionFilter & RedisService', () => {
  let app: NestFastifyApplication;
  let logBuffer = '';
  let redis: RedisService;

  beforeAll(async () => {
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => {
      logBuffer += chunk.toString('utf8');
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [SecurityTestController],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(buildFastifyAdapter(stream));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    redis = new RedisService(loadEnv());
  });

  afterAll(async () => {
    if (redis) {
      await redis.onModuleDestroy();
    }
    if (app) {
      await app.close();
    }
  });

  it('redacts authorization, cookie, password, passwordHash, secretKey, and refreshToken in Pino logs', async () => {
    logBuffer = '';
    const res = await app.inject({
      method: 'POST',
      url: '/api/test/redact',
      headers: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret',
        cookie: 'refresh_token=super-secret-cookie-token',
      },
      payload: {},
    });

    expect(res.statusCode).toBe(201);
    expect(logBuffer).toContain('[Redacted]');
    expect(logBuffer).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret');
    expect(logBuffer).not.toContain('super-secret-cookie-token');
    expect(logBuffer).not.toContain('PlainPassword123!');
    expect(logBuffer).not.toContain('$argon2id$v=19$supersecret');
    expect(logBuffer).not.toContain('RFSK_SECRET_VALUE');
    expect(logBuffer).not.toContain('raw-refresh-token-value');
  });

  it('resolves req.ip from X-Forwarded-For when arriving via loopback or private Docker proxy', async () => {
    const loopbackProxyRes = await app.inject({
      method: 'GET',
      url: '/api/test/client-ip',
      remoteAddress: '127.0.0.1',
      headers: {
        'x-forwarded-for': '198.51.100.42',
      },
    });
    expect(loopbackProxyRes.statusCode).toBe(200);
    expect(loopbackProxyRes.json()).toEqual({ ip: '198.51.100.42' });

    const dockerBridgeProxyRes = await app.inject({
      method: 'GET',
      url: '/api/test/client-ip',
      remoteAddress: '172.18.0.5',
      headers: {
        'x-forwarded-for': '203.0.113.77, 172.18.0.5',
      },
    });
    expect(dockerBridgeProxyRes.statusCode).toBe(200);
    expect(dockerBridgeProxyRes.json()).toEqual({ ip: '203.0.113.77' });

    // Untrusted public peer cannot spoof X-Forwarded-For
    const untrustedPeerRes = await app.inject({
      method: 'GET',
      url: '/api/test/client-ip',
      remoteAddress: '203.0.113.99',
      headers: {
        'x-forwarded-for': '198.51.100.1',
      },
    });
    expect(untrustedPeerRes.statusCode).toBe(200);
    expect(untrustedPeerRes.json()).toEqual({ ip: '203.0.113.99' });
  });

  it('maps AppError, ZodError, HttpException, and unknown Error to ApiErrorResponse without leaking internals', async () => {
    const appErrRes = await app.inject({ method: 'GET', url: '/api/test/app-error' });
    expect(appErrRes.statusCode).toBe(409);
    expect(appErrRes.json()).toEqual({
      error: {
        code: 'BUCKET_NOT_EMPTY',
        message: 'Bucket still has objects',
        details: { count: 3 },
      },
    });

    const zodErrRes = await app.inject({ method: 'GET', url: '/api/test/zod-error' });
    expect(zodErrRes.statusCode).toBe(400);
    expect(zodErrRes.json().error.code).toBe('VALIDATION_ERROR');

    const httpErrRes = await app.inject({ method: 'GET', url: '/api/test/http-error' });
    expect(httpErrRes.statusCode).toBe(400);
    expect(httpErrRes.json()).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid parameter',
      },
    });

    const authDomainRes = await app.inject({ method: 'GET', url: '/api/test/auth-domain-error' });
    expect(authDomainRes.statusCode).toBe(401);
    expect(authDomainRes.json()).toEqual({
      error: {
        code: 'TOKEN_REUSE_DETECTED',
        message: 'Refresh token reuse detected',
      },
    });

    logBuffer = '';
    const http500Res = await app.inject({ method: 'GET', url: '/api/test/http-500-error' });
    expect(http500Res.statusCode).toBe(500);
    expect(http500Res.json()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
    expect(JSON.stringify(http500Res.json())).not.toContain('10.0.1.9');
    expect(logBuffer).toContain('"level":50');

    const unknownRes = await app.inject({ method: 'GET', url: '/api/test/unknown-error' });
    expect(unknownRes.statusCode).toBe(500);
    expect(unknownRes.json()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
    expect(JSON.stringify(unknownRes.json())).not.toContain('pg internal');
  });

  it('executes RedisService setEx, get, setNxEx, eval, and del cleanly', async () => {
    const key = `test:task2:${randomBytes(4).toString('hex')}`;
    await redis.setEx(key, 30, 'v1');
    expect(await redis.get(key)).toBe('v1');

    const lockKey = `${key}:lock`;
    expect(await redis.setNxEx(lockKey, 30, 'processing')).toBe(true);
    expect(await redis.setNxEx(lockKey, 30, 'processing')).toBe(false);

    const luaRes = await redis.eval('return redis.call("GET", KEYS[1])', 1, key);
    expect(luaRes).toBe('v1');

    await redis.del(key, lockKey);
    expect(await redis.get(key)).toBeNull();

    const rlKey = `test:rl:${randomBytes(4).toString('hex')}`;
    const first = await redis.incrementRateLimit(rlKey, 30);
    const second = await redis.incrementRateLimit(rlKey, 30);
    expect(first.count).toBe(1);
    expect(first.ttlSeconds).toBeGreaterThan(0);
    expect(first.ttlSeconds).toBeLessThanOrEqual(30);
    expect(second.count).toBe(2);
    await redis.del(rlKey);

    // Verify withUserLock serialization, owner-safe release, and 409 timeout
    const lockUserId = `user-${randomBytes(4).toString('hex')}`;
    const timeline: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((res) => {
      releaseFirst = res;
    });

    const task1 = redis.withUserLock(lockUserId, async () => {
      timeline.push('t1-start');
      releaseFirst();
      await new Promise((r) => setTimeout(r, 80));
      timeline.push('t1-end');
      return 'one';
    });

    await firstEntered;
    const task2 = redis.withUserLock(lockUserId, async () => {
      timeline.push('t2-start');
      timeline.push('t2-end');
      return 'two';
    });

    const [r1, r2] = await Promise.all([task1, task2]);
    expect([r1, r2]).toEqual(['one', 'two']);
    expect(timeline).toEqual(['t1-start', 't1-end', 't2-start', 't2-end']);

    // Wait timeout throws 409 CONFLICT
    const holdKey = `lock:tenant:${lockUserId}`;
    await redis.setEx(holdKey, 10, 'other-owner-token');
    await expect(
      redis.withUserLock(lockUserId, async () => 'never', { waitTimeoutMs: 120 }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      status: 409,
    });
    expect(await redis.get(holdKey)).toBe('other-owner-token');
    await redis.del(holdKey);
  });

  it('boots AppModule with DatabaseModule and RedisModule, enables PATCH/DELETE CORS preflight, and cleanly closes pools on shutdown', async () => {
    const fullModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const fullApp = fullModule.createNestApplication<NestFastifyApplication>(buildFastifyAdapter());
    const env = loadEnv();
    await configureFastifyApp(fullApp, env);
    await fullApp.init();
    await fullApp.getHttpAdapter().getInstance().ready();

    const pool = fullModule.get<Pool>(PG_POOL);
    expect(pool.listenerCount('error')).toBeGreaterThan(0);
    expect(() => pool.emit('error', new Error('idle client disconnected'))).not.toThrow();

    const healthRes = await fullApp.inject({ method: 'GET', url: '/api/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toEqual({ status: 'ok' });

    const preflightRes = await fullApp.inject({
      method: 'OPTIONS',
      url: '/api/buckets/test-id/public-access',
      headers: {
        origin: env.APP_URL,
        'access-control-request-method': 'PATCH',
        'access-control-request-headers': 'content-type,authorization',
      },
    });
    expect(preflightRes.statusCode).toBe(204);
    expect(preflightRes.headers['access-control-allow-origin']).toBe(env.APP_URL);
    expect(preflightRes.headers['access-control-allow-methods']).toContain('PATCH');
    expect(preflightRes.headers['access-control-allow-methods']).toContain('DELETE');

    await fullApp.close();
  });

  it('rejects dev default and .env.prod.example placeholder secrets in production env validation', () => {
    let caught: unknown;
    try {
      loadEnv({ NODE_ENV: 'production' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ZodError);
    const issuePaths = (caught as ZodError).issues.map((i) => i.path.join('.'));
    expect(issuePaths).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'JWT_ACCESS_SECRET',
        'SUPER_ADMIN_PASSWORD',
        'RUSTFS_SECRET_KEY',
      ]),
    );

    let prodPlaceholderCaught: unknown;
    try {
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://rustfs_cloud:replace-with-strong-postgres-password@postgres:5432/rustfs_cloud',
        JWT_ACCESS_SECRET: 'replace-with-at-least-32-character-production-jwt-secret',
        SUPER_ADMIN_PASSWORD: 'ReplaceWithStrongAdminPass2026!',
        RUSTFS_SECRET_KEY: 'replace-with-strong-rustfs-admin-secret-key',
      });
    } catch (err) {
      prodPlaceholderCaught = err;
    }
    expect(prodPlaceholderCaught).toBeInstanceOf(ZodError);
    const prodPlaceholderPaths = (prodPlaceholderCaught as ZodError).issues.map((i) =>
      i.path.join('.'),
    );
    expect(prodPlaceholderPaths).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'JWT_ACCESS_SECRET',
        'SUPER_ADMIN_PASSWORD',
        'RUSTFS_SECRET_KEY',
      ]),
    );

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://rustfs_cloud:StrongProdDbPass!99@postgres:5432/rustfs_cloud',
        JWT_ACCESS_SECRET: 'replace-with-at-least-32-char-random-secret-key',
        SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
        RUSTFS_SECRET_KEY: 'prod-rustfs-secret-key',
      }),
    ).toThrow(ZodError);

    const validProd = loadEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://rustfs_cloud:StrongProdDbPass!99@postgres:5432/rustfs_cloud',
      JWT_ACCESS_SECRET: 'prod-jwt-secret-key-with-at-least-32-characters',
      SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
      RUSTFS_SECRET_KEY: 'prod-rustfs-secret-key',
      MEDIA_SECRET_ENCRYPTION_KEY: 'prod-media-secret-encryption-key-32-chars-min',
      MEDIA_CDN_HMAC_SECRET: 'prod-media-cdn-hmac-secret-32-chars-minimum',
      MEDIA_INTERNAL_WEBHOOK_SECRET: 'prod-media-internal-webhook-secret-32-chars',
    });
    expect(validProd.NODE_ENV).toBe('production');
  });
});
