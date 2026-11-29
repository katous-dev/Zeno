# AGENTS.md — RustFS Multi-Tenant Cloud Admin

## 1. Project Overview

Build a multi-tenant, AWS S3-compatible Cloud Storage Admin Portal on top of **RustFS** (`rustfs/rustfs:1.0.4`, pinned — never use `:latest`).

- **Isolation Model:** Bucket-per-user (`1 IAM user` per verified tenant, fixed 10-char `bucket_prefix` `u<8hex>-`, IAM policy restricting access to `arn:aws:s3:::u<8hex>-*`).
- **Control Plane vs. Data Plane:** Web (`apps/web`) and API (`apps/api`) handle auth, quotas, metadata, and signing only. All file bytes flow directly between browser/SDK and RustFS via Presigned URLs and parallel Multipart Uploads.
- **Source of Truth:** Always consult `docs/rustfs_cloud_admin_master_spec.md` and `docs/rustfs_cloud_admin_material_design_3_preview.html` before making architectural changes.

## 2. Monorepo Structure & Commands

```text
apps/web/          Next.js (App Router), React, TypeScript, Tailwind, TanStack Table/Virtual
apps/api/          NestJS (Fastify adapter), Drizzle ORM, PostgreSQL 16+, Redis, @aws-sdk/client-s3, aws4fetch
services/media/    Unified Rust media service (`zeno-media`: `--mode gateway|worker`, Axum + image_ops + FFmpeg HLS)
packages/shared/   Shared Zod validation schemas, TypeScript types, API contracts, constants
infra/             docker-compose.dev.yml (local infra), docker-compose.prod.yml (full Docker), Caddyfile
docs/              Architecture, MVP roadmap, audit resolutions, engineering guidelines
```

- **Local Development:** `pnpm infra:up` (Postgres, Redis, RustFS `1.0.4`, Mailpit; add `--profile media` to run `media-gateway` on `:8080` and `media-worker`) → `pnpm dev` (runs `web` and `api` natively via Turborepo with hot reload).
- **Production Deploy:** `pnpm prod:up` (runs full stack in isolated internal Docker network; only Caddy exposes ports `80/443`).
- **Verification:** Always run typecheck, lint, and affected tests (`pnpm typecheck`, `pnpm lint`, `pnpm test`) before finishing a task.

## 3. Core Engineering Workflow Rules

1. **Read First, Zero Assumptions:** Always read existing files, Drizzle schemas, shared Zod types, and state stores before generating or editing code. Never guess prop names, DTO fields, or API routes.
2. **Modular & Single-Responsibility:** Keep files small and focused. Put Next.js feature logic in `apps/web/src/features/<domain>/` and keep `apps/web/src/app/` route files thin. Put all RustFS SDK/SigV4 calls exclusively inside `apps/api/src/infrastructure/rustfs/`.
3. **Shared Contracts Only:** Define all DTO validation schemas and response shapes (`PaginatedResponse<T>`, `ApiErrorResponse`) once in `packages/shared` and import them in both `web` and `api`.
4. **Error Isolation:** Never leak raw `@aws-sdk/client-s3` or `aws4fetch` exceptions to controllers. Catch and map them to `StorageDomainError` inside `infrastructure/rustfs/`.

## 4. Non-Negotiable Architecture & Security Invariants

### RustFS & S3 Integration
- **Dual S3Client Singletons:** Maintain two singleton `S3Client` instances in `rustfs-s3.client.ts`, BOTH with `forcePathStyle: true`:
  - `RUSTFS_INTERNAL_ENDPOINT` (`http://localhost:9000` dev, `http://rustfs:9000` prod) for internal S3 & Admin calls.
  - `RUSTFS_PUBLIC_ENDPOINT` (`http://localhost:9000` dev, `https://s3.<domain>` prod) strictly for signing Presigned URLs returned to browsers.
