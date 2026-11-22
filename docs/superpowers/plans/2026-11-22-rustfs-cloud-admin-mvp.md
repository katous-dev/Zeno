# RustFS Multi-Tenant Cloud Admin MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a production-ready multi-tenant S3 object storage Control Plane and Material Design 3 Web Portal on top of RustFS (`Bucket-per-user` isolation) with strict quota enforcement, presigned/multipart direct browser transfers, derived Service Account keys, and 3-layer tenant suspension.

**Architecture:** `pnpm` + Turborepo monorepo with `packages/shared` (Zod contracts & API types), `apps/api` (NestJS on Fastify + Drizzle PostgreSQL + Redis + AWS SDK v3 / `aws4fetch` talking to `rustfs/rustfs:1.0.4`), and `apps/web` (Next.js App Router + TanStack Query/Table/Virtual + Material Design 3). Control Plane handles auth, IAM/policy provisioning, quota locking, and presigning; Data Plane streams bytes directly between browser/SDK and RustFS.

**Tech Stack:** TypeScript 5.x (strict), Node.js 22+, `pnpm` workspaces, Turborepo, Next.js 15 (App Router, `output: 'standalone'`), Tailwind CSS, TanStack Query v5, TanStack Table v8, `@tanstack/react-virtual`, NestJS 11 (`@nestjs/platform-fastify`), Drizzle ORM + `pg` (`Pool max: 15`), `ioredis`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `aws4fetch`, Argon2 (`node-rs/argon2` or `argon2`), Vitest, Playwright, Docker Compose, Caddy 2.

**Spec:** `docs/rustfs_cloud_admin_master_spec.md` (UI reference mockup: `docs/rustfs_cloud_admin_material_design_3_preview.html`)

## Global Constraints

- Pin RustFS image to `rustfs/rustfs:1.0.4` in all Compose files; never use `:latest`.
- Both `S3Client` instances (`RUSTFS_INTERNAL_ENDPOINT` and `RUSTFS_PUBLIC_ENDPOINT`) MUST set `forcePathStyle: true` and reuse Keep-Alive connections.
- Tenant `bucket_prefix` is fixed at 10 chars (`u<8hex>-`); `display_name` matches `^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$` (3–40 chars), forbids `--` and IPv4 format; resulting `rustfs_bucket_name` is 13–50 chars.
- Never grant `s3:ListAllMyBuckets` in tenant IAM policies.
- Never store plaintext `secretKey` in PostgreSQL, Redis, or logs; Pino logger in `apps/api/src/main.ts` MUST redact `req.headers.authorization`, `req.headers.cookie`, `*.password`, `*.passwordHash`, `*.secretKey`, `*.refreshToken`.
- Redis runs pure cache (`--maxmemory 128mb --maxmemory-policy allkeys-lru --save ""`); durable auth tokens and refresh sessions live in PostgreSQL (`auth_sessions`, `auth_tokens`) hashed with SHA-256.
- Access Token JWT TTL is `15m`; Refresh Token cookie uses `HttpOnly; Secure; SameSite=Lax; Path=/api/auth` (`Secure` disabled only when `NODE_ENV === 'development'` over `http://localhost`), and `POST /api/auth/refresh` + `POST /api/auth/logout` verify `Origin === APP_URL`.
- PostgreSQL `pg.Pool` sets `max: 15`, `idleTimeoutMillis: 30_000`, `connectionTimeoutMillis: 5_000`, and closes cleanly with Redis on `SIGTERM` (`app.enableShutdownHooks()`).

## Review Focus

- Vietnamese/Unicode filenames with quotes or CRLF (`Báo cáo "Q4"\r\n2026.pdf`) passed to `signGetObject(..., { download: true })` must strip `\r`, `\n`, `"`, `\` in the ASCII fallback and emit RFC 5987 `filename*=UTF-8''...` without throwing header errors (tested in Task 3).
- Exact-multiple file size in Multipart Upload (`declaredSize = 16_777_216`, `partSize = 8_388_608`, `maxParts = 2`) must compute `expectedContentLength = 8_388_608` (not `0`) for the final part (tested in Task 7).
- Two concurrent `POST /api/buckets` requests racing for the user's last `10 GiB` of plan quota must serialize on `SELECT ... FROM users WHERE id = $1 FOR UPDATE` so one succeeds and one returns `403 QUOTA_EXCEEDED` with zero orphan buckets on RustFS (tested in Task 6).
- Calling `POST /api/objects/multipart/init` with `declaredSize < 5_242_880` (5 MiB S3 floor) must fail upfront with `400 VALIDATION_ERROR` instead of failing at `CompleteMultipartUpload` with `EntityTooSmall` (tested in Task 7).
- Deleting virtual folder `banners/` when sibling prefix `banners-2026/hero.png` exists must list/delete strictly `Prefix: 'banners/'` so `banners-2026/hero.png` remains intact (tested in Task 7).

---

## Planned File Map

```text
rustfs-cloud/
├── .gitignore
├── .env.example
├── package.json
├── pnpm-workspace.yaml
├── turbo.json
├── tsconfig.base.json
├── infra/
│   ├── docker-compose.dev.yml
│   ├── docker-compose.prod.yml
│   └── caddy/Caddyfile
├── packages/shared/
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts
│       ├── types/api.ts
│       ├── validation/bucket.schema.ts
│       ├── validation/object.schema.ts
│       ├── validation/auth.schema.ts
│       ├── validation/access-key.schema.ts
│       ├── validation/admin.schema.ts
│       └── __tests__/validation.spec.ts
├── apps/api/
│   ├── Dockerfile
│   ├── package.json
│   ├── tsconfig.json
│   ├── drizzle.config.ts
│   └── src/
│       ├── main.ts
│       ├── app.module.ts
│       ├── config/env.ts
│       ├── common/
│       │   ├── errors/app.error.ts
│       │   ├── filters/global-exception.filter.ts
│       │   ├── guards/jwt-auth.guard.ts
│       │   ├── guards/roles.guard.ts
│       │   └── guards/origin-csrf.guard.ts
│       ├── infrastructure/
│       │   ├── database/
│       │   │   ├── database.module.ts
│       │   │   ├── schema/{enums,plans,users,auth,buckets,access-keys,audit-logs,index}.ts
│       │   │   ├── migrations/
│       │   │   └── seed.ts
│       │   ├── redis/redis.service.ts
│       │   ├── mail/{mail.interface,smtp-mail.provider,resend-mail.provider,mail.module}.ts
│       │   └── rustfs/
│       │       ├── storage.errors.ts
│       │       ├── policy-builder.ts
│       │       ├── rustfs-s3.client.ts
│       │       ├── rustfs-admin.client.ts
│       │       ├── rustfs.module.ts
│       │       └── __tests__/{policy-builder.spec,rustfs.smoke.spec}.ts
│       └── modules/
│           ├── audit-logs/{audit-logs.service,audit-logs.controller,audit-logs.module}.ts
│           ├── auth/{auth.service,auth.controller,auth.module,__tests__/auth.service.spec.ts}
│           ├── buckets/{buckets.service,buckets-usage.cron,buckets.controller,buckets.module,__tests__/buckets.service.spec.ts}
│           ├── objects/{objects.service,objects.controller,objects.module,__tests__/objects.service.spec.ts}
│           ├── access-keys/{access-keys.service,access-keys.cron,access-keys.controller,access-keys.module,__tests__/access-keys.service.spec.ts}
│           └── admin/{admin.service,housekeeping.cron,admin.controller,admin.module,__tests__/admin.service.spec.ts}
└── apps/web/
    ├── Dockerfile
    ├── next.config.ts
    ├── package.json
    └── src/
        ├── app/
        │   ├── globals.css
        │   ├── layout.tsx
        │   ├── (auth)/{login,register,verify-email,forgot-password,reset-password}/page.tsx
        │   ├── (portal)/{layout.tsx,overview/page.tsx,buckets/page.tsx,buckets/[bucketName]/page.tsx,access-keys/page.tsx}
        │   └── (admin)/{layout.tsx,system/page.tsx,tenants/page.tsx,audit-logs/page.tsx}
        ├── components/{app-shell,top-bar,side-sheet,copy-field,quota-bar,skeleton-row}.tsx
        ├── features/
        │   ├── buckets/{create-bucket-modal,empty-bucket-modal,bucket-quota-modal}.tsx
        │   ├── objects/{object-table,upload-queue-store,upload-queue-widget,object-inspector}.tsx
        │   ├── access-keys/{create-key-modal,one-time-secret-modal}.tsx
        │   └── admin/{tenant-quota-modal}.tsx
        └── lib/{api-client.ts,formatters.ts,__tests__/api-client.spec.ts}
