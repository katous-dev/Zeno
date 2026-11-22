import { AppError } from '../../common/errors/app.error';

export type StorageErrorCode =
  | 'BUCKET_NOT_EMPTY'
  | 'BUCKET_ALREADY_EXISTS'
  | 'QUOTA_EXCEEDED'
  | 'STORAGE_UNAVAILABLE'
  | 'OBJECT_NOT_FOUND'
  | 'FORBIDDEN';

const STORAGE_ERROR_STATUS: Record<StorageErrorCode, number> = {
  BUCKET_NOT_EMPTY: 409,
  BUCKET_ALREADY_EXISTS: 409,
  QUOTA_EXCEEDED: 403,
  FORBIDDEN: 403,
  OBJECT_NOT_FOUND: 404,
  STORAGE_UNAVAILABLE: 502,
};

export class StorageDomainError extends AppError {
  declare public readonly code: StorageErrorCode;

  constructor(
    code: StorageErrorCode,
    message: string,
    details?: Record<string, unknown>,
    cause?: unknown,
  ) {
    super(code, STORAGE_ERROR_STATUS[code], message, details);
    this.name = 'StorageDomainError';
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

interface SdkLikeError {
  name?: unknown;
  Code?: unknown;
  code?: unknown;
  message?: unknown;
  $metadata?: {
    httpStatusCode?: unknown;
  };
}

export function mapStorageError(
  err: unknown,
  fallbackMessage = 'Storage service operation failed',
): StorageDomainError {
  if (err instanceof StorageDomainError) {
    return err;
  }

  const raw = (typeof err === 'object' && err !== null ? err : {}) as SdkLikeError;
  const s3Code =
    typeof raw.Code === 'string'
      ? raw.Code
      : typeof raw.name === 'string' && raw.name !== 'Error'
        ? raw.name
        : typeof raw.code === 'string'
          ? raw.code
          : undefined;
  const httpStatus =
    typeof raw.$metadata?.httpStatusCode === 'number' ? raw.$metadata.httpStatusCode : undefined;
  const message =
    typeof raw.message === 'string' && raw.message.trim().length > 0
      ? raw.message
      : fallbackMessage;

  const details: Record<string, unknown> | undefined =
    s3Code !== undefined || httpStatus !== undefined
      ? {
          ...(s3Code !== undefined ? { s3Code } : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        }
      : undefined;

  if (
    s3Code === 'QuotaExceeded' ||
    s3Code === 'XMinioAdminBucketQuotaExceeded' ||
    s3Code === 'EntityTooLarge' ||
    /quota exceeded/i.test(message)
  ) {
    return new StorageDomainError('QUOTA_EXCEEDED', 'Bucket storage quota exceeded', details, err);
  }

  if (s3Code === 'BucketNotEmpty' || (httpStatus === 409 && /not empty/i.test(message))) {
    return new StorageDomainError('BUCKET_NOT_EMPTY', 'Bucket is not empty', details, err);
  }

  if (s3Code === 'BucketAlreadyExists' || s3Code === 'BucketAlreadyOwnedByYou') {
    return new StorageDomainError(
      'BUCKET_ALREADY_EXISTS',
      'Bucket name is already taken',
      details,
      err,
    );
  }

  if (
    s3Code === 'NoSuchKey' ||
    s3Code === 'NoSuchBucket' ||
    s3Code === 'NoSuchUpload' ||
    s3Code === 'NoSuchResource' ||
    s3Code === 'NotFound' ||
    httpStatus === 404
  ) {
    return new StorageDomainError(
      'OBJECT_NOT_FOUND',
      'Requested storage resource was not found',
      details,
      err,
    );
  }

  if (
    s3Code === 'AccessDenied' ||
    s3Code === 'InvalidAccessKeyId' ||
    s3Code === 'SignatureDoesNotMatch' ||
    s3Code === 'AccountProblem' ||
    httpStatus === 403
  ) {
    return new StorageDomainError(
      'FORBIDDEN',
      'Storage operation is not permitted',
      details,
      err,
    );
  }

  return new StorageDomainError('STORAGE_UNAVAILABLE', fallbackMessage, details, err);
}