- **No Root Credentials:** Backend uses a dedicated least-privilege RustFS admin credential (verify `add-user`, `set-user-or-group-policy`, `add-service-account` with `targetUser`, `delete-service-account`, and `SetBucketQuota` via Phase 1 Integration Smoke Test).
- **No `s3:ListAllMyBuckets` or `s3:CreateBucket`:** Tenants never receive these permissions. Web lists buckets from PostgreSQL; bucket creation/deletion is proxied through Backend API.
- **New Bucket Defaults:** Every newly created bucket MUST automatically configure:
  1. `PublicAccessBlock` enabled (`is_public_read = false`).
  2. Hard Bucket Quota synced to RustFS.
  3. Lifecycle rule `AbortIncompleteMultipartUpload` after 1 day.
  4. CORS rule with `AllowedOrigins: [APP_URL]`, `AllowedMethods: ["GET", "PUT", "HEAD"]`, `AllowedHeaders: ["*"]`, and `ExposeHeaders: ["ETag"]`.
- **Compensating Rollback:** If setting quota/CORS/DB fails after creating a bucket on RustFS, immediately delete the newly created bucket on RustFS before returning an error.

### Bucket Naming, Soft Delete & Quotas
- **Validation:** `display_name` must match `^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$` (3–40 chars) and reject `--`. Combined with 10-char `bucket_prefix` (`u<8hex>-`), `rustfs_bucket_name` is always 13–50 chars.
- **Partial Unique Indexes:** Both `(user_id, display_name)` and `rustfs_bucket_name` use partial unique indexes (`WHERE deleted_at IS NULL`) — never a table-wide unique constraint on `rustfs_bucket_name`.
- **Delete & Empty Bucket:** Reject `DELETE /buckets/:id` with `409 BUCKET_NOT_EMPTY` if objects or multipart uploads exist. `Empty Bucket` must loop `ListObjectsV2` + batch `DeleteObjects` (max 1,000/call) AND `ListMultipartUploads` + `AbortMultipartUpload`. On `DeleteBucket`, revoke all active `access_keys` scoped to `bucket_id` on RustFS (`delete-service-account`) and PostgreSQL (`status = 'revoked'`), and set `deleted_at = now()` only after RustFS confirms deletion.
- **Quota Concurrency & Downgrades:** Lock `SELECT ... FROM users WHERE id = $1 FOR UPDATE` before checking `SUM(buckets.quota_bytes)`. When clearing `is_over_quota = false` after usage drops, ensure `SUM(buckets.quota_bytes) <= effective_plan_limit` (rebalance/shrink first if needed) BEFORE restoring Hard Bucket Quota on RustFS.

### Multipart Upload & File Safety
- **Size Enforcement:** In `POST /objects/multipart/init`, verify `declaredSize <= plan.maxFileSizeBytes` and store `{ userId, bucketId, declaredSize, partSize, maxParts }` in Redis (`mpu:<uploadId>`, TTL 24h).
- **Exact Last-Part Length:** In `POST /objects/multipart/sign-part`, enforce `1 <= partNumber <= maxParts` and sign exact `Content-Length`:
  `partNumber === maxParts ? declaredSize - partSize * (maxParts - 1) : partSize`.
- **Safe Downloads & Keys:** Reject keys starting with `/`, containing `//`, `../`, null bytes, or control chars. Always set sanitized `ResponseContentDisposition: attachment; filename="..."` on download Presigned GET URLs. Serve S3 public files on a separate domain from `app.` to prevent Stored XSS.

