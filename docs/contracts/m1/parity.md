# M1 · parity

Ca integration cần chạy với fixture trong dto.md. Chưa phải kết quả test.

Route | Plan | Ca
---|---|---
| DELETE /api/access-keys/:keyId | 09 | IT AccessKeysController.remove · 200 / thiếu credential |
| DELETE /api/buckets/:bucketId | 07 | IT BucketsController.remove · 200 / thiếu credential |
| DELETE /api/media/keys/:keyId | 10 | IT MediaController.revokeKey · 200 / thiếu credential |
| GET /api/access-keys | 09 | IT AccessKeysController.list · 200 / thiếu credential |
| GET /api/admin/audit-logs | 11 | IT AuditLogsController.list · 200 / thiếu credential |
| GET /api/admin/plans | 11 | IT AdminController.listPlans · 200 / thiếu credential |
| GET /api/admin/system | 11 | IT AdminController.getSystemStats · 200 / thiếu credential |
| GET /api/admin/tenants | 11 | IT AdminController.listTenants · 200 / thiếu credential |
| GET /api/auth/me | 05 | IT AuthController.me · 200 / thiếu credential |
| GET /api/buckets | 07 | IT BucketsController.list · 200 / thiếu credential |
| GET /api/buckets/:bucketId/objects | 08 | IT ObjectsController.list · 200 / thiếu credential |
| GET /api/buckets/overview | 07 | IT BucketsController.overview · 200 / thiếu credential |
| GET /api/health | 01 | IT HealthController.check · 200 / lỗi nội bộ đã lọc |
| GET /api/media/assets | 10 | IT MediaController.listAssets · 200 / thiếu credential |
| GET /api/media/keys | 10 | IT MediaController.listKeys · 200 / thiếu credential |
| GET /api/v1/media/assets/:assetId | 10 | IT MediaV1Controller.getAsset · 200 / thiếu credential |
| PATCH /api/admin/tenants/:userId/quota | 11 | IT AdminController.updateTenantQuota · 200 / thiếu credential |
| PATCH /api/buckets/:bucketId/media-settings | 07 | IT BucketsController.updateMediaSettings · 200 / thiếu credential |
| PATCH /api/buckets/:bucketId/public-access | 07 | IT BucketsController.updatePublicAccess · 200 / thiếu credential |
| PATCH /api/buckets/:bucketId/quota | 07 | IT BucketsController.updateQuota · 200 / thiếu credential |
| POST /api/access-keys | 09 | IT AccessKeysController.create · 201 / thiếu credential |
| POST /api/admin/tenants/:userId/suspend | 11 | IT AdminController.suspendTenant · 200 / thiếu credential |
| POST /api/admin/tenants/:userId/unsuspend | 11 | IT AdminController.unsuspendTenant · 200 / thiếu credential |
| POST /api/auth/forgot-password | 05 | IT AuthController.forgotPassword · 200 / lỗi nội bộ đã lọc |
| POST /api/auth/login | 05 | IT AuthController.login · 200 / lỗi nội bộ đã lọc |
| POST /api/auth/logout | 05 | IT AuthController.logout · 200 / lỗi nội bộ đã lọc |
| POST /api/auth/refresh | 05 | IT AuthController.refresh · 200 / lỗi nội bộ đã lọc |
| POST /api/auth/register | 05 | IT AuthController.register · 201 / lỗi nội bộ đã lọc |
| POST /api/auth/resend-verification | 05 | IT AuthController.resendVerification · 200 / lỗi nội bộ đã lọc |
| POST /api/auth/reset-password | 05 | IT AuthController.resetPassword · 200 / lỗi nội bộ đã lọc |
| POST /api/auth/verify-email | 05 | IT AuthController.verifyEmail · 200 / lỗi nội bộ đã lọc |
| POST /api/buckets | 07 | IT BucketsController.create · 201 / thiếu credential |
| POST /api/buckets/:bucketId/empty | 07 | IT BucketsController.empty · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/complete-put | 08 | IT ObjectsController.completePut · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/delete | 08 | IT ObjectsController.deleteObjects · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/folders | 08 | IT ObjectsController.createFolder · 201 / thiếu credential |
| POST /api/buckets/:bucketId/objects/multipart/abort | 08 | IT ObjectsController.abortMultipart · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/multipart/complete | 08 | IT ObjectsController.completeMultipart · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/multipart/init | 08 | IT ObjectsController.initMultipart · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/multipart/sign-part | 08 | IT ObjectsController.signMultipartPart · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/presign-get | 08 | IT ObjectsController.presignGet · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/presign-put | 08 | IT ObjectsController.presignPut · 200 / thiếu credential |
| POST /api/buckets/:bucketId/objects/transcode | 08 | IT ObjectsController.triggerManualTranscode · 200 / thiếu credential |
| POST /api/buckets/sync-usage | 07 | IT BucketsController.syncUsage · 200 / thiếu credential |
| POST /api/internal/media/jobs/:jobId/complete | 10 | IT InternalMediaController.completeJob · 200 / thiếu credential |
| POST /api/media/keys | 10 | IT MediaController.createKey · 201 / thiếu credential |
| POST /api/media/keys/:keyId/rotate-webhook-secret | 10 | IT MediaController.rotateWebhookSecret · 200 / thiếu credential |
| POST /api/media/urls/sign | 10 | IT MediaController.signUrl · 200 / thiếu credential |
| POST /api/v1/media/uploads/:assetId/complete | 10 | IT MediaV1Controller.completeUpload · 200 / thiếu credential |
| POST /api/v1/media/uploads/init | 10 | IT MediaV1Controller.initUpload · 200 / thiếu credential |
| POST /api/v1/media/urls/sign | 10 | IT MediaV1Controller.signUrl · 200 / thiếu credential |
