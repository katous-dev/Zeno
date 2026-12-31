# M1 · dto

Mẫu cấu trúc tổng hợp từ TypeScript, không phải capture mạng. Chuỗi example thay giá trị thực. Cursor cuối là null. U = `{"error":{"code":"UNAUTHORIZED","message":"Unauthorized"}}`. E = `{"error":{"code":"INTERNAL_ERROR","message":"Internal server error"}}`.

## DELETE /api/access-keys/:keyId

200 · `{ ok: true; }`

```json
{"ok":true}
```

401 U

## DELETE /api/buckets/:bucketId

200 · `{ ok: true; }`

```json
{"ok":true}
```

401 U

## DELETE /api/media/keys/:keyId

200 · `{ ok: true; }`

```json
{"ok":true}
```

401 U

## GET /api/access-keys

200 · `PaginatedResponse<AccessKeyDto>`

```json
{"data":[],"nextCursor":null}
```

401 U

## GET /api/admin/audit-logs

200 · `PaginatedResponse<AuditLogDto>`

```json
{"data":[],"nextCursor":null}
```

401 U

## GET /api/admin/plans

200 · `PlanDto[]`

```json
[]
```

401 U

## GET /api/admin/system

200 · `AdminSystemStatsDto`

```json
{"clusterHealthy":false,"rustfsHealthy":false,"redisHealthy":false,"totalUsedBytes":1,"totalAllocatedQuotaBytes":1,"totalEffectiveLimitBytes":1,"totalBuckets":1,"publicBuckets":1,"totalTenants":1,"activeTenants":1,"suspendedTenants":1,"pendingTenants":1,"overQuotaTenants":1}
```

401 U

## GET /api/admin/tenants

200 · `PaginatedResponse<TenantSummaryDto>`

```json
{"data":[],"nextCursor":null}
```

401 U

## GET /api/auth/me

200 · `{ id: string; email: string; fullName: string; role: "user" | "super_admin"; status: "active"; bucketPrefix: string; planId: string; customStorageBytes: number | null; isOverQuota: boolean; createdAt: Date; }`

```json
{"id":"example","email":"example","fullName":"example","role":"user","status":"active","bucketPrefix":"example","planId":"example","customStorageBytes":null,"isOverQuota":false,"createdAt":{"toString":{},"toDateString":{},"toTimeString":{},"toLocaleString":{},"toLocaleDateString":{},"toLocaleTimeString":{},"valueOf":{},"getTime":{},"getFullYear":{},"getUTCFullYear":{},"getMonth":{},"getUTCMonth":{},"getDate":{},"getUTCDate":{},"getDay":{},"getUTCDay":{},"getHours":{},"getUTCHours":{},"getMinutes":{},"getUTCMinutes":{},"getSeconds":{},"getUTCSeconds":{},"getMilliseconds":{},"getUTCMilliseconds":{},"getTimezoneOffset":{},"setTime":{},"setMilliseconds":{},"setUTCMilliseconds":{},"setSeconds":{},"setUTCSeconds":{},"setMinutes":{},"setUTCMinutes":{},"setHours":{},"setUTCHours":{},"setDate":{},"setUTCDate":{},"setMonth":{},"setUTCMonth":{},"setFullYear":{},"setUTCFullYear":{},"toUTCString":{},"toISOString":{},"toJSON":{},"__@toPrimitive@2526":{}}}
```

401 U

## GET /api/buckets

200 · `PaginatedResponse<BucketDto>`

```json
{"data":[],"nextCursor":null}
```

401 U

## GET /api/buckets/:bucketId/objects

200 · `ListObjectsResponseDto`

```json
{"folders":[],"objects":[],"nextCursor":null}
```

401 U

## GET /api/buckets/overview

200 · `StorageOverviewDto`

```json
{"totalUsedBytes":1,"totalAllocatedQuotaBytes":1,"totalObjectCount":1,"effectiveStorageLimitBytes":1,"maxBuckets":1,"activeBucketCount":1,"maxAccessKeys":1,"activeAccessKeyCount":1,"maxFileSizeBytes":1,"planCode":"example","planName":"example","isOverQuota":false,"s3Endpoint":"example","s3Region":"example","bucketPrefix":"example","lastSyncedAt":null}
```

401 U

## GET /api/health

200 · `{ status: string; }`

```json
{"status":"example"}
```

