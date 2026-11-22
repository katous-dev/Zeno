export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'INVALID_CREDENTIALS',
  'EMAIL_NOT_VERIFIED',
  'ACCOUNT_SUSPENDED',
  'TOKEN_EXPIRED',
  'TOKEN_REUSE_DETECTED',
  'CSRF_ORIGIN_MISMATCH',
  'BUCKET_NOT_EMPTY',
  'BUCKET_ALREADY_EXISTS',
  'BUCKET_LIMIT_REACHED',
  'ACCESS_KEY_LIMIT_REACHED',
  'QUOTA_EXCEEDED',
  'FILE_TOO_LARGE',
  'OBJECT_NOT_FOUND',
  'STORAGE_UNAVAILABLE',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface PaginatedResponse<T> {
  data: T[];
  nextCursor: string | null;
}

export interface ApiErrorResponse {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type UserRole = 'user' | 'super_admin';

export interface AuthUser {
  userId: string;
  email: string;
  role: UserRole;
  bucketPrefix: string;
}

export interface AuditLogDto {
  id: string;
  actorUserId: string | null;
  targetUserId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}
