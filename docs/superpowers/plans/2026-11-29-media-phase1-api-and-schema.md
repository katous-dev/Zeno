# Media Engine Phase 1: Schema, Quota Accounting, Media API & Webhooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the PostgreSQL schema, Drizzle migrations, shared Zod contracts, derived quota accounting & cleanup, per-bucket RustFS CORS sync, Tenant Media API Keys + AES-256-GCM webhook secrets, Media Upload/Complete/Transcode endpoints, and signed outbound webhooks in `packages/shared` and `apps/api`.

**Architecture:** Extend `packages/shared` with Media API schemas/DTOs and CORS/preset validators, add new Drizzle tables (`media_api_keys`, `media_assets`, `media_jobs`) and column extensions (`plans`, `buckets`), update `BucketsService` and `ObjectsService` to account for `derived_bytes` and Dashboard HLS triggers, and introduce a `MediaModule` (`MediaKeysService`, `MediaUploadsService`, `MediaSigningService`, `MediaWebhooksService`) gated by `MediaApiKeyGuard` and an internal worker callback guard.

**Tech Stack:** TypeScript Strict, Zod, NestJS 11 (Fastify), Drizzle ORM (PostgreSQL 16), `pg`, `ioredis`, `@aws-sdk/client-s3`, Node `node:crypto` (AES-256-GCM + HMAC-SHA256), Vitest, Biome.

**Spec:** `docs/superpowers/specs/2026-11-29-rust-media-engine-design.md`

**Plan Series:** Phase 1 of 3 (`media-phase1-api-and-schema.md` -> `media-phase2-rust-service-and-infra.md` -> `media-phase3-web-ui-and-e2e.md`).

## Global Constraints

- Keep all `@aws-sdk/client-s3` and `aws4fetch` calls strictly inside `apps/api/src/infrastructure/rustfs/`.
- Keep `pg.Pool` max `15` and preserve `withUserLock` + short `FOR UPDATE` transactions (never hold an open DB transaction across RustFS HTTP calls or outbound webhooks).
- Preserve `buckets.quotaBytes` strictly for original bucket objects (`SUM(buckets.quotaBytes) <= effectiveStorageLimitBytes`, keeping `shrinkQuotasToFit`); count `SUM(buckets.usedBytesCached) + SUM(media_assets.derivedBytes WHERE deleted_at IS NULL)` toward `effectiveStorageLimitBytes` for `is_over_quota` and pre-transcode headroom (`~1.2x sourceSizeBytes`).
- Enforce Zero Secret Leakage (`AGENT.md`): hash `media_api_keys` with SHA-256; encrypt `webhookSecretEncrypted` with `AES-256-GCM` using `MEDIA_SECRET_ENCRYPTION_KEY`; display plaintext keys/secrets once on creation/rotation only; redact secrets in Pino logger.
- Preserve existing `upload_cors_origins` invariant: always merge `APP_URL` into RustFS `PutBucketCors`, reject wildcard `*` in `upload_cors_origins`, and keep `cdn_cors_origins` separate.
- No new heavy npm dependencies unless strictly needed (use Node built-in `node:crypto` for AES-256-GCM & HMAC-SHA256).

## Review Focus

1. **`is_over_quota` with `derived_bytes` during 5-min cron sync:** When `BucketsService.syncUserUsage` recalculates usage, if `SUM(usedBytesCached) + SUM(derivedBytes) > effectiveStorageLimitBytes`, `users.isOverQuota` MUST stay `true` even if `SUM(usedBytesCached)` alone is below limit.
2. **`upload_cors_origins` validation & RustFS sync:** Passing `"*"` or `"http://"` (in production) or `"javascript:alert(1)"` to `uploadCorsOrigins` MUST fail Zod validation with `400`, while valid origins merge with `APP_URL` in `PutBucketCorsCommand` without dropping `APP_URL`.
3. **SSRF & signature safety on outbound webhooks:** Registering `webhookUrl` pointing to `http://127.0.0.1`, `http://169.254.169.254`, `http://rustfs:9000`, or non-HTTPS URLs (in production) MUST be rejected, and `X-Zeno-Signature` must match `HMAC-SHA256(secret, "${timestamp}.${rawBody}")`.
4. **Overwrite of an active HLS video `(bucket_id, object_key)`:** Completing a new upload on the same `(bucket_id, object_key)` MUST mint a brand-new `assetId`, preserve the prior `media_assets` row until the new asset transitions or is cleaned up, and mark the superseded row `supersededAt` + enqueue derived deletion without breaking active playback prematurely.
5. **Derived asset cleanup across all delete paths:** `ObjectsService.deleteObjects`, `BucketsService.emptyBucket`, and `BucketsService.deleteBucket` MUST soft-delete/cancel matching `media_assets` & `media_jobs` and remove `<derivedPrefix>` objects from `MEDIA_DERIVED_BUCKET`.

