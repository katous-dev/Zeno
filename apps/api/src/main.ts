import 'reflect-metadata';
import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { type EnvConfig, loadEnv } from './config/env';

export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.password',
  '*.passwordHash',
  '*.secretKey',
  '*.secretAccessKey',
  '*.refreshToken',
  '*.webhookSecret',
  '*.webhookSecretEncrypted',
  '*.apiKey',
];

export const TRUSTED_PROXY_CIDRS = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
  'fc00::/7',
];

export function buildFastifyAdapter(stream?: NodeJS.WritableStream): FastifyAdapter {
  return new FastifyAdapter({
    trustProxy: TRUSTED_PROXY_CIDRS,
    logger: {
      redact: PINO_REDACT_PATHS,
      ...(stream ? { stream } : {}),
    },
  });
}

export async function configureFastifyApp(
  app: NestFastifyApplication,
  env: EnvConfig,
): Promise<void> {
  await app.register(fastifyCookie);
  app.enableCors({
    origin: env.APP_URL,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  });
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.enableShutdownHooks();
}

export async function bootstrap(): Promise<NestFastifyApplication> {
  const env = loadEnv();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, buildFastifyAdapter());

  await configureFastifyApp(app, env);

  await app.listen(env.PORT, '0.0.0.0');
  return app;
}

if (typeof require !== 'undefined' && require.main === module) {
  void bootstrap();
}