```

---

### Task 1: Monorepo Workspace, Local Dev Infra & Shared Zod Contracts (`packages/shared`)

**Files:**
- Create: `.gitignore`, `.env.example`, `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`
- Create: `infra/docker-compose.dev.yml`
- Create: `packages/shared/package.json`, `packages/shared/tsconfig.json`, `packages/shared/src/index.ts`
- Create: `packages/shared/src/types/api.ts`
- Create: `packages/shared/src/validation/{bucket.schema,object.schema,auth.schema,access-key.schema,admin.schema}.ts`
- Test: `packages/shared/src/__tests__/validation.spec.ts`

**Interfaces:**
- Consumes: none (root foundation)
- Produces:
  - `PaginatedResponse<T>`, `ApiErrorResponse`, `ErrorCode`
  - `bucketDisplayNameSchema: ZodEffects<ZodString>` (`3..40` chars, `^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$`, no `--`, not IPv4 `^\d+(\.\d+){3}$`)
  - `objectKeySchema: ZodEffects<ZodString>` (`1..1024` bytes, rejects leading `/`, `//`, `../`, trailing `/..`, and `[\x00-\x1f\x7f]`)
  - `folderPrefixSchema: ZodEffects<ZodString>` (normalizes and requires trailing `/`)
  - DTO schemas: `registerSchema`, `loginSchema`, `createBucketSchema`, `initMultipartSchema`, `signPartSchema`, `createAccessKeySchema`, `updateTenantQuotaSchema`

- [ ] **Step 1: Initialize Git repository, workspace configs, and `infra/docker-compose.dev.yml`**

Run `git init`. Configure root `package.json` scripts (`infra:up`, `infra:down`, `dev`, `build`, `test`, `prod:up`, `prod:down`) per Spec §9.1. In `infra/docker-compose.dev.yml`, bind all ports to `127.0.0.1`: PostgreSQL 16 (`5432`), Redis 7 (`6379`, command `redis-server --maxmemory 128mb --maxmemory-policy allkeys-lru --save ""`), `rustfs/rustfs:1.0.4` (`9000` API, `9001` Console), and `axllent/mailpit:v1.21` (`1025` SMTP, `8025` UI).

- [ ] **Step 2: Write failing unit tests in `packages/shared/src/__tests__/validation.spec.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { bucketDisplayNameSchema, initMultipartSchema, objectKeySchema } from '../index';

describe('shared validation schemas', () => {
  it('accepts valid 3-40 char DNS bucket names and rejects 1-2 char, --, uppercase, underscores, IP', () => {
    expect(bucketDisplayNameSchema.safeParse('app').success).toBe(true);
    expect(bucketDisplayNameSchema.safeParse('static-assets-2026').success).toBe(true);
    expect(bucketDisplayNameSchema.safeParse('a').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('db').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('my--bucket').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('192.168.1.1').success).toBe(false);
    expect(bucketDisplayNameSchema.safeParse('-leading').success).toBe(false);
  });

  it('rejects path traversal, leading slash, double slash, and control chars in object keys', () => {
    expect(objectKeySchema.safeParse('banners/hero.webp').success).toBe(true);
    expect(objectKeySchema.safeParse('/leading.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('a//b.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('a/../secret.txt').success).toBe(false);
    expect(objectKeySchema.safeParse('bad\x00name.txt').success).toBe(false);
  });

  it('rejects multipart init below 5 MiB S3 minimum', () => {
    expect(initMultipartSchema.safeParse({ key: 'big.bin', contentType: 'application/octet-stream', declaredSize: 5_242_879 }).success).toBe(false);
    expect(initMultipartSchema.safeParse({ key: 'big.bin', contentType: 'application/octet-stream', declaredSize: 5_242_880 }).success).toBe(true);
  });
});
```

- [ ] **Step 3: Run shared test suite to verify failure**

Run: `pnpm --filter @rustfs-cloud/shared test`
Expected: FAIL with missing module exports.

- [ ] **Step 4: Implement `packages/shared` types and Zod validation modules**

Implement `PaginatedResponse<T>` and `ApiErrorResponse` in `src/types/api.ts` (Spec §7.3) and all Zod schemas in `src/validation/*.ts`, re-exporting from `src/index.ts`.

- [ ] **Step 5: Run shared test suite and verify local Docker infra boots**

Run: `pnpm --filter @rustfs-cloud/shared test && pnpm infra:up && docker compose -f infra/docker-compose.dev.yml ps`
Expected: Vitest PASS; all 4 containers (`postgres`, `redis`, `rustfs`, `mailpit`) running healthy.