---

### Task 1: Shared Schemas, Media Types & HMAC Canonical Helpers (`packages/shared`)

**Files:**
- Create: `packages/shared/src/types/media.ts`
- Create: `packages/shared/src/validation/media.schema.ts`
- Modify: `packages/shared/src/validation/bucket.schema.ts`
- Modify: `packages/shared/src/types/api.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/src/__tests__/media-schema.spec.ts`

**Interfaces:**
- Produces in `packages/shared`:
  - Schemas: `updateBucketMediaSettingsSchema`, `createMediaApiKeySchema`, `initMediaUploadSchema`, `completeMediaUploadSchema`, `triggerTranscodeSchema`, `signMediaUrlSchema`, `imageTransformOpsSchema`
  - Constants: `MEDIA_PRESETS` (`thumb`, `sm`, `md`, `lg`, `orig`), `HLS_RESOLUTION_LADDER` (`[360, 720, 1080]`)
  - Pure canonical helpers: `buildImageSignMessage(exp, opsB64, bucketName, key)`, `buildVideoHlsSignMessage(exp, assetId)`
  - DTOs: `MediaApiKeyDto`, `CreateMediaApiKeyResponseDto`, `MediaAssetDto`, `MediaJobDto`, `BucketDto` (extended with `autoTranscodeVideo`, `uploadCorsOrigins`, `cdnCorsOrigins`, `cdnEnabled`), `PlanDto` (extended with `allowVideoHls`, `maxVideoTranscodeBytes`, `maxVideoDurationSec`), `StorageOverviewDto` (extended with `totalDerivedBytes`).

- [ ] **Step 1: Write failing tests for shared media schemas and canonical signing helpers**

```ts
// packages/shared/src/__tests__/media-schema.spec.ts
import { describe, expect, it } from 'vitest';
import {
  buildImageSignMessage,
  buildVideoHlsSignMessage,
  createMediaApiKeySchema,
  initMediaUploadSchema,
  updateBucketMediaSettingsSchema,
} from '../index';

describe('media shared schemas', () => {
  it('rejects wildcard in uploadCorsOrigins while allowing valid origins', () => {
    expect(
      updateBucketMediaSettingsSchema.safeParse({ uploadCorsOrigins: ['*'] }).success,
    ).toBe(false);
    expect(
      updateBucketMediaSettingsSchema.safeParse({
        uploadCorsOrigins: ['https://shop.example.com'],
        cdnCorsOrigins: ['*'],
        autoTranscodeVideo: true,
      }).success,
    ).toBe(true);
  });

  it('rejects negative or non-positive quotas and caps safe integers cleanly', () => {
    expect(initMediaUploadSchema.safeParse({
      bucketId: '00000000-0000-4000-8000-000000000001',
      key: 'videos/demo.mp4',
      declaredSize: Number.MAX_SAFE_INTEGER + 100,
      contentType: 'video/mp4',
    }).success).toBe(false);
  });

  it('builds deterministic canonical HMAC messages', () => {
    expect(buildImageSignMessage(1800000000, 'eyJ3Ijo0MDB9', 'u12345678-media', 'a/b.png'))
      .toBe('s:1800000000:eyJ3Ijo0MDB9:u12345678-media:a/b.png');
    expect(buildVideoHlsSignMessage(1800000000, '00000000-0000-4000-8000-000000000009'))
      .toBe('vs:1800000000:00000000-0000-4000-8000-000000000009');
  });

  it('validates media API key scopes', () => {
    expect(createMediaApiKeySchema.safeParse({ name: 'web-app', scopes: ['upload', 'sign_url'] }).success).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @rustfs-cloud/shared test`
Expected: FAIL because `media.ts` and `media.schema.ts` do not exist yet.

- [ ] **Step 3: Implement media types, Zod schemas, bucket schema extensions, and canonical signers in `packages/shared`**

Implement `packages/shared/src/types/media.ts`, `packages/shared/src/validation/media.schema.ts`, update `packages/shared/src/validation/bucket.schema.ts` (including clamping `quotaBytes` / `declaredSize` <= `Number.MAX_SAFE_INTEGER` where appropriate), `packages/shared/src/types/api.ts`, and re-export in `packages/shared/src/index.ts`. Enforce strict origin URL parsing on `uploadCorsOrigins` (reject `*`, paths, query strings).

