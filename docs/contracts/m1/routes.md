# M1 · routes

Route | Guard | Handler
---|---|---
| DELETE /api/access-keys/:keyId | JwtAuthGuard | AccessKeysController.remove |
| DELETE /api/buckets/:bucketId | JwtAuthGuard | BucketsController.remove |
| DELETE /api/media/keys/:keyId | JwtAuthGuard | MediaController.revokeKey |
| GET /api/access-keys | JwtAuthGuard | AccessKeysController.list |
| GET /api/admin/audit-logs | JwtAuthGuard, RolesGuard | AuditLogsController.list |
| GET /api/admin/plans | JwtAuthGuard, RolesGuard | AdminController.listPlans |
| GET /api/admin/system | JwtAuthGuard, RolesGuard | AdminController.getSystemStats |
| GET /api/admin/tenants | JwtAuthGuard, RolesGuard | AdminController.listTenants |
| GET /api/auth/me | JwtAuthGuard | AuthController.me |
| GET /api/buckets | JwtAuthGuard | BucketsController.list |
| GET /api/buckets/:bucketId/objects | JwtAuthGuard | ObjectsController.list |
| GET /api/buckets/overview | JwtAuthGuard | BucketsController.overview |
| GET /api/health | public | HealthController.check |
| GET /api/media/assets | JwtAuthGuard | MediaController.listAssets |
| GET /api/media/keys | JwtAuthGuard | MediaController.listKeys |
| GET /api/v1/media/assets/:assetId | MediaApiKeyGuard | MediaV1Controller.getAsset |
| PATCH /api/admin/tenants/:userId/quota | JwtAuthGuard, RolesGuard | AdminController.updateTenantQuota |
| PATCH /api/buckets/:bucketId/media-settings | JwtAuthGuard | BucketsController.updateMediaSettings |
| PATCH /api/buckets/:bucketId/public-access | JwtAuthGuard | BucketsController.updatePublicAccess |
| PATCH /api/buckets/:bucketId/quota | JwtAuthGuard | BucketsController.updateQuota |
| POST /api/access-keys | JwtAuthGuard | AccessKeysController.create |
| POST /api/admin/tenants/:userId/suspend | JwtAuthGuard, RolesGuard | AdminController.suspendTenant |
| POST /api/admin/tenants/:userId/unsuspend | JwtAuthGuard, RolesGuard | AdminController.unsuspendTenant |
| POST /api/auth/forgot-password | RateLimitGuard | AuthController.forgotPassword |
| POST /api/auth/login | RateLimitGuard | AuthController.login |
| POST /api/auth/logout | OriginCsrfGuard | AuthController.logout |
| POST /api/auth/refresh | OriginCsrfGuard, RateLimitGuard | AuthController.refresh |
| POST /api/auth/register | RateLimitGuard | AuthController.register |
| POST /api/auth/resend-verification | RateLimitGuard | AuthController.resendVerification |
| POST /api/auth/reset-password | RateLimitGuard | AuthController.resetPassword |
| POST /api/auth/verify-email | RateLimitGuard | AuthController.verifyEmail |
| POST /api/buckets | JwtAuthGuard | BucketsController.create |
| POST /api/buckets/:bucketId/empty | JwtAuthGuard | BucketsController.empty |
| POST /api/buckets/:bucketId/objects/complete-put | JwtAuthGuard | ObjectsController.completePut |
| POST /api/buckets/:bucketId/objects/delete | JwtAuthGuard | ObjectsController.deleteObjects |
| POST /api/buckets/:bucketId/objects/folders | JwtAuthGuard | ObjectsController.createFolder |
| POST /api/buckets/:bucketId/objects/multipart/abort | JwtAuthGuard | ObjectsController.abortMultipart |
| POST /api/buckets/:bucketId/objects/multipart/complete | JwtAuthGuard | ObjectsController.completeMultipart |
| POST /api/buckets/:bucketId/objects/multipart/init | JwtAuthGuard | ObjectsController.initMultipart |
| POST /api/buckets/:bucketId/objects/multipart/sign-part | JwtAuthGuard | ObjectsController.signMultipartPart |
| POST /api/buckets/:bucketId/objects/presign-get | JwtAuthGuard | ObjectsController.presignGet |
| POST /api/buckets/:bucketId/objects/presign-put | JwtAuthGuard | ObjectsController.presignPut |
| POST /api/buckets/:bucketId/objects/transcode | JwtAuthGuard | ObjectsController.triggerManualTranscode |
| POST /api/buckets/sync-usage | JwtAuthGuard | BucketsController.syncUsage |
| POST /api/internal/media/jobs/:jobId/complete | InternalMediaSecretGuard | InternalMediaController.completeJob |
| POST /api/media/keys | JwtAuthGuard | MediaController.createKey |
| POST /api/media/keys/:keyId/rotate-webhook-secret | JwtAuthGuard | MediaController.rotateWebhookSecret |
| POST /api/media/urls/sign | JwtAuthGuard | MediaController.signUrl |
| POST /api/v1/media/uploads/:assetId/complete | MediaApiKeyGuard | MediaV1Controller.completeUpload |
| POST /api/v1/media/uploads/init | MediaApiKeyGuard | MediaV1Controller.initUpload |
| POST /api/v1/media/urls/sign | MediaApiKeyGuard | MediaV1Controller.signUrl |