- [ ] **Step 6: Commit**

```bash
git add .gitignore .env.example package.json pnpm-workspace.yaml turbo.json tsconfig.base.json infra/docker-compose.dev.yml packages/shared pnpm-lock.yaml
git commit -m "chore: bootstrap monorepo, dev infra, and shared zod contracts"
```

---

### Task 2: NestJS Fastify Bootstrap, Pino Redact, Redis & Drizzle PostgreSQL Schema + Seed (`apps/api`)

**Files:**
- Create: `apps/api/package.json`, `apps/api/tsconfig.json`, `apps/api/drizzle.config.ts`
- Create: `apps/api/src/config/env.ts`, `apps/api/src/main.ts`, `apps/api/src/app.module.ts`
- Create: `apps/api/src/common/errors/app.error.ts`, `apps/api/src/common/filters/global-exception.filter.ts`
- Create: `apps/api/src/infrastructure/redis/redis.service.ts`
- Create: `apps/api/src/infrastructure/database/database.module.ts`
- Create: `apps/api/src/infrastructure/database/schema/{enums,plans,users,auth,buckets,access-keys,audit-logs,index}.ts`
- Create: `apps/api/src/infrastructure/database/seed.ts`
- Test: `apps/api/src/infrastructure/database/__tests__/schema-constraints.spec.ts`

**Interfaces:**
- Consumes: `@rustfs-cloud/shared` (`ApiErrorResponse`, `ErrorCode`)
- Produces:
  - `EnvConfig` (`loadEnv(): EnvConfig`)
  - `AppError(code: ErrorCode, status: number, message: string, details?: Record<string, unknown>)`
  - `DRIZZLE_DB` token (`NodePgDatabase<typeof schema>`) + `PG_POOL` (`Pool` with `max: 15`)
  - `RedisService` (`get`, `setEx`, `setNxEx`, `del`, `eval`)
  - All Drizzle table exports (`plans`, `users`, `authSessions`, `authTokens`, `buckets`, `accessKeys`, `auditLogs`)

- [ ] **Step 1: Write failing DB constraint integration test in `schema-constraints.spec.ts`**

```ts
import { describe, expect, it } from 'vitest';

describe('database schema constraints', () => {
  it('allows recreating a bucket with the same displayName and rustfsBucketName after soft-deleting the previous row', async () => {
    // 1. Insert user with bucketPrefix 'u11223344-'
    // 2. Insert bucket { displayName: 'media', rustfsBucketName: 'u11223344-media', deletedAt: new Date() }
    // 3. Insert active bucket { displayName: 'media', rustfsBucketName: 'u11223344-media', deletedAt: null } -> succeeds
    // 4. Insert second active bucket with same rustfsBucketName -> throws unique violation uq_buckets_rustfs_name_active
  });

  it('rejects uppercase email via chk_users_email_lower', async () => {
    // Insert user with email 'Admin@Test.com' -> throws check violation chk_users_email_lower
  });
});
```

- [ ] **Step 2: Run DB constraint test to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- schema-constraints`
Expected: FAIL because schema and migrations do not exist yet.

- [ ] **Step 3: Implement Fastify bootstrap, Pino redaction, `pg.Pool`, Drizzle schemas, migration, and `seed.ts`**

Copy the 7 Drizzle schema definitions from Spec §4.1–4.7. Generate SQL migration with `drizzle-kit generate`, and append `INCLUDE (quota_bytes, used_bytes_cached)` to `idx_buckets_user_active` in the migration SQL. Implement `main.ts` with `FastifyAdapter({ logger: { redact: [...] } })` (Spec §6.3) and `app.enableShutdownHooks()`. Implement `seed.ts` upserting `free` (`5 GiB`, `3` buckets, `2` keys, `100 MiB` file), `pro` (`100 GiB`, `20` buckets, `10` keys, `5 GiB` file), and initial `super_admin` from env.

- [ ] **Step 4: Run migration, seed, and DB constraint test**

Run: `pnpm --filter @rustfs-cloud/api db:migrate && pnpm --filter @rustfs-cloud/api db:seed && pnpm --filter @rustfs-cloud/api test -- schema-constraints`
Expected: Migration applies cleanly, seed succeeds idempotently, Vitest PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api pnpm-lock.yaml
git commit -m "feat(api): setup fastify, pino redaction, redis, and drizzle schema with seed"
```

---

### Task 3: RustFS Policy Builder, Dual `S3Client`, SigV4 Admin Client & Smoke Test (`infrastructure/rustfs`)

**Files:**
- Create: `apps/api/src/infrastructure/rustfs/storage.errors.ts`
- Create: `apps/api/src/infrastructure/rustfs/policy-builder.ts`
- Create: `apps/api/src/infrastructure/rustfs/rustfs-s3.client.ts`
- Create: `apps/api/src/infrastructure/rustfs/rustfs-admin.client.ts`
- Create: `apps/api/src/infrastructure/rustfs/rustfs.module.ts`
- Test: `apps/api/src/infrastructure/rustfs/__tests__/policy-builder.spec.ts`
- Test: `apps/api/src/infrastructure/rustfs/__tests__/rustfs.smoke.spec.ts`

**Interfaces:**
- Consumes: `EnvConfig`, `AccessKeyScope`
- Produces:
  - `StorageDomainError` (`code: 'BUCKET_NOT_EMPTY' | 'QUOTA_EXCEEDED' | 'STORAGE_UNAVAILABLE' | 'OBJECT_NOT_FOUND'`)
  - `buildTenantIamPolicy(bucketPrefix: string): IamPolicyDocument`
  - `buildSuspendDenyPolicy(bucketPrefix: string): IamPolicyDocument`
  - `buildServiceAccountSessionPolicy(bucketPrefix: string, scope: 'read_only' | 'write_only' | 'read_write', rustfsBucketName?: string): IamPolicyDocument`
  - `buildContentDispositionAttachment(rawFilename: string): string`
  - `RustfsS3Service`: `createBucketWithDefaults(bucketName)`, `deleteBucket(bucketName)`, `isBucketEmpty(bucketName): Promise<boolean>`, `emptyBucketAll(bucketName): Promise<void>`, `setPublicReadPolicy(bucketName, enabled: boolean)`, `listObjectsPage(...)`, `putZeroByteFolder(bucketName, prefix)`, `deleteByKeysOrPrefix(...)`, `signPutObject(...)`, `signGetObject(bucketName, key, opts: { download?: boolean; expiresInSec?: number })`, `initMultipart(...)`, `signUploadPart(bucketName, key, uploadId, partNumber, expectedContentLength)`, `completeMultipart(...)`, `abortMultipart(...)`
  - `RustfsAdminService`: `upsertIamUser(iamUser, secretKey)`, `setIamUserStatus(iamUser, enabled: boolean)`, `attachUserPolicy(iamUser, policyName, policyDoc)`, `createServiceAccount(params: { targetUser: string; accessKey: string; secretKey: string; policyDoc: IamPolicyDocument; expiresAt?: Date; name: string })`, `deleteServiceAccount(accessKeyId)`, `setBucketHardQuota(bucketName, quotaBytes)`, `getBucketUsage(bucketName): Promise<{ usedBytes: number; objectCount: number }>`, `checkClusterHealth(): Promise<{ healthy: boolean }>`