- [ ] **Step 4: Run shared tests and typecheck to verify pass**

Run: `pnpm --filter @rustfs-cloud/shared test && pnpm --filter @rustfs-cloud/shared typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/shared
git commit -m "feat(shared): add media engine schemas, DTOs, and canonical HMAC helpers"
```

---

### Task 2: Database Schema, Migration, Env Config & Seed Extensions (`apps/api`)

**Files:**
- Create: `apps/api/src/infrastructure/database/schema/media.ts`
- Modify: `apps/api/src/infrastructure/database/schema/enums.ts`
- Modify: `apps/api/src/infrastructure/database/schema/plans.ts`
- Modify: `apps/api/src/infrastructure/database/schema/buckets.ts`
- Modify: `apps/api/src/infrastructure/database/schema/index.ts`
- Modify: `apps/api/src/infrastructure/database/seed.ts`
- Modify: `apps/api/src/config/env.ts`
- Create: `apps/api/src/infrastructure/database/migrations/0001_media_engine.sql` (via `drizzle-kit generate`)
- Test: `apps/api/src/infrastructure/database/__tests__/schema-constraints.spec.ts`

**Interfaces:**
- Produces in `schema/media.ts`: `mediaApiKeys`, `mediaAssets`, `mediaJobs` Drizzle tables + relations.
- Produces in `env.ts`: `CDN_PUBLIC_ENDPOINT`, `MEDIA_DERIVED_BUCKET`, `MEDIA_SECRET_ENCRYPTION_KEY`, `MEDIA_CDN_HMAC_SECRET`, `MEDIA_INTERNAL_WEBHOOK_SECRET`, `MEDIA_CACHE_MAX_BYTES` (with production strict checks in `superRefine` forbidding dev/placeholder secrets).

- [ ] **Step 1: Write failing constraint tests for new tables, plan video limits, and production env validation**

Extend `apps/api/src/infrastructure/database/__tests__/schema-constraints.spec.ts` to assert new env vars reject dev placeholders in `NODE_ENV=production` and SQL constraint names/columns exist for `media_api_keys`, `media_assets`, `media_jobs`, `plans`, and `buckets`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @rustfs-cloud/api test -- schema-constraints.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement Drizzle schema, `env.ts` fields, `seed.ts` defaults (`free`: HLS disabled; `pro`: `1 GiB` / `1800s`), and generate migration**

Define enums (`mediaAssetKindEnum`, `mediaHlsStatusEnum`, `mediaJobTypeEnum`, `mediaJobStatusEnum`, `mediaKeyStatusEnum`) and tables cleanly with `bigint(..., { mode: 'number' })`, check constraints (`source_size_bytes > 0`, `derived_bytes >= 0`), and indexes on `(bucketId, objectKey, deletedAt)` and `(status, lockedAt)`. Generate Drizzle migration with `pnpm --filter @rustfs-cloud/api db:generate` and apply locally to verify. Add `*.webhookSecret` / `*.webhookSecretEncrypted` to Pino redaction in `apps/api/src/main.ts`.

- [ ] **Step 4: Run schema tests & migration verification**

Run: `pnpm --filter @rustfs-cloud/api db:migrate && pnpm --filter @rustfs-cloud/api db:seed && pnpm --filter @rustfs-cloud/api test -- schema-constraints.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/infrastructure/database apps/api/src/config/env.ts apps/api/src/main.ts
git commit -m "feat(api): add media engine tables, plan video limits, and env config"
```

---

### Task 3: RustFS Infrastructure Extensions (Derived Bucket, Multi-Origin CORS, Prefix Cleanup & Bucket Metadata Cache)

**Files:**
- Modify: `apps/api/src/infrastructure/rustfs/rustfs-s3.client.ts`
- Modify: `apps/api/src/infrastructure/rustfs/policy-builder.ts`
- Modify: `apps/api/src/infrastructure/redis/redis.service.ts`
- Test: `apps/api/src/infrastructure/rustfs/__tests__/rustfs-media-infra.spec.ts`

**Interfaces:**
- Produces in `RustfsS3Service`:
  - `ensureDerivedBucketExists(): Promise<void>` (idempotent bootstrap for `MEDIA_DERIVED_BUCKET` with `BlockPublicPolicy: true` and 1-day incomplete MPU lifecycle)
  - `syncBucketCors(bucketName: string, uploadCorsOrigins: string[]): Promise<void>` (always includes `APP_URL` + validated `uploadCorsOrigins`)
  - `headObject(bucketName: string, key: string): Promise<{ sizeBytes: number; etag: string | null; contentType: string | null }>`
  - `deleteObjectsByPrefix(bucketName: string, prefix: string): Promise<number>` (used for derived HLS prefix deletion)