500 E

## GET /api/media/assets

200 · `MediaAssetDto[]`

```json
[]
```

401 U

## GET /api/media/keys

200 · `MediaApiKeyDto[]`

```json
[]
```

401 U

## GET /api/v1/media/assets/:assetId

200 · `MediaAssetDto`

```json
{"id":"example","userId":"example","bucketId":"example","objectKey":"example","kind":"image","sourceSizeBytes":1,"sourceEtag":null,"mimeDetected":null,"width":null,"height":null,"durationMs":null,"derivedBucket":null,"derivedPrefix":null,"derivedBytes":1,"hlsStatus":"pending","hlsRenditions":null,"webhookUrl":null,"supersededAt":null,"createdAt":"example","updatedAt":"example","deletedAt":null}
```

401 U

## PATCH /api/admin/tenants/:userId/quota

200 · `TenantSummaryDto`

```json
{"id":"example","email":"example","fullName":"example","role":"user","status":"active","planId":"example","planCode":"example","planName":"example","customStorageBytes":null,"effectiveStorageLimitBytes":1,"usedBytes":1,"allocatedQuotaBytes":1,"activeBucketCount":1,"isOverQuota":false,"rustfsIamUser":"example","bucketPrefix":"example","iamProvisionedAt":null,"createdAt":"example","updatedAt":"example"}
```

401 U

## PATCH /api/buckets/:bucketId/media-settings

200 · `BucketDto`

```json
{"id":"example","userId":"example","displayName":"example","rustfsBucketName":"example","quotaBytes":1,"usedBytesCached":1,"objectCountCached":1,"usageSyncedAt":null,"isPublicRead":false,"publicAccessBlock":false,"createdAt":"example","updatedAt":"example"}
```

401 U

## PATCH /api/buckets/:bucketId/public-access

200 · `BucketDto`

```json
{"id":"example","userId":"example","displayName":"example","rustfsBucketName":"example","quotaBytes":1,"usedBytesCached":1,"objectCountCached":1,"usageSyncedAt":null,"isPublicRead":false,"publicAccessBlock":false,"createdAt":"example","updatedAt":"example"}
```

401 U

## PATCH /api/buckets/:bucketId/quota

200 · `BucketDto`

```json
{"id":"example","userId":"example","displayName":"example","rustfsBucketName":"example","quotaBytes":1,"usedBytesCached":1,"objectCountCached":1,"usageSyncedAt":null,"isPublicRead":false,"publicAccessBlock":false,"createdAt":"example","updatedAt":"example"}
```

401 U

## POST /api/access-keys

201 · `CreateAccessKeyResponseDto`

```json
{"key":{"id":"example","userId":"example","bucketId":null,"name":"example","accessKeyId":"example","scope":"read_only","status":"active","expiresAt":null,"lastUsedAt":null,"revokedAt":null,"createdAt":"example"},"secretAccessKey":"example"}
```

401 U

## POST /api/admin/tenants/:userId/suspend

200 · `TenantSummaryDto`

```json
{"id":"example","email":"example","fullName":"example","role":"user","status":"active","planId":"example","planCode":"example","planName":"example","customStorageBytes":null,"effectiveStorageLimitBytes":1,"usedBytes":1,"allocatedQuotaBytes":1,"activeBucketCount":1,"isOverQuota":false,"rustfsIamUser":"example","bucketPrefix":"example","iamProvisionedAt":null,"createdAt":"example","updatedAt":"example"}
```

401 U

## POST /api/admin/tenants/:userId/unsuspend

200 · `TenantSummaryDto`

```json
{"id":"example","email":"example","fullName":"example","role":"user","status":"active","planId":"example","planCode":"example","planName":"example","customStorageBytes":null,"effectiveStorageLimitBytes":1,"usedBytes":1,"allocatedQuotaBytes":1,"activeBucketCount":1,"isOverQuota":false,"rustfsIamUser":"example","bucketPrefix":"example","iamProvisionedAt":null,"createdAt":"example","updatedAt":"example"}
```

401 U

## POST /api/auth/forgot-password

200 · `{ message: string; }`

```json
{"message":"example"}
```

500 E

## POST /api/auth/login

200 · `{ accessToken: string; user: { id: string; email: string; fullName: string; role: "user" | "super_admin"; status: "active"; bucketPrefix: string; }; }`