### Auth, Sessions, Secrets & Tenant Suspension
- **PostgreSQL Persistence:** Store `auth_sessions` and `auth_tokens` in PostgreSQL (Redis runs `--save ""` as pure cache). Use Mailpit locally and `MailProvider` (Resend/SES) in production; rate-limit outgoing mail in Redis (1/60s).
- **Lazy IAM Provisioning:** Create the tenant's RustFS IAM User only after email verification and stamp `users.iam_provisioned_at` for idempotent retries.
- **Zero Secret Leakage:** Never store `secretKey` in PostgreSQL. Never cache `POST /access-keys` responses in Redis (use `SET lock:key:<userId>:<idemKey> 1 NX EX 30` only to prevent double-clicks). Redact `authorization`, `cookie`, `password`, `passwordHash`, `secretKey`, `secretAccessKey`, `refreshToken`, `apiKey`, `webhookSecret`, and `webhookSecretEncrypted` in Fastify Pino logger.
- **CSRF & Multi-Tab Refresh:** Refresh cookie MUST use `HttpOnly; Secure; SameSite=Lax; Path=/api/auth`. Enforce CORS `credentials: true` with exact `APP_URL` and validate `Origin === APP_URL` on `/api/auth/refresh` and `/api/auth/logout`. Frontend `api-client.ts` serializes refreshes with `navigator.locks`; Backend grants a 5-second grace window for recently rotated tokens with matching IP + User-Agent before triggering `auth.token_reuse_detected` (which revokes all sessions + 15m Redis JWT blacklist).
- **Full Tenant Suspension:** Suspending a user MUST: (1) revoke all `auth_sessions` + add 15m Redis JWT blacklist; (2) disable IAM User & attach Explicit Deny policy on `arn:aws:s3:::u<8hex>-*`; (3) delete Public Bucket Policies & re-enable `PublicAccessBlock` on all their public buckets (keep Private on reactivation).

### Media Engine & CDN Pipeline (`services/media`)
- **Two-Mode Rust Containers:** `services/media` builds a single `zeno-media` binary deployed as two isolated containers with explicit `mem_limit`/`cpus`:
  - `media-gateway` (`--mode gateway`, port `8080`, behind `{$CDN_DOMAIN}` with Caddy `flush_interval -1`): synchronous image transforms (`WebP`/`AVIF`/`JPEG`/`PNG`), EXIF/GPS stripping after orientation normalization, HLS/poster serving, HMAC URL verification, and optional Disk LRU cache (`MEDIA_CACHE_DIR` / `MEDIA_CACHE_MAX_BYTES`).
  - `media-worker` (`--mode worker`, isolated scratch volume `/var/lib/zeno-media-tmp`, `WORKER_CONCURRENCY=1`, `FFMPEG_THREADS=2`): async FFmpeg HLS adaptive ladder (`<= sourceHeight` from `[360p, 720p, 1080p]`, no upscaling) + `poster.webp` generation, cleaning `<jobId>` temp directories on drop/finally.
