import { randomBytes } from 'node:crypto';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';

export interface RateLimitCounterResult {
  count: number;
  ttlSeconds: number;
}

export interface UserLockOptions {
  ttlSeconds?: number;
  waitTimeoutMs?: number;
}

const RATE_LIMIT_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("TTL", KEYS[1])
return {count, ttl}
`;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function bucketMediaMetaCacheKey(bucketName: string): string {
  return `media:meta:bucket:${bucketName}`;
}

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly client: Redis;

  constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
    this.client = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async setEx(key: string, ttlSeconds: number, value: string): Promise<void> {
    await this.client.set(key, value, 'EX', ttlSeconds);
  }

  async setNxEx(key: string, ttlSeconds: number, value: string): Promise<boolean> {
    const result = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) {
      return 0;
    }
    return this.client.del(...keys);
  }

  async eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> {
    return this.client.eval(script, numKeys, ...args);
  }

  async ping(): Promise<string> {
    return this.client.ping();
  }

  async lpushAndTrim(listKey: string, value: string, maxLen = 1000): Promise<void> {
    const safeMaxLen = Math.max(1, Math.floor(maxLen));
    const pipeline = this.client.pipeline();
    pipeline.lpush(listKey, value);
    pipeline.ltrim(listKey, 0, safeMaxLen - 1);
    const results = await pipeline.exec();
    for (const [err] of results ?? []) {
      if (err) {
        throw err;
      }
    }
  }

  async setBucketMediaMetaCache(
    bucketName: string,
    payload: string,
    ttlSeconds = 30,
  ): Promise<void> {
    const safeTtlSeconds = Math.max(1, Math.floor(ttlSeconds));
    await this.setEx(bucketMediaMetaCacheKey(bucketName), safeTtlSeconds, payload);
  }

  async invalidateBucketMediaMetaCache(bucketName: string): Promise<void> {
    await this.del(bucketMediaMetaCacheKey(bucketName));
  }

  async incrementRateLimit(key: string, windowSeconds: number): Promise<RateLimitCounterResult> {
    const raw = (await this.client.eval(RATE_LIMIT_LUA, 1, key, windowSeconds)) as [
      number | string,
      number | string,
    ];
    const count = Number(raw?.[0] ?? 1);
    const rawTtl = Number(raw?.[1] ?? windowSeconds);
    return {
      count: Number.isFinite(count) ? count : 1,
      ttlSeconds: Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : windowSeconds,
    };
  }

  async withUserLock<T>(
    userId: string,
    task: () => Promise<T>,
    opts: UserLockOptions = {},
  ): Promise<T> {
    const ttlSeconds = Math.max(1, opts.ttlSeconds ?? 30);
    const waitTimeoutMs = Math.max(1, opts.waitTimeoutMs ?? 15_000);
    const lockKey = `lock:tenant:${userId}`;
    const ownerToken = randomBytes(16).toString('hex');
    const deadline = Date.now() + waitTimeoutMs;
    let backoffMs = 50;

    let acquired = await this.setNxEx(lockKey, ttlSeconds, ownerToken);
    while (!acquired) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new AppError(
          'CONFLICT',
          409,
          'Another account storage operation is currently in progress',
        );
      }
      const jitterMs = Math.floor(Math.random() * 40);
      const waitMs = Math.min(remainingMs, backoffMs + jitterMs);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      backoffMs = Math.min(200, backoffMs * 2);
      acquired = await this.setNxEx(lockKey, ttlSeconds, ownerToken);
    }

    try {
      return await task();
    } finally {
      await this.client.eval(RELEASE_LOCK_LUA, 1, lockKey, ownerToken).catch(() => undefined);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client.status !== 'end') {
      await this.client.quit();
    }
  }
}
