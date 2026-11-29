import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { z } from 'zod';

const DEV_JWT_FALLBACK = 'dev-only-jwt-access-secret-at-least-32-chars';
const DEV_SUPER_ADMIN_PASSWORD = 'ChangeMe123!';
const DEV_RUSTFS_SECRET_KEY = 'rustfsadmin';
const DEV_MEDIA_SECRET_ENCRYPTION_KEY = 'dev-only-media-secret-encryption-key-32c';
const DEV_MEDIA_CDN_HMAC_SECRET = 'dev-only-media-cdn-hmac-secret-32chars';
const DEV_MEDIA_INTERNAL_WEBHOOK_SECRET = 'dev-only-media-internal-webhook-32c';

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
    RUSTFS_SECRET_KEY: z.string().min(1).default(DEV_RUSTFS_SECRET_KEY),
    JWT_ACCESS_SECRET: z.string().min(32).default(DEV_JWT_FALLBACK),
    SUPER_ADMIN_EMAIL: z.string().trim().toLowerCase().email().default('admin@rustfs.local'),
    SUPER_ADMIN_PASSWORD: z.string().min(8).default(DEV_SUPER_ADMIN_PASSWORD),
    SUPER_ADMIN_NAME: z.string().trim().min(1).default('Super Admin'),
    MAIL_PROVIDER: z.enum(['smtp', 'resend']).default('smtp'),
    MAIL_FROM: z.string().email().default('noreply@rustfs.local'),
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().positive().default(1025),
    RESEND_API_KEY: z.string().optional().default(''),
    CDN_PUBLIC_ENDPOINT: z.string().url().default('http://localhost:8080'),
    MEDIA_DERIVED_BUCKET: z.string().min(3).max(63).default('zeno-media-derived'),
    MEDIA_SECRET_ENCRYPTION_KEY: z.string().min(32).default(DEV_MEDIA_SECRET_ENCRYPTION_KEY),
    MEDIA_CDN_HMAC_SECRET: z.string().min(32).default(DEV_MEDIA_CDN_HMAC_SECRET),
    MEDIA_INTERNAL_WEBHOOK_SECRET: z.string().min(32).default(DEV_MEDIA_INTERNAL_WEBHOOK_SECRET),
    MEDIA_CACHE_MAX_BYTES: z.coerce.number().int().nonnegative().default(1073741824),
  })
  .superRefine((val, ctx) => {
    if (val.NODE_ENV !== 'production') {
      return;
    }
    if (
      val.DATABASE_URL.includes('rustfs_cloud_dev') ||
      val.DATABASE_URL.includes('replace-with-strong-postgres-password') ||
      /replace-with-/i.test(val.DATABASE_URL)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'DATABASE_URL must not use development or placeholder credentials in production',
      });
    }
    if (val.JWT_ACCESS_SECRET === DEV_JWT_FALLBACK || /^replace-with-/i.test(val.JWT_ACCESS_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_ACCESS_SECRET'],
        message: 'JWT_ACCESS_SECRET must be explicitly configured in production',
      });
    }
    if (
      val.SUPER_ADMIN_PASSWORD === DEV_SUPER_ADMIN_PASSWORD ||
      val.SUPER_ADMIN_PASSWORD === 'ReplaceWithStrongAdminPass2026!' ||
      /^replace[-_]?with/i.test(val.SUPER_ADMIN_PASSWORD)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SUPER_ADMIN_PASSWORD'],
        message: 'SUPER_ADMIN_PASSWORD must not use development or placeholder values in production',
      });
    }
    if (val.RUSTFS_SECRET_KEY === DEV_RUSTFS_SECRET_KEY || /^replace-with-/i.test(val.RUSTFS_SECRET_KEY)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['RUSTFS_SECRET_KEY'],
        message: 'RUSTFS_SECRET_KEY must not use development or placeholder values in production',
      });
    }
    const mediaProductionSecrets = [
      {
        key: 'MEDIA_SECRET_ENCRYPTION_KEY' as const,
        value: val.MEDIA_SECRET_ENCRYPTION_KEY,
        devDefault: DEV_MEDIA_SECRET_ENCRYPTION_KEY,
      },
      {
        key: 'MEDIA_CDN_HMAC_SECRET' as const,
        value: val.MEDIA_CDN_HMAC_SECRET,
        devDefault: DEV_MEDIA_CDN_HMAC_SECRET,
      },
      {
        key: 'MEDIA_INTERNAL_WEBHOOK_SECRET' as const,
        value: val.MEDIA_INTERNAL_WEBHOOK_SECRET,
        devDefault: DEV_MEDIA_INTERNAL_WEBHOOK_SECRET,
      },
    ];
    for (const secret of mediaProductionSecrets) {
      if (secret.value === secret.devDefault || /replace-with-/i.test(secret.value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [secret.key],
          message: `${secret.key} must not use development or placeholder values in production`,
        });
      }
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