- [ ] **Step 1: Write failing unit tests in `policy-builder.spec.ts` and smoke test in `rustfs.smoke.spec.ts`**

```ts
// policy-builder.spec.ts
it('never includes s3:ListAllMyBuckets and scopes strictly to bucketPrefix*', () => {
  const doc = buildTenantIamPolicy('u9f8a2b1c-');
  const actions = doc.Statement.flatMap((s) => s.Action);
  expect(actions).not.toContain('s3:ListAllMyBuckets');
  expect(actions).not.toContain('s3:*');
  expect(doc.Statement[0].Resource).toEqual(['arn:aws:s3:::u9f8a2b1c-*']);
});

it('sanitizes CRLF, quotes, backslashes, and encodes Vietnamese UTF-8 filenames in Content-Disposition', () => {
  const header = buildContentDispositionAttachment('Báo cáo "Q4"\r\n2026\\.pdf');
  expect(header).not.toMatch(/[\r\n"]/);
  expect(header).toContain("filename*=UTF-8''");
  expect(header).toContain(encodeURIComponent('Báo cáo Q42026.pdf'));
});
```

```ts
// rustfs.smoke.spec.ts (runs against rustfs/rustfs:1.0.4)
it('executes full IAM user + policy + bucket quota + targetUser service account lifecycle', async () => {
  // 1. upsertIamUser('u_smoke001', ...) + attachUserPolicy('u_smoke001', ..., buildTenantIamPolicy('usmoke001-'))
  // 2. createBucketWithDefaults('usmoke001-test') + setBucketHardQuota('usmoke001-test', 1024)
  // 3. createServiceAccount({ targetUser: 'u_smoke001', scope: 'read_write', ... })
  // 4. Upload 512B object with derived service account -> 200 OK; upload 2048B object -> rejected (QUOTA_EXCEEDED)
  // 5. deleteServiceAccount + emptyBucketAll + deleteBucket
});
```