- Produces in `RedisService`:
  - `lpushAndPublish(listKey: string, value: string): Promise<void>` (job wake-up helper)
  - `setBucketMediaMetaCache(bucketName: string, payload: string, ttlSec?: number): Promise<void>` and `invalidateBucketMediaMetaCache(bucketName: string): Promise<void>`

- [ ] **Step 1: Write failing tests for `syncBucketCors`, `ensureDerivedBucketExists`, `headObject`, and `deleteObjectsByPrefix`**

Verify mocked/live S3 commands ensure `APP_URL` is always preserved when updating `uploadCorsOrigins`, `headObject` maps `NotFound` cleanly to `OBJECT_NOT_FOUND`, and `deleteObjectsByPrefix` pages through and deletes all objects under `<derivedPrefix>`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @rustfs-cloud/api test -- rustfs-media-infra.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement `RustfsS3Service` and `RedisService` helpers**

Implement idempotent `ensureDerivedBucketExists` (called on `MediaModule.onModuleInit` cleanly without crashing unit tests when disabled), `syncBucketCors`, `headObject`, and `deleteObjectsByPrefix` inside `apps/api/src/infrastructure/rustfs/`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @rustfs-cloud/api test -- rustfs-media-infra.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/infrastructure/rustfs apps/api/src/infrastructure/redis
git commit -m "feat(api): add RustFS derived bucket, CORS sync, headObject, and Redis media helpers"
```

---

### Task 4: Derived Quota Accounting, Bucket Media Settings & Derived Cleanup in `BucketsService` and `ObjectsService`

**Files:**
- Modify: `apps/api/src/modules/buckets/buckets.service.ts`
- Modify: `apps/api/src/modules/buckets/buckets.controller.ts`
- Modify: `apps/api/src/modules/objects/objects.service.ts`
- Modify: `apps/api/src/modules/objects/objects.controller.ts`
- Test: `apps/api/src/modules/buckets/__tests__/buckets.service.spec.ts`
- Test: `apps/api/src/modules/objects/__tests__/objects.service.spec.ts`

**Interfaces:**
- Produces in `BucketsService`:
  - `updateBucketMediaSettings(userId: string, bucketId: string, input: UpdateBucketMediaSettingsInput, meta?: RequestMeta): Promise<BucketDto>`
  - `PATCH /api/buckets/:bucketId/media-settings`
  - Shared helper `getTenantTotalUsageBytes(txOrDb, userId): Promise<{ sourceUsedBytes: number; derivedBytes: number; totalBytes: number }>`
  - Derived cleanup hooks inside `emptyBucket`, `deleteBucket`, and `BucketsService.syncUserUsage` accounting for `derivedBytes`.
- Produces in `ObjectsService`:
  - `POST /api/buckets/:bucketId/objects/complete-put` (`completePut(userId, bucketId, input, meta)`)
  - Hook in `completeMultipart` when `bucket.autoTranscodeVideo === true` and object is a video key/contentType
  - `POST /api/buckets/:bucketId/objects/transcode` (`triggerManualTranscode(userId, bucketId, input, meta)`)
  - Derived asset soft-delete + cleanup inside `deleteObjects`

- [ ] **Step 1: Write failing tests for derived quota clamping in `syncUserUsage`, `updateBucketMediaSettings`, `completePut`, `triggerManualTranscode`, and derived cleanup on `deleteObjects`/`emptyBucket`/`deleteBucket`**

Include Review Focus cases #1 (derived bytes push `used + derived > limit` -> keeps `isOverQuota = true`), #2 (CORS update merges `APP_URL`), and #5 (all delete paths remove derived prefixes).

- [ ] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- buckets.service.spec.ts objects.service.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement `BucketsService` and `ObjectsService` changes**

Wrap `updateBucketMediaSettings` in `withUserLock`, run short TX #1 check, call `rustfsS3.syncBucketCors`, commit DB + invalidate Redis `media:meta:bucket:<rustfsBucketName>` & `overviewCacheKey`. In `completePut` / `completeMultipart` / `triggerManualTranscode`, enforce `plan.allowVideoHls`, `plan.maxVideoTranscodeBytes`, quota headroom (`~1.2x`), enqueue `media_jobs`, and `lpushAndPublish('media:jobs:notify', jobId)`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @rustfs-cloud/api test -- buckets.service.spec.ts objects.service.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/buckets apps/api/src/modules/objects
git commit -m "feat(api): integrate derived quota, CORS settings, and Dashboard HLS triggers"
```