- **Isolated Derived Bucket (`MEDIA_DERIVED_BUCKET`):** Derived HLS/poster artifacts are stored in a dedicated hidden system bucket (`MEDIA_DERIVED_BUCKET`, default `zeno-media-derived`), ensured at API bootstrap via `ensureDerivedBucketExists()` with `PublicAccessBlock` enabled and 1-day incomplete MPU lifecycle. Tenants never receive direct IAM access to `MEDIA_DERIVED_BUCKET`; keys are scoped as `<userId>/<bucketId>/<assetId>/...`.
- **Separate Upload vs. CDN CORS:** Bucket `upload_cors_origins` (merged with `APP_URL`, wildcard `*` strictly rejected) syncs to RustFS `PutBucketCors` for direct browser `PUT`/`GET`/`HEAD` uploads on `s3.`, completely separate from `cdn_cors_origins` (supports `*` or explicit origins) enforced by `media-gateway` for `GET`/`HEAD`/`OPTIONS` on `cdn.`.
- **Durable Postgres Jobs + Redis Wake-Up:** Because Redis runs as pure cache (`--save "" --maxmemory-policy allkeys-lru`), `media_jobs` in PostgreSQL is the durable source of truth. Workers claim jobs atomically with `FOR UPDATE OF j SKIP LOCKED`, extend `locked_at` via heartbeat, reclaim stale locks after 15 minutes, and use Redis `LPUSH`/`BRPOP media:jobs:notify` strictly as a fast wake-up signal.
- **Derived Quota & Non-Blocking CDN Reads:** Tenant effective usage is `SUM(buckets.used_bytes_cached) + SUM(media_assets.derived_bytes WHERE deleted_at IS NULL)` against `effectiveStorageLimitBytes` (while `buckets.quotaBytes` remains the source bucket Hard Quota on RustFS). Setting `is_over_quota = true` blocks new uploads, bucket creation, and new transcode jobs, **but MUST NOT block CDN reads** (`media-gateway` blocks `cdn.` reads only when `users.status = 'suspended'`, `buckets.deleted_at IS NOT NULL`, or `buckets.cdn_enabled = false`). Overwriting a video creates a new `assetId` and supersedes/cleans the old derived prefix only after replacement succeeds; deleting objects/buckets cleans up `derived_prefix` in `MEDIA_DERIVED_BUCKET`.
- **CDN Security Headers & Magic-Byte Enforcement:** Every response on `cdn.` MUST set `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`, and `cdn.` MUST stay on a separate domain from `APP_URL`. `media-gateway` inspects magic bytes before decoding or serving: only raster images (`jpeg`, `png`, `webp`, `avif`, `gif`) are transformed/served `inline`, decompression-bomb bounds (`max_input_bytes`, `max_source_pixels`, `max_output_dim`, transform semaphore) are enforced, and active/unsafe files (`.svg`, `.html`, `.js`, `.xml`, unknown) return `415` on transform routes and are forced to `Content-Type: application/octet-stream` + `Content-Disposition: attachment` on `/p/orig/...`. Public buckets return `Cache-Control: public, max-age=31536000, immutable`; private buckets require HMAC-SHA256 `/s/...` or `/vs/...` URLs (with `.m3u8` token rewriting) and return `Cache-Control: private, no-store`.
- **Media API Keys & Webhooks:** External apps authenticate `/api/v1/media/*` with `Bearer zeno_mk_...` tokens stored as SHA-256 `key_hash` with AES-256-GCM encrypted `webhook_secret_encrypted` (`MEDIA_SECRET_ENCRYPTION_KEY`) and 1-time secret reveal on create/rotate. Outgoing webhooks validate URLs against SSRF (blocking private/loopback IPs and requiring HTTPS in production) and sign payloads with `X-Zeno-Timestamp` and `X-Zeno-Signature`; worker completion callbacks to `/api/internal/media/jobs/:jobId/complete` require `X-Zeno-Internal-Secret` (`MEDIA_INTERNAL_WEBHOOK_SECRET`).

## 5. Frontend UI/UX Standards (Material Design 3)

- **Design System:** Strictly follow **Google Material Design 3** — clean flat tonal surfaces (`Surface` → `Surface Container Low/High`), Material You color roles, Light/Dark mode support. Never use neon glows, heavy drop shadows, or "AI-style" gradients.
- **Layout & Density:** 3-zone layout (Navigation Rail + Top Bar with global search + Main area with Right Side Sheet Inspector). Use Monospace font with 1-click Copy for bucket names, endpoints, ARNs, and Access Keys.
- **Performance:** Paginate S3 objects via `ContinuationToken` (50–100/page) with TanStack Table + `@tanstack/react-virtual`. Upload Queue caps concurrency at 3–4 parts/file and 2 files simultaneously, retries failed parts with exponential backoff, and calls `AbortMultipartUpload` on cancel. Match Skeleton heights to prevent CLS.

## 6. Resource & Production Ops Rules

- **Database Pool:** Cap `pg.Pool` at `max: 15`, `idleTimeoutMillis: 30_000`. Run nightly housekeeping cron to prune expired `auth_tokens` (>7d) and `auth_sessions` (>30d).
- **Graceful Shutdown:** Enable `app.enableShutdownHooks()` in NestJS and cleanly close `pg.Pool` and Redis on `SIGTERM`.
- **Docker Production:** Use `node:22-alpine`, `turbo prune`, Next.js `output: 'standalone'`, explicit `mem_limit`/`cpus` per container, and Redis `--maxmemory 128mb --maxmemory-policy allkeys-lru --save ""`. Never expose Postgres, Redis, or RustFS Console (`9001`) externally.