```json
{"accessToken":"example","user":{"id":"example","email":"example","fullName":"example","role":"user","status":"active","bucketPrefix":"example"}}
```

500 E

## POST /api/auth/logout

200 · `{ ok: boolean; }`

```json
{"ok":false}
```

500 E

## POST /api/auth/refresh

200 · `{ accessToken: string; }`

```json
{"accessToken":"example"}
```

500 E

## POST /api/auth/register

201 · `{ user: { id: string; email: string; fullName: string; role: "user" | "super_admin"; status: "active" | "pending" | "suspended"; bucketPrefix: string; }; message: string; }`

```json
{"user":{"id":"example","email":"example","fullName":"example","role":"user","status":"active","bucketPrefix":"example"},"message":"example"}
```

500 E

## POST /api/auth/resend-verification

200 · `{ message: string; }`

```json
{"message":"example"}
```

500 E

## POST /api/auth/reset-password

200 · `{ message: string; }`

```json
{"message":"example"}
```

500 E

## POST /api/auth/verify-email

200 · `{ verified: boolean; message: string; }`

```json
{"verified":false,"message":"example"}
```

500 E

## POST /api/buckets

201 · `BucketDto`

```json
{"id":"example","userId":"example","displayName":"example","rustfsBucketName":"example","quotaBytes":1,"usedBytesCached":1,"objectCountCached":1,"usageSyncedAt":null,"isPublicRead":false,"publicAccessBlock":false,"createdAt":"example","updatedAt":"example"}
```

401 U

## POST /api/buckets/:bucketId/empty

200 · `{ ok: true; }`

```json
{"ok":true}
```

401 U

## POST /api/buckets/:bucketId/objects/complete-put

200 · `{ ok: true; key: string; sizeBytes: number; etag: string | null; assetId: string | null; jobId: string | null; }`

```json
{"ok":true,"key":"example","sizeBytes":1,"etag":null,"assetId":null,"jobId":null}
```

401 U

## POST /api/buckets/:bucketId/objects/delete

200 · `{ ok: true; deletedCount: number; }`

```json
{"ok":true,"deletedCount":1}
```

401 U

## POST /api/buckets/:bucketId/objects/folders

201 · `{ ok: true; prefix: string; }`

```json
{"ok":true,"prefix":"example"}
```

401 U

## POST /api/buckets/:bucketId/objects/multipart/abort

200 · `{ ok: true; }`

```json
{"ok":true}
```

401 U

## POST /api/buckets/:bucketId/objects/multipart/complete

200 · `{ ok: true; key: string; etag: string | null; assetId: string | null; jobId: string | null; }`

```json
{"ok":true,"key":"example","etag":null,"assetId":null,"jobId":null}
```

401 U

## POST /api/buckets/:bucketId/objects/multipart/init

200 · `InitMultipartResponseDto`

```json
{"uploadId":"example","partSize":1,"maxParts":1}
```

401 U

## POST /api/buckets/:bucketId/objects/multipart/sign-part

200 · `SignPartResponseDto`

```json
{"url":"example","expectedContentLength":1}
```

401 U

## POST /api/buckets/:bucketId/objects/presign-get

200 · `PresignUrlResponseDto`

```json
{"url":"example","expiresInSec":1}
```

401 U

## POST /api/buckets/:bucketId/objects/presign-put

200 · `PresignUrlResponseDto`

```json
{"url":"example","expiresInSec":1}
```

401 U

## POST /api/buckets/:bucketId/objects/transcode

200 · `{ ok: true; assetId: string; jobId: string | null; }`

```json
{"ok":true,"assetId":"example","jobId":null}
```

401 U

## POST /api/buckets/sync-usage

200 · `StorageOverviewDto`

```json
{"totalUsedBytes":1,"totalAllocatedQuotaBytes":1,"totalObjectCount":1,"effectiveStorageLimitBytes":1,"maxBuckets":1,"activeBucketCount":1,"maxAccessKeys":1,"activeAccessKeyCount":1,"maxFileSizeBytes":1,"planCode":"example","planName":"example","isOverQuota":false,"s3Endpoint":"example","s3Region":"example","bucketPrefix":"example","lastSyncedAt":null}
```

401 U

## POST /api/internal/media/jobs/:jobId/complete

200 · `{ ok: true; jobStatus: MediaJobStatus; hlsStatus: MediaHlsStatus; }`