---

### Task 5: `MediaModule` — API Keys, Encryption, Direct Media Uploads, Signing & Webhooks (`apps/api`)

**Files:**
- Create: `apps/api/src/common/crypto/aes-gcm.ts`
- Create: `apps/api/src/modules/media/media.module.ts`
- Create: `apps/api/src/modules/media/media-keys.service.ts`
- Create: `apps/api/src/modules/media/media-uploads.service.ts`
- Create: `apps/api/src/modules/media/media-signing.service.ts`
- Create: `apps/api/src/modules/media/media-webhooks.service.ts`
- Create: `apps/api/src/modules/media/guards/media-api-key.guard.ts`
- Create: `apps/api/src/modules/media/guards/internal-media-secret.guard.ts`
- Create: `apps/api/src/modules/media/media.controller.ts`
- Create: `apps/api/src/modules/media/internal-media.controller.ts`
- Modify: `apps/api/src/app.module.ts`
- Test: `apps/api/src/modules/media/__tests__/media.service.spec.ts`

**Interfaces:**
- JWT routes (Dashboard user):
  - `GET /api/media/keys`, `POST /api/media/keys`, `POST /api/media/keys/:keyId/rotate-webhook-secret`, `DELETE /api/media/keys/:keyId`
  - `GET /api/media/assets` (list assets/HLS job statuses per bucket)
- External App Media API Key routes (`MediaApiKeyGuard` via `Authorization: Bearer zeno_mk_...`):
  - `POST /api/v1/media/uploads/init` -> `{ assetId, method, uploadSession }`
  - `POST /api/v1/media/uploads/:assetId/complete` -> `{ asset, job }` (handles overwrite -> new `assetId` + marks previous asset `supersededAt` once ready/swapped)
  - `GET /api/v1/media/assets/:assetId` -> `MediaAssetDto`
  - `POST /api/v1/media/urls/sign` -> `{ url, expiresAt }` (generates `/s/...` or `/vs/...` CDN URLs)
- Internal Worker callback route (`InternalMediaSecretGuard` via `X-Zeno-Internal-Secret`):
  - `POST /api/internal/media/jobs/:jobId/complete` -> updates `derivedBytes`, `hlsStatus`, marks superseded asset for deletion, updates `isOverQuota` if needed, dispatches SSRF-checked HMAC webhook.

- [ ] **Step 1: Write failing tests covering AES-256-GCM round-trip, `MediaApiKeyGuard`, `uploads/init -> complete` overwrite behavior, URL HMAC generation, SSRF blocking on `webhookUrl`, and signed `X-Zeno-Signature` verification**

Include Review Focus #3 (SSRF rejection for `127.0.0.1`, `169.254.169.254`, `http://` in prod) and #4 (overwrite creates new `assetId` without prematurely breaking old active HLS asset).

- [ ] **Step 2: Run test to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- media.service.spec.ts`
Expected: FAIL

- [ ] **Step 3: Implement `aes-gcm.ts`, `MediaModule` services, guards, and controllers, and register in `AppModule`**

Implement `encryptSecret`/`decryptSecret` (`AES-256-GCM` with random 12-byte IV + auth tag), `MediaWebhooksService` (DNS/IP check blocking RFC1918/loopback/link-local before `fetch`, `X-Zeno-Timestamp` + `X-Zeno-Signature` HMAC-SHA256), `MediaUploadsService` (with `withUserLock`), and `MediaSigningService`.

- [ ] **Step 4: Run full `apps/api` suite, typecheck, and lint**

Run: `pnpm --filter @rustfs-cloud/api typecheck && pnpm --filter @rustfs-cloud/api lint && pnpm --filter @rustfs-cloud/api test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/api/src packages/shared
git commit -m "feat(api): add MediaModule with API keys, direct media uploads, signing, and webhooks"
```

---

## Self-Review Summary (Phase 1)
- Covered from Spec: `media_api_keys` (encrypted webhook secrets), `media_assets` (with `superseded_at` overwrite model), `media_jobs`, `plans` video limits, `buckets` CORS/transcode columns, `BucketsService` quota accounting (`used + derived`), RustFS derived bucket + CORS sync, Dashboard `complete-put` & manual transcode, External `v1/media/*` APIs, internal worker callback & SSRF-safe HMAC webhooks.
- All symbols match `packages/shared` exports and Phase 2 Rust contract.
