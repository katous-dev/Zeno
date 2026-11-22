import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { z } from 'zod';

const DEV_JWT_FALLBACK = 'dev-only-jwt-access-secret-at-least-32-chars';

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    APP_URL: z.string().url().default('http://localhost:3000'),
    DATABASE_URL: z
      .string()
      .min(1)
      .default('postgresql://rustfs_cloud:rustfs_cloud_dev@127.0.0.1:5432/rustfs_cloud'),
    REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
    RUSTFS_INTERNAL_ENDPOINT: z.string().url().default('http://localhost:9000'),
    RUSTFS_PUBLIC_ENDPOINT: z.string().url().default('http://localhost:9000'),
    RUSTFS_REGION: z.string().min(1).default('us-east-1'),
    RUSTFS_ACCESS_KEY: z.string().min(1).default('rustfsadmin'),
    RUSTFS_SECRET_KEY: z.string().min(1).default('rustfsadmin'),
    JWT_ACCESS_SECRET: z.string().min(32).default(DEV_JWT_FALLBACK),
    SUPER_ADMIN_EMAIL: z.string().trim().toLowerCase().email().default('admin@rustfs.local'),
    SUPER_ADMIN_PASSWORD: z.string().min(8).default('ChangeMe123!'),
    SUPER_ADMIN_NAME: z.string().trim().min(1).default('Super Admin'),
    MAIL_PROVIDER: z.enum(['smtp', 'resend']).default('smtp'),
    MAIL_FROM: z.string().email().default('noreply@rustfs.local'),
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().positive().default(1025),
    RESEND_API_KEY: z.string().optional().default(''),
  })
  .superRefine((val, ctx) => {
    if (val.NODE_ENV === 'production' && val.JWT_ACCESS_SECRET === DEV_JWT_FALLBACK) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_ACCESS_SECRET'],
        message: 'JWT_ACCESS_SECRET must be explicitly configured in production',
      });
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

export const ENV_CONFIG = Symbol('ENV_CONFIG');

let envFileLoaded = false;

function tryLoadDotEnv(): void {
  if (envFileLoaded || typeof process.loadEnvFile !== 'function') {
    return;
  }
  envFileLoaded = true;
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '../../.env'),
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      process.loadEnvFile(filePath);
      break;
    }
  }
}

export function loadEnv(raw?: NodeJS.ProcessEnv): EnvConfig {
  if (!raw) {
    tryLoadDotEnv();
  }
  return envSchema.parse(raw ?? process.env);
}

@Global()
@Module({
  providers: [
    {
      provide: ENV_CONFIG,
      useFactory: () => loadEnv(),
    },
  ],
  exports: [ENV_CONFIG],
})
export class ConfigModule {}