- [ ] **Step 2: Run policy unit test and smoke test to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- rustfs`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `policy-builder.ts`, `rustfs-s3.client.ts`, and `rustfs-admin.client.ts`**

Ensure both `S3Client` instances configure `forcePathStyle: true`. In `signUploadPart`, pass `signableHeaders: new Set(['content-length'])` with `ContentLength: expectedContentLength`. In `createBucketWithDefaults`, apply `PutPublicAccessBlock`, `PutBucketCors` (`ExposeHeaders: ['ETag']`), and `PutBucketLifecycleConfiguration` (`DaysAfterInitiation: 1`), rolling back via `DeleteBucket` if any configuration step fails. Sign `/rustfs/admin/v3/*` calls with `aws4fetch` (`service: 's3'`, `region: env.RUSTFS_REGION`).

- [ ] **Step 4: Run unit tests and live RustFS smoke test**

Run: `pnpm --filter @rustfs-cloud/api test -- rustfs`
Expected: 100% PASS against `rustfs/rustfs:1.0.4` (Phase 1 hard gate).

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/infrastructure/rustfs
git commit -m "feat(api): implement rustfs s3/admin adapters, policy builder, and smoke tests"
```

---

### Task 4: Mail Provider, Auth Module, Multi-Tab 5s Grace & Reuse Detection (`modules/auth`)

**Files:**
- Create: `apps/api/src/infrastructure/mail/{mail.interface,smtp-mail.provider,resend-mail.provider,mail.module}.ts`
- Create: `apps/api/src/common/guards/{jwt-auth.guard,roles.guard,origin-csrf.guard}.ts`
- Create: `apps/api/src/modules/auth/{auth.service,auth.controller,auth.module}.ts`
- Test: `apps/api/src/modules/auth/__tests__/auth.service.spec.ts`

**Interfaces:**
- Consumes: `DRIZZLE_DB`, `RedisService`, `RustfsAdminService`, `MailProvider`
- Produces:
  - `AuthUser` (`{ userId: string; email: string; role: 'user' | 'super_admin'; bucketPrefix: string }`)
  - Endpoints under `/api/auth`: `POST /register`, `POST /verify-email`, `POST /resend-verification`, `POST /login`, `POST /refresh`, `POST /logout`, `POST /forgot-password`, `POST /reset-password`, `GET /me`
  - `JwtAuthGuard` (rejects tokens if `jwt:bl:<userId>` exists in Redis), `RolesGuard`, `OriginCsrfGuard` (`Origin === env.APP_URL`)

- [ ] **Step 1: Write failing tests in `auth.service.spec.ts`**

```ts
it('delays RustFS IAM provisioning until verifyEmail and retries idempotently if iamProvisionedAt is null', async () => {
  // register() -> rustfsAdmin.upsertIamUser NOT called, status === 'pending'
  // verifyEmail() -> calls upsertIamUser + attachUserPolicy, sets status === 'active' and iamProvisionedAt
});

it('returns only a new accessToken without rotating cookie when refresh token is reused within 5s from same IP and User-Agent', async () => {
  // First refresh rotates token T1 -> T2 and sets revokedAt = now()
  // Second refresh 1s later with T1 from same IP/UA -> returns { accessToken, setCookieToken: null }, does NOT revoke T2
});

it('revokes all sessions and blacklists JWT in Redis when revoked refresh token is reused after 5s or from different IP', async () => {
  // Reuse T1 from different IP -> revokes all auth_sessions for userId, sets jwt:bl:<userId> TTL 900s, throws 401
});
```

- [ ] **Step 2: Run auth tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- auth.service`
Expected: FAIL.

- [ ] **Step 3: Implement `MailModule`, Guards, `AuthService`, and `AuthController`**

Hash passwords with Argon2id; hash refresh and verification tokens with `crypto.createHash('sha256')`. Set refresh cookie on `reply` with `path: '/api/auth'`, `httpOnly: true`, `sameSite: 'lax'`, `secure: env.NODE_ENV === 'production'`. Enforce `OriginCsrfGuard` on `POST /api/auth/refresh` and `POST /api/auth/logout`.

- [ ] **Step 4: Run auth tests**

Run: `pnpm --filter @rustfs-cloud/api test -- auth.service`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/infrastructure/mail apps/api/src/common/guards apps/api/src/modules/auth
git commit -m "feat(api): add auth module with delayed iam provisioning, csrf guard, and 5s grace reuse detection"
```

---

### Task 5: Audit Logs Service & Cursor Pagination (`modules/audit-logs`)

**Files:**
- Create: `apps/api/src/modules/audit-logs/{audit-logs.service,audit-logs.controller,audit-logs.module}.ts`
- Test: `apps/api/src/modules/audit-logs/__tests__/audit-logs.service.spec.ts`

**Interfaces:**
- Consumes: `DRIZZLE_DB`, `JwtAuthGuard`, `RolesGuard`
- Produces:
  - `AuditLogsService.record(entry: { actorUserId?: string | null; targetUserId?: string | null; action: string; resourceType: string; resourceId?: string; metadata?: Record<string, unknown>; ipAddress?: string; userAgent?: string }): Promise<void>`
  - `GET /api/admin/audit-logs?cursor=<bigintStr>&limit=50&action=<str>&targetUserId=<uuid>` -> `PaginatedResponse<AuditLogDto>`

- [ ] **Step 1: Write failing cursor pagination test in `audit-logs.service.spec.ts`**

Assert inserting 3 logs returns newest first, and passing `nextCursor` returns strictly older rows (`id < BigInt(cursor)`) with no duplicates.

- [ ] **Step 2: Run test to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- audit-logs`
Expected: FAIL.

- [ ] **Step 3: Implement `AuditLogsService` and `AuditLogsController`**

Serialize `bigint` `id` as string in `AuditLogDto` and `nextCursor`. Wire `AuditLogsModule` into `AppModule` and call `AuditLogsService.record` on `auth.token_reuse_detected` in `AuthService`.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter @rustfs-cloud/api test -- audit-logs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/audit-logs apps/api/src/modules/auth apps/api/src/app.module.ts
git commit -m "feat(api): add audit logs module with cursor pagination"
```

---

### Task 6: Buckets Module, `FOR UPDATE` Quota Lock, Soft Delete Key Revocation & Usage Sync (`modules/buckets`)

**Files:**
- Create: `apps/api/src/modules/buckets/{buckets.service,buckets-usage.cron,buckets.controller,buckets.module}.ts`
- Test: `apps/api/src/modules/buckets/__tests__/buckets.service.spec.ts`

**Interfaces:**
- Consumes: `DRIZZLE_DB`, `RedisService`, `RustfsS3Service`, `RustfsAdminService`, `AuditLogsService`
- Produces:
  - Endpoints under `/api/buckets`: `GET /`, `GET /overview`, `POST /` (supports `Idempotency-Key`), `PATCH /:bucketId/quota`, `PATCH /:bucketId/public-access`, `POST /:bucketId/empty`, `DELETE /:bucketId`, `POST /sync-usage`
  - `BucketsService.verifyOwnership(userId: string, bucketId: string)` -> `{ bucket, user }` (dual check: `bucket.userId === userId` AND `bucket.rustfsBucketName.startsWith(user.bucketPrefix)`)
  - `BucketsService.syncUserUsage(userId: string): Promise<void>`

- [ ] **Step 1: Write failing tests in `buckets.service.spec.ts`**

```ts
it('serializes two concurrent createBucket calls via FOR UPDATE so total quota never exceeds plan limit', async () => {
  // Plan limit 20 GiB; fire Promise.all([createBucket(15 GiB), createBucket(15 GiB)])
  // Expect 1 fulfilled and 1 rejected with QUOTA_EXCEEDED; RustFS holds only 1 bucket
});

it('rolls back RustFS bucket when setting hard quota fails during createBucket', async () => {
  // Mock setBucketHardQuota to throw -> expect rustfsS3.deleteBucket called and 0 DB rows inserted
});

it('revokes all active bucket-scoped access keys before soft-deleting an empty bucket', async () => {
  // Delete bucket b1 -> calls rustfsAdmin.deleteServiceAccount for k1, sets k1.status = 'revoked', sets b1.deletedAt
});

it('caps buckets.quotaBytes within effective_plan_limit before restoring Hard Quota when clearing isOverQuota', async () => {
  // User downgraded 100 GiB -> 50 GiB while buckets had quotaBytes 60 + 40 GiB; user deletes files to 30 GiB used
  // syncUserUsage() sets isOverQuota = false AND shrinks bucket quotas so SUM(quotaBytes) <= 50 GiB before calling setBucketHardQuota
});
```

- [ ] **Step 2: Run bucket tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- buckets.service`
Expected: FAIL.

- [ ] **Step 3: Implement `BucketsService`, `BucketsUsageCron`, and `BucketsController`**

Cache `Idempotency-Key` response on `POST /api/buckets` under `idem:bucket:<userId>:<key>` (TTL 300s). Rate-limit `POST /api/buckets/sync-usage` under `usage:sync_rl:<userId>` (TTL 60s), and cache overview stats for 45s. Run background sync every 5 minutes via `@nestjs/schedule`.

- [ ] **Step 4: Run bucket tests**

Run: `pnpm --filter @rustfs-cloud/api test -- buckets.service`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/buckets apps/api/src/app.module.ts
git commit -m "feat(api): implement buckets module with row locking, rollback, key revocation, and quota sync"
```

---

### Task 7: Objects Module, Virtual Folders & Multipart Last-Part Size Enforcement (`modules/objects`)

**Files:**
- Create: `apps/api/src/modules/objects/{objects.service,objects.controller,objects.module}.ts`
- Test: `apps/api/src/modules/objects/__tests__/objects.service.spec.ts`

**Interfaces:**
- Consumes: `BucketsService.verifyOwnership`, `RustfsS3Service`, `RedisService`, `AuditLogsService`
- Produces:
  - Endpoints under `/api/buckets/:bucketId/objects`:
    - `GET /?prefix=&cursor=&limit=100`
    - `POST /folders` (`{ prefix }`)
    - `POST /delete` (`{ keys?: string[]; folderPrefix?: string }`)
    - `POST /presign-put` (`{ key, contentType, sizeBytes }`)
    - `POST /presign-get` (`{ key, download?: boolean, expiresInSec?: number }`)
    - `POST /multipart/init` (`{ key, contentType, declaredSize }` -> `{ uploadId, partSize, maxParts }`)
    - `POST /multipart/sign-part` (`{ uploadId, partNumber }` -> `{ url, expectedContentLength }`)
    - `POST /multipart/complete` (`{ uploadId, parts: Array<{ partNumber: number; etag: string }> }`)
    - `POST /multipart/abort` (`{ uploadId }`)

- [ ] **Step 1: Write failing tests in `objects.service.spec.ts`**

```ts
it('computes exact remainder Content-Length for odd-sized last part AND full partSize when declaredSize is an exact multiple', async () => {
  // Odd file: declaredSize = 20 MiB, partSize = 8 MiB -> maxParts = 3, part 3 expectedContentLength = 4 MiB
  // Exact multiple: declaredSize = 16 MiB, partSize = 8 MiB -> maxParts = 2, part 2 expectedContentLength = 8 MiB (never 0)
});

it('rejects signMultipartPart when partNumber > maxParts or uploadId belongs to another user', async () => {
  // Expect 400 VALIDATION_ERROR for partNumber = maxParts + 1, and 403 FORBIDDEN for wrong userId
});

it('deletes only objects inside banners/ without touching sibling prefix banners-2026/', async () => {
  // deleteObjects({ folderPrefix: 'banners/' }) passes exact Prefix 'banners/' to RustfsS3Service
});

it('blocks presignPut and initMultipart when user.isOverQuota is true, while still allowing presignGet and deleteObjects', async () => {
  // Expect 403 QUOTA_EXCEEDED on uploads; 200 OK on download and delete
});
```

- [ ] **Step 2: Run object tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- objects.service`
Expected: FAIL.

- [ ] **Step 3: Implement `ObjectsService` and `ObjectsController`**

Store multipart state in Redis `mpu:<uploadId>` (TTL 86400s). Compute `partSize = Math.max(8 * 1024 * 1024, Math.ceil(declaredSize / 1000))` and `expectedContentLength = partNumber === maxParts ? declaredSize - partSize * (maxParts - 1) : partSize`. Delete `mpu:<uploadId>` on `complete` or `abort`.

- [ ] **Step 4: Run object tests**

Run: `pnpm --filter @rustfs-cloud/api test -- objects.service`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/objects apps/api/src/app.module.ts
git commit -m "feat(api): add objects module with virtual folders and multipart part-size enforcement"
```

---

### Task 8: Access Keys Module & Secret-Safe Anti-Double-Click Lock (`modules/access-keys`)

**Files:**
- Create: `apps/api/src/modules/access-keys/{access-keys.service,access-keys.cron,access-keys.controller,access-keys.module}.ts`
- Test: `apps/api/src/modules/access-keys/__tests__/access-keys.service.spec.ts`

**Interfaces:**
- Consumes: `DRIZZLE_DB`, `RedisService`, `RustfsAdminService`, `BucketsService.verifyOwnership`, `AuditLogsService`
- Produces:
  - Endpoints under `/api/access-keys`: `GET /`, `POST /` (requires or accepts `Idempotency-Key`, returns `{ key: AccessKeyDto, secretAccessKey: string }` once), `DELETE /:keyId`
  - `AccessKeysCron` (`*/15 * * * *` marks expired keys `status = 'expired'` and deletes expired Service Accounts on RustFS)

- [ ] **Step 1: Write failing tests in `access-keys.service.spec.ts`**

```ts
it('blocks duplicate Idempotency-Key both in-flight and after completion using "done" marker without storing secretAccessKey in Redis', async () => {
  // First call sets lock -> 'processing', then 'done' EX 60; Redis value equals 'done' (contains no secret)
  // Second call with same Idempotency-Key throws 409 CONFLICT
  // Failed call deletes lock so retry succeeds
});
```

- [ ] **Step 2: Run access-keys tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- access-keys.service`
Expected: FAIL.

