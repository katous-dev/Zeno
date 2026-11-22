import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import { type ApiErrorResponse, ERROR_CODES, type ErrorCode } from '@rustfs-cloud/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { AppError } from '../errors/app.error';

const DOMAIN_CODE_STATUS: Partial<Record<ErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  OBJECT_NOT_FOUND: 404,
  CONFLICT: 409,
  BUCKET_NOT_EMPTY: 409,
  BUCKET_ALREADY_EXISTS: 409,
  QUOTA_EXCEEDED: 403,
  BUCKET_LIMIT_REACHED: 403,
  ACCESS_KEY_LIMIT_REACHED: 403,
  FILE_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  STORAGE_UNAVAILABLE: 502,
};

function mapHttpStatusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'VALIDATION_ERROR';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 429:
      return 'RATE_LIMITED';
    default:
      return 'INTERNAL_ERROR';
  }
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<FastifyRequest>();
    const reply = ctx.getResponse<FastifyReply>();

    if (exception instanceof AppError) {
      const body: ApiErrorResponse = {
        error: {
          code: exception.code,
          message: exception.message,
          ...(exception.details ? { details: exception.details } : {}),
        },
      };
      void reply.status(exception.status).send(body);
      return;
    }

    if (exception instanceof ZodError) {
      const body: ApiErrorResponse = {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          details: { issues: exception.issues },
        },
      };
      void reply.status(400).send(body);
      return;
    }

    if (
      exception instanceof Error &&
      'code' in exception &&
      isErrorCode((exception as { code: unknown }).code)
    ) {
      const domainCode = (exception as { code: ErrorCode }).code;
      const status =
        typeof (exception as { status?: unknown }).status === 'number'
          ? ((exception as unknown as { status: number }).status)
          : (DOMAIN_CODE_STATUS[domainCode] ?? 500);
      const body: ApiErrorResponse = {
        error: {
          code: domainCode,
          message: exception.message,
        },
      };
      void reply.status(status).send(body);
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const rawResponse = exception.getResponse();
      const message =
        typeof rawResponse === 'object' &&
        rawResponse !== null &&
        'message' in rawResponse &&
        typeof (rawResponse as { message: unknown }).message === 'string'
          ? (rawResponse as { message: string }).message
          : exception.message;

      const body: ApiErrorResponse = {
        error: {
          code: mapHttpStatusToErrorCode(status),
          message,
        },
      };
      void reply.status(status).send(body);
      return;
    }

    if (req?.log) {
      req.log.error({ err: exception }, 'Unhandled exception');
    } else {
      this.logger.error(
        exception instanceof Error ? exception.message : 'Unhandled exception',
        exception instanceof Error ? exception.stack : undefined,
      );
    }

    const body: ApiErrorResponse = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    };
    void reply.status(500).send(body);
  }
}
