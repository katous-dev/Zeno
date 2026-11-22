import 'reflect-metadata';
import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { loadEnv } from './config/env';

export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.password',
  '*.passwordHash',
  '*.secretKey',
  '*.secretAccessKey',
  '*.refreshToken',
];

export function buildFastifyAdapter(stream?: NodeJS.WritableStream): FastifyAdapter {
  return new FastifyAdapter({
    logger: {
      redact: PINO_REDACT_PATHS,
      ...(stream ? { stream } : {}),
    },
  });
}

export async function bootstrap(): Promise<NestFastifyApplication> {
  const env = loadEnv();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, buildFastifyAdapter());

  await app.register(fastifyCookie);
  app.enableCors({
    origin: env.APP_URL,
    credentials: true,
  });
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.enableShutdownHooks();

  await app.listen(env.PORT, '0.0.0.0');
  return app;
}

if (typeof require !== 'undefined' && require.main === module) {
  void bootstrap();
}
