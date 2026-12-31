import type {
	AccessKeyScope,
	AccessKeyStatus,
} from '../validation/access-key.schema';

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
export type UserStatus = 'pending' | 'active' | 'suspended';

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

export interface BucketDto {
	id: string;
	userId: string;
	displayName: string;
	rustfsBucketName: string;
	quotaBytes: number;
	usedBytesCached: number;
	objectCountCached: number;
	usageSyncedAt: string | null;
	isPublicRead: boolean;
	publicAccessBlock: boolean;
	autoTranscodeVideo?: boolean;
	uploadCorsOrigins?: string[];
	cdnCorsOrigins?: string[];
	cdnEnabled?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface StorageOverviewDto {
	totalUsedBytes: number;
	totalDerivedBytes?: number;
	totalAllocatedQuotaBytes: number;
	totalObjectCount: number;
	effectiveStorageLimitBytes: number;
	maxBuckets: number;
	activeBucketCount: number;
	maxAccessKeys: number;
	activeAccessKeyCount: number;
	maxFileSizeBytes: number;
	planCode: string;
	planName: string;
	isOverQuota: boolean;
	s3Endpoint: string;
	s3Region: string;
	cdnEndpoint?: string;
	bucketPrefix: string;
	lastSyncedAt: string | null;
}

export interface ObjectItemDto {
	key: string;
	sizeBytes: number;
	lastModified: string | null;
	etag: string | null;
}

export interface ListObjectsResponseDto {
	folders: string[];
	objects: ObjectItemDto[];
	nextCursor: string | null;
}

export interface PresignUrlResponseDto {
	url: string;
	expiresInSec: number;
}

export interface InitMultipartResponseDto {
	uploadId: string;
	partSize: number;
	maxParts: number;
}

export interface SignPartResponseDto {
	url: string;
	expectedContentLength: number;
}

export interface AccessKeyDto {
	id: string;
	userId: string;
	bucketId: string | null;
	name: string;
	accessKeyId: string;
	scope: AccessKeyScope;
	status: AccessKeyStatus;
	expiresAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreateAccessKeyResponseDto {
	key: AccessKeyDto;
	secretAccessKey: string;
}

export interface PlanDto {
	id: string;
	code: string;
	name: string;
	maxStorageBytes: number;
	maxBuckets: number;
	maxAccessKeys: number;
	maxFileSizeBytes: number;
	allowVideoHls?: boolean;
	maxVideoTranscodeBytes?: number | null;
	maxVideoDurationSec?: number | null;
	isActive: boolean;
}

export interface AdminSystemStatsDto {
	clusterHealthy: boolean;
	rustfsHealthy: boolean;
	redisHealthy: boolean;
	totalUsedBytes: number;
	totalAllocatedQuotaBytes: number;
	totalEffectiveLimitBytes: number;
	totalBuckets: number;
	publicBuckets: number;
	totalTenants: number;
	activeTenants: number;
	suspendedTenants: number;
	pendingTenants: number;
	overQuotaTenants: number;
}

export interface TenantSummaryDto {
	id: string;
	email: string;
	fullName: string;
	role: UserRole;
	status: UserStatus;
	planId: string;
	planCode: string;
	planName: string;
	customStorageBytes: number | null;
	effectiveStorageLimitBytes: number;
	usedBytes: number;
	allocatedQuotaBytes: number;
	activeBucketCount: number;
	isOverQuota: boolean;
	rustfsIamUser: string;
	bucketPrefix: string;
	iamProvisionedAt: string | null;
	createdAt: string;
	updatedAt: string;
}
