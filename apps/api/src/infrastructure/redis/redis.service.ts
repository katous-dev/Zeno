import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';

export interface RateLimitCounterResult {
  count: number;
  ttlSeconds: number;
}

const RATE_LIMIT_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("TTL", KEYS[1])
return {count, ttl}
`;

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

  async onModuleDestroy(): Promise<void> {
    if (this.client.status !== 'end') {
      await this.client.quit();
    }
  }
}
