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

const DOMAIN_CODE_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  INVALID_CREDENTIALS: 401,
  EMAIL_NOT_VERIFIED: 403,
  ACCOUNT_SUSPENDED: 403,
  TOKEN_EXPIRED: 401,
  TOKEN_REUSE_DETECTED: 401,
  CSRF_ORIGIN_MISMATCH: 403,
  BUCKET_NOT_EMPTY: 409,
  BUCKET_ALREADY_EXISTS: 409,
  BUCKET_LIMIT_REACHED: 403,
  ACCESS_KEY_LIMIT_REACHED: 403,
  QUOTA_EXCEEDED: 403,
  FILE_TOO_LARGE: 413,
  OBJECT_NOT_FOUND: 404,
  STORAGE_UNAVAILABLE: 502,
  INTERNAL_ERROR: 500,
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

  private logServerError(req: FastifyRequest | undefined, exception: unknown): void {
    if (req?.log) {
      req.log.error({ err: exception }, 'Unhandled exception');
    } else {
      this.logger.error(
        exception instanceof Error ? exception.message : 'Unhandled exception',
        exception instanceof Error ? exception.stack : undefined,
      );
    }
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<FastifyRequest>();
    const reply = ctx.getResponse<FastifyReply>();

    if (exception instanceof AppError) {
      if (exception.status >= 500) {
        this.logServerError(req, exception);
      }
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
          ? (exception as unknown as { status: number }).status
          : DOMAIN_CODE_STATUS[domainCode];
      if (status >= 500) {
        this.logServerError(req, exception);
      }
      const body: ApiErrorResponse = {
        error: {
          code: domainCode,
          message: domainCode === 'INTERNAL_ERROR' ? 'Internal server error' : exception.message,
        },
      };
      void reply.status(status).send(body);
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= 500) {
        this.logServerError(req, exception);
        const body: ApiErrorResponse = {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
          },
        };
        void reply.status(status).send(body);
        return;
      }

      const rawResponse = exception.getResponse();
      const rawMessage =
        typeof rawResponse === 'object' && rawResponse !== null && 'message' in rawResponse
          ? (rawResponse as { message: unknown }).message
          : undefined;
      const message =
        typeof rawMessage === 'string'
          ? rawMessage
          : Array.isArray(rawMessage)
            ? rawMessage.join('; ')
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

    this.logServerError(req, exception);

    const body: ApiErrorResponse = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    };
    void reply.status(500).send(body);
  }
}