- [ ] **Step 3: Implement `AccessKeysService`, `AccessKeysCron`, and `AccessKeysController`**

Generate `accessKeyId = RFSK_${randomHex(16)}` and 40-char cryptographic `secretAccessKey`. Build inline session policy via `buildServiceAccountSessionPolicy` and call `rustfsAdmin.createServiceAccount`. Never persist `secretAccessKey` to DB or Redis.

- [ ] **Step 4: Run access-keys tests**

Run: `pnpm --filter @rustfs-cloud/api test -- access-keys.service`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/access-keys apps/api/src/app.module.ts
git commit -m "feat(api): add access keys module with secret-safe idempotency lock and expiry cron"
```

---

### Task 9: Super Admin Module, 3-Layer Suspend, Quota Downgrade & Housekeeping Cron (`modules/admin`)

**Files:**
- Create: `apps/api/src/modules/admin/{admin.service,housekeeping.cron,admin.controller,admin.module}.ts`
- Test: `apps/api/src/modules/admin/__tests__/admin.service.spec.ts`

**Interfaces:**
- Consumes: `DRIZZLE_DB`, `RedisService`, `RustfsAdminService`, `RustfsS3Service`, `AuditLogsService`
- Produces:
  - Endpoints under `/api/admin` (guarded by `JwtAuthGuard` + `RolesGuard('super_admin')`):
    - `GET /system` -> cluster health, total used/allocated bytes, active/suspended tenant counts
    - `GET /tenants?cursor=&limit=50&search=`
    - `PATCH /tenants/:userId/quota` (`{ planId?, customStorageBytes?, autoRebalance?: boolean }`)
    - `POST /tenants/:userId/suspend` & `POST /tenants/:userId/unsuspend`
  - `HousekeepingCron` (`0 3 * * *` purges `auth_tokens` > 7d, `auth_sessions` > 30d, `audit_logs` > 180d)

- [ ] **Step 1: Write failing tests in `admin.service.spec.ts`**

```ts
it('enforces all 3 layers on suspendTenant and keeps previously public buckets private on unsuspendTenant', async () => {
  // suspendTenant(u1):
  // 1. revokes auth_sessions + sets jwt:bl:<u1> TTL 900s
  // 2. disables IAM user + attaches buildSuspendDenyPolicy
  // 3. calls setPublicReadPolicy(bucketName, false) and updates isPublicRead = false on all public buckets
  // unsuspendTenant(u1): re-enables IAM + restores buildTenantIamPolicy; buckets remain isPublicRead === false
});

it('applies Scenario 1 (isOverQuota + clamp RustFS quota to usedBytes) and Scenario 2 (Soft Downgrade vs Auto-rebalance)', async () => {
  // Assert exact quota math per Spec §5.3
});
```

- [ ] **Step 2: Run admin tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/api test -- admin.service`
Expected: FAIL.