```json
{"ok":true,"jobStatus":"pending","hlsStatus":"pending"}
```

401 U

## POST /api/media/keys

201 · `CreateMediaApiKeyResponseDto`

```json
{"key":{"id":"example","userId":"example","bucketId":null,"name":"example","keyPrefix":"example","scopes":[],"status":"active","lastUsedAt":null,"createdAt":"example"},"apiKey":"example","webhookSecret":"example"}
```

401 U

## POST /api/media/keys/:keyId/rotate-webhook-secret

200 · `RotateMediaWebhookSecretResponseDto`

```json
{"keyId":"example","webhookSecret":"example"}
```

401 U

## POST /api/media/urls/sign

200 · `MediaSignedUrlResponseDto`

```json
{"url":"example","expiresAt":"example"}
```

401 U

## POST /api/v1/media/uploads/:assetId/complete

200 · `{ asset: MediaAssetDto; jobId: string | null; }`

```json
{"asset":{"id":"example","userId":"example","bucketId":"example","objectKey":"example","kind":"image","sourceSizeBytes":1,"sourceEtag":null,"mimeDetected":null,"width":null,"height":null,"durationMs":null,"derivedBucket":null,"derivedPrefix":null,"derivedBytes":1,"hlsStatus":"pending","hlsRenditions":null,"webhookUrl":null,"supersededAt":null,"createdAt":"example","updatedAt":"example","deletedAt":null},"jobId":null}
```

401 U

## POST /api/v1/media/uploads/init

200 · `MediaUploadInitResponseDto`

```json
{"assetId":"example","method":"put","uploadSession":{"expiresInSec":1}}
```

401 U

## POST /api/v1/media/urls/sign

200 · `MediaSignedUrlResponseDto`

```json
{"url":"example","expiresAt":"example"}
```

401 U

## Kiểu chi tiết

```ts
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
```

```ts
import type {
	MediaApiKeyScope,
	MediaApiKeyStatus,
	MediaAssetKind,
	MediaHlsStatus,
	MediaJobStatus,
	MediaJobType,
} from '../validation/media.schema';

export interface MediaApiKeyDto {
	id: string;
	userId: string;
	bucketId: string | null;
	name: string;
	keyPrefix: string;
	scopes: MediaApiKeyScope[];
	status: MediaApiKeyStatus;
	lastUsedAt: string | null;
	createdAt: string;
}

export interface CreateMediaApiKeyResponseDto {
	key: MediaApiKeyDto;
	apiKey: string;
	webhookSecret: string;
}

export interface RotateMediaWebhookSecretResponseDto {
	keyId: string;
	webhookSecret: string;
}

export interface MediaHlsRenditionDto {
	height: number;
	width?: number;
	bitrateKbps?: number;
	playlistKey?: string;
}

export interface MediaAssetDto {
	id: string;
	userId: string;
	bucketId: string;
	objectKey: string;
	kind: MediaAssetKind;
	sourceSizeBytes: number;
	sourceEtag: string | null;
	mimeDetected: string | null;
	width: number | null;
	height: number | null;
	durationMs: number | null;
	derivedBucket: string | null;
	derivedPrefix: string | null;
	derivedBytes: number;
	hlsStatus: MediaHlsStatus;
	hlsRenditions: MediaHlsRenditionDto[] | null;
	webhookUrl: string | null;
	supersededAt: string | null;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
}

export interface MediaJobDto {
	id: string;
	assetId: string;
	userId: string;
	bucketId: string;
	jobType: MediaJobType;
	status: MediaJobStatus;
	attempts: number;
	maxAttempts: number;
	lastError: string | null;
	startedAt: string | null;
	finishedAt: string | null;
	createdAt: string;
}

export interface MediaUploadPartUrlDto {
	partNumber: number;
	url: string;
	expectedContentLength: number;
}

export interface MediaUploadSessionDto {
	uploadUrl?: string;
	uploadId?: string;
	partSize?: number;
	maxParts?: number;
	parts?: MediaUploadPartUrlDto[];
	expiresInSec: number;
}

export interface MediaUploadInitResponseDto {
	assetId: string;
	method: 'put' | 'multipart';
	uploadSession: MediaUploadSessionDto;
}

export interface MediaSignedUrlResponseDto {
	url: string;
	expiresAt: string;
	expiresInSec?: number;
}
```