- [ ] **Step 3: Implement `AdminService`, `HousekeepingCron`, and `AdminController`**

Implement `suspendTenant`, `unsuspendTenant`, `updateTenantQuota`, `getClusterSystemStats`, and `HousekeepingCron`.

- [ ] **Step 4: Run full API test suite**

Run: `pnpm --filter @rustfs-cloud/api test`
Expected: All API unit and integration suites PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin apps/api/src/app.module.ts
git commit -m "feat(api): add super admin module, 3-layer tenant suspend, and housekeeping cron"
```

---

### Task 10: Next.js M3 Design System, Multi-Tab `navigator.locks` API Client & Auth Flows (`apps/web` Slice 1)

**Files:**
- Create: `apps/web/package.json`, `apps/web/next.config.ts` (`output: 'standalone'`), `apps/web/tsconfig.json`
- Create: `apps/web/src/app/globals.css`, `apps/web/src/app/layout.tsx`
- Create: `apps/web/src/lib/api-client.ts`, `apps/web/src/lib/formatters.ts`
- Create: `apps/web/src/components/{app-shell,top-bar,side-sheet,copy-field,quota-bar,skeleton-row}.tsx`
- Create: `apps/web/src/app/(auth)/{login,register,verify-email,forgot-password,reset-password}/page.tsx`
- Test: `apps/web/src/lib/__tests__/api-client.spec.ts`

**Interfaces:**
- Consumes: `/api/auth/*`, `@rustfs-cloud/shared`
- Produces:
  - `apiFetch<T>(path: string, init?: RequestInit): Promise<T>` (in-memory Access Token + cross-tab `navigator.locks.request('auth-refresh', ...)` single-flight refresh)
  - M3 Tonal CSS tokens (Light & Dark matching `docs/rustfs_cloud_admin_material_design_3_preview.html`), `AppShell`, `SideSheet` (`Esc` to close), `TopBar` (`Ctrl/Cmd+K` search focus), `QuotaBar`, `CopyField`, 48px `SkeletonRow`

- [ ] **Step 1: Write failing multi-tab refresh lock test in `api-client.spec.ts`**

```ts
it('coalesces concurrent 401 responses through a single POST /api/auth/refresh call and retries all pending requests', async () => {
  // Fire 3 concurrent apiFetch('/api/buckets') when token expired -> fetch('/api/auth/refresh') called exactly once
});
```

- [ ] **Step 2: Run web unit test to verify failure**

Run: `pnpm --filter @rustfs-cloud/web test`
Expected: FAIL.

- [ ] **Step 3: Implement M3 tokens, shell components, `api-client.ts`, and `(auth)` pages**

Port the CSS custom properties (`--md-surface`, `--md-surface-low`, `--md-primary-container`, semantic quota colors) from `docs/rustfs_cloud_admin_material_design_3_preview.html` into `globals.css`. Implement `navigator.locks` with an in-process promise mutex fallback when `navigator.locks` is unavailable.

- [ ] **Step 4: Run web tests and typecheck**

Run: `pnpm --filter @rustfs-cloud/web test && pnpm --filter @rustfs-cloud/web build`
Expected: Vitest PASS and Next.js standalone build succeeds.

- [ ] **Step 5: Commit**

```bash
git add apps/web pnpm-lock.yaml
git commit -m "feat(web): build m3 design system, cross-tab auth refresh client, and auth pages"
```

---

### Task 11: User Portal Overview Dashboard & Buckets Management UI (`apps/web` Slice 2)

**Files:**
- Create: `apps/web/src/app/(portal)/layout.tsx`
- Create: `apps/web/src/app/(portal)/overview/page.tsx`
- Create: `apps/web/src/app/(portal)/buckets/page.tsx`
- Create: `apps/web/src/features/buckets/{create-bucket-modal,empty-bucket-modal,bucket-quota-modal}.tsx`
- Test: `apps/web/src/features/buckets/__tests__/buckets-ui.spec.ts`

**Interfaces:**
- Consumes: `apiFetch`, `/api/buckets/*`, `bucketDisplayNameSchema`
- Produces:
  - Overview screen (4 KPI cards, S3 Endpoint / Region / Prefix one-click copy, bucket quota breakdown, `isOverQuota` warning banner + rate-limited "Đồng bộ dung lượng" button)
  - Buckets screen & modals (live `u<8hex>-<name>` preview, `Idempotency-Key` header per submission, Public Read warning toggle, Empty Bucket type-to-confirm dialog)

- [ ] **Step 1: Write failing component tests in `buckets-ui.spec.ts`**

Verify `CreateBucketModal` previews `${bucketPrefix}${displayName}`, disables submit on invalid `bucketDisplayNameSchema` (`db`, `a--b`), and `EmptyBucketModal` keeps confirm disabled until input matches `rustfsBucketName` verbatim.

- [ ] **Step 2: Run test to verify failure**

Run: `pnpm --filter @rustfs-cloud/web test -- buckets-ui`
Expected: FAIL.

- [ ] **Step 3: Implement Overview and Buckets screens + modals**

Wire TanStack Query queries/mutations without optimistic updates on bucket/quota creation (per Spec §8.4).

- [ ] **Step 4: Run tests and build**

Run: `pnpm --filter @rustfs-cloud/web test && pnpm --filter @rustfs-cloud/web build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/\(portal\) apps/web/src/features/buckets
git commit -m "feat(web): implement user overview dashboard and bucket management screens"
```

---

### Task 12: Virtualized Object Browser, Side Sheet Preview & Multipart Upload Queue (`apps/web` Slice 3)

**Files:**
- Create: `apps/web/src/app/(portal)/buckets/[bucketName]/page.tsx`
- Create: `apps/web/src/features/objects/{object-table,upload-queue-store,upload-queue-widget,object-inspector}.tsx`
- Test: `apps/web/src/features/objects/__tests__/upload-queue.spec.ts`

**Interfaces:**
- Consumes: `apiFetch`, `/api/buckets/:bucketId/objects/*`, `@tanstack/react-table`, `@tanstack/react-virtual`
- Produces:
  - `UploadQueueManager` (max `2` concurrent files, max `4` concurrent parts per file, `<= 10 MiB` uses single Presigned `PUT`, `> 10 MiB` uses Multipart Upload, 3x exponential backoff retry per part, `cancelJob(jobId)` aborts active `fetch` and calls `POST /multipart/abort`)
  - Virtualized `ObjectTable` (48px fixed row height, `ContinuationToken` infinite scroll, drag-and-drop upload, `Backspace` parent folder shortcut, optimistic virtual folder create & object delete with rollback)
  - `ObjectInspector` Side Sheet (image & PDF preview via Presigned GET, 15m share link copy, safe attachment download)

- [ ] **Step 1: Write failing concurrency, retry, and cancel tests in `upload-queue.spec.ts`**

```ts
it('caps concurrency at 2 files and 4 parts per file, retries a transient part failure up to 3 times, and calls abortMultipart on cancel', async () => {
  // Enqueue 3 x 25 MiB files; assert max 2 active files and max 4 in-flight part PUTs per file
  // Fail part 2 once -> retries and completes with quoted ETag array
  // Cancel file 3 mid-flight -> calls POST /multipart/abort
});
```

- [ ] **Step 2: Run upload queue test to verify failure**

Run: `pnpm --filter @rustfs-cloud/web test -- upload-queue`
Expected: FAIL.

- [ ] **Step 3: Implement `upload-queue-store.ts`, `upload-queue-widget.tsx`, `object-table.tsx`, `object-inspector.tsx`, and bucket browser page**

Mount `UploadQueueWidget` inside `(portal)/layout.tsx` so background uploads continue uninterrupted while navigating across folders and screens.

- [ ] **Step 4: Run web tests and build**

Run: `pnpm --filter @rustfs-cloud/web test && pnpm --filter @rustfs-cloud/web build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/\(portal\) apps/web/src/features/objects
git commit -m "feat(web): add virtualized object browser, side sheet preview, and multipart upload queue"
```

---

### Task 13: Access Keys UI & Super Admin Portal Screens (`apps/web` Slice 4A)

**Files:**
- Create: `apps/web/src/app/(portal)/access-keys/page.tsx`
- Create: `apps/web/src/features/access-keys/{create-key-modal,one-time-secret-modal}.tsx`
- Create: `apps/web/src/app/(admin)/{layout.tsx,system/page.tsx,tenants/page.tsx,audit-logs/page.tsx}`
- Create: `apps/web/src/features/admin/tenant-quota-modal.tsx`
- Test: `apps/web/src/features/access-keys/__tests__/access-keys-ui.spec.ts`

**Interfaces:**
- Consumes: `/api/access-keys/*`, `/api/admin/*`
- Produces:
  - Access Keys table + Create Key modal (sends stable `Idempotency-Key` generated on modal open) + `OneTimeSecretModal` (clears `secretAccessKey` from React state immediately on close)
  - Super Admin screens (`system` health & pool overview, `tenants` list with Plan/Quota override + Auto-rebalance checkbox + Suspend/Unsuspend, `audit-logs` cursor pagination + action filter)

- [ ] **Step 1: Write failing test in `access-keys-ui.spec.ts`**

Verify `CreateKeyModal` sends identical `Idempotency-Key` on rapid double-submit and `OneTimeSecretModal` wipes `secretAccessKey` from DOM once dismissed.

- [ ] **Step 2: Run test to verify failure**

Run: `pnpm --filter @rustfs-cloud/web test -- access-keys-ui`
Expected: FAIL.

- [ ] **Step 3: Implement Access Keys UI and all 3 Super Admin screens**

Guard `(admin)/layout.tsx` to redirect non-`super_admin` users to `/overview`.

- [ ] **Step 4: Run web tests and build**

Run: `pnpm --filter @rustfs-cloud/web test && pnpm --filter @rustfs-cloud/web build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/\(portal\)/access-keys apps/web/src/app/\(admin\) apps/web/src/features/access-keys apps/web/src/features/admin
git commit -m "feat(web): add access keys management and super admin portal screens"
```

---

### Task 14: Production Dockerfiles, Caddy Streaming Reverse Proxy & End-to-End Acceptance (`infra/` Slice 4B)

**Files:**
- Create: `apps/api/Dockerfile`
- Create: `apps/web/Dockerfile`
- Create: `infra/docker-compose.prod.yml`
- Create: `infra/caddy/Caddyfile`
- Create: `e2e/mvp-acceptance.spec.ts`, `playwright.config.ts`

**Interfaces:**
- Consumes: Full monorepo (`apps/web`, `apps/api`, `packages/shared`, `infra/`)
- Produces:
  - Multi-stage Alpine images (`node:22-alpine`, non-root `node` user)
  - Production stack (`caddy`, `web`, `api`, `rustfs:1.0.4` with 4-volume pool `/data/disk{1..4}`, `postgres:16-alpine`, `redis:7-alpine`) with explicit `mem_limit`, `cpus`, `healthcheck`, exposing ONLY ports `80` and `443`
  - E2E Playwright acceptance suite validating Spec §11.2

- [ ] **Step 1: Write E2E acceptance test in `e2e/mvp-acceptance.spec.ts`**

Cover the full Production Checklist (Spec §11.2):
1. Register user -> capture verification link from Mailpit API (`http://127.0.0.1:8025/api/v2/messages`) -> verify email -> login.
2. Create bucket `media`, enable Public Read, upload an odd-sized `12.3 MiB` file via Multipart Upload (`ETag` read via CORS, odd final part `4.3 MiB` succeeds), verify anonymous GET works.
3. Mint a bucket-scoped Service Account key, upload/read object via `@aws-sdk/client-s3` using the minted key, verify `ListBuckets` is denied (`AccessDenied`).
4. Login as `super_admin`, suspend tenant -> verify tenant Web API returns `401`, S3 key returns `AccessDenied`, AND anonymous GET on `media` immediately returns `403` (Public Policy stripped).

- [ ] **Step 2: Implement `apps/api/Dockerfile`, `apps/web/Dockerfile`, `infra/docker-compose.prod.yml`, and `infra/caddy/Caddyfile`**

In `infra/caddy/Caddyfile`, configure `{$S3_DOMAIN}` reverse proxy to `rustfs:9000` with `flush_interval -1` and request buffering disabled so large multipart streams never buffer to disk.

- [ ] **Step 3: Validate Docker production build and run E2E acceptance suite**

Run: `docker compose -f infra/docker-compose.prod.yml config && pnpm build && pnpm test:e2e`
Expected: Compose config valid, production images/bundles build cleanly, all 4 E2E acceptance scenarios PASS.

- [ ] **Step 4: Commit**

```bash
git add apps/api/Dockerfile apps/web/Dockerfile infra/docker-compose.prod.yml infra/caddy/Caddyfile e2e playwright.config.ts package.json pnpm-lock.yaml
git commit -m "build(infra): add production dockerfiles, caddy streaming proxy, and e2e acceptance suite"
```
