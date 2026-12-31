# Security, Concurrency Lock & UI Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate preview XSS risks, add Redis-backed Auth rate limiting, decouple slow RustFS HTTP polling from PostgreSQL `FOR UPDATE` connections via a per-user Redis mutex, fix split-brain ordering in `deleteBucket`/`suspendTenant`, and resolve React 19 render-phase `ref` mutations and `M3Select` edge cases.

**Architecture:** Harden the API across three layers: (1) S3 response header enforcement (`ResponseContentType` + `ResponseContentDisposition`) in `infrastructure/rustfs/`, (2) reusable Redis fixed-window `RateLimitGuard` and `withUserLock` mutex in `infrastructure/redis/` + `common/guards/`, and (3) short DB transactions framing external RustFS calls in `BucketsService` and `AdminService`. On the web portal, align `ObjectInspector`/`ObjectTable` to React 19 state-comparison resets and make `M3Select` portal conditionally outside `<dialog>` while skipping disabled items on search.

**Tech Stack:** NestJS 11 (Fastify), Drizzle ORM (PostgreSQL 16), Redis 7 (`ioredis`), `@aws-sdk/client-s3`, Next.js 15 / React 19, TypeScript Strict, Biome, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-29-security-concurrency-and-ui-hardening-design.md`

## Global Constraints

- Zero new npm dependencies in `apps/api/package.json`, `apps/web/package.json`, or `packages/shared/package.json`.
- Keep all `@aws-sdk/client-s3` and `aws4fetch` calls strictly inside `apps/api/src/infrastructure/rustfs/`.
- Keep `pg.Pool` max `15` and preserve `SELECT ... FROM users WHERE id = $1 FOR UPDATE` for quota/limit invariants, but never hold an open PostgreSQL transaction across RustFS network calls or `waitForBucketQuotaTrackerReady` polling.
- Preserve `BucketsService.syncUserUsage` two-TX invariant: persist shrunk `buckets.quotaBytes` in TX #1 BEFORE calling `setBucketHardQuota`, and flip `users.isOverQuota = false` in TX #2 only after RustFS calls succeed.
- Preserve `<M3Select />` rendering inside `<dialog>` subtree when an ancestor `<dialog>` exists (so it stays above `<dialog>.showModal()` backdrops), and only `createPortal(..., document.body)` when outside `<dialog>`.
- Do not break existing contracts or tests in `auth.service.spec.ts`, `buckets.service.spec.ts`, `admin.service.spec.ts`, `objects.service.spec.ts`, `object-browser.spec.tsx`, `m3-select.spec.tsx`, or `e2e/mvp-acceptance.spec.ts`.

## Review Focus

1. **Nested/uppercase/spoofed object extensions in `presign-get` preview:** A file named `payload.HTML`, `vector.svg`, `script.PDF.html`, or extensionless `readme` requested with `download: false` MUST receive `ResponseContentType: 'application/octet-stream'` and `ResponseContentDisposition: attachment; ...`, never `text/html` or `image/svg+xml`.
2. **Failed-login lock + rate-limit isolation across tests and IP proxies:** `login` rate-limiting tracks `(ip, email)` failed attempts (resetting on valid login) and per-IP fixed windows with `Retry-After` headers without breaking sequential test flows in `auth.service.spec.ts`.
3. **Redis `withUserLock` lock-owner safety & timeout:** If a slow operation exceeds TTL or fails mid-flight, only the lock holder matching the random token deletes `lock:tenant:${userId}` (Lua check-and-del), and waiters exceeding `15_000ms` receive `409 CONFLICT`.
4. **`deleteBucket` & `suspendTenant` failure recovery:** If `rustfsS3.deleteBucket` throws `BucketNotEmpty` (e.g., concurrent SDK upload), all active scoped `access_keys` remain `active` on both RustFS and DB; if `suspendTenant` fails during RustFS IAM/policy calls, `users.status` and `jwt:bl:${userId}` roll back cleanly to `previousStatus`.
5. **`M3Select` search filter with leading disabled options & `ObjectInspector` SVG/React 19 reset:** Filtering `M3Select` when the first matching option is `disabled` highlights the first enabled match (`-1` if none); switching inspected objects or buckets resets local UI state without render-phase `ref` mutation.

---

### Task 1: Preview XSS & `ResponseContentType` Hardening (`apps/api` + `apps/web`)

**Files:**
- Modify: `apps/api/src/infrastructure/rustfs/policy-builder.ts`
- Modify: `apps/api/src/infrastructure/rustfs/rustfs-s3.client.ts:492-517`
- Modify: `apps/web/src/features/objects/mime-utils.ts:47-53`
- Modify: `apps/web/src/features/objects/object-inspector.tsx:238-267`
- Test: `apps/api/src/infrastructure/rustfs/__tests__/policy-builder.spec.ts`
- Test: `apps/api/src/modules/objects/__tests__/objects.service.spec.ts`
- Test: `apps/web/src/features/objects/__tests__/object-browser.spec.tsx`

**Interfaces:**
- Produces in `apps/api/src/infrastructure/rustfs/policy-builder.ts`:
  ```ts
  export interface PreviewResponseHeaders {
    contentType: string;
    forceAttachment: boolean;
  }

  export function resolvePreviewResponseHeaders(rawKey: string): PreviewResponseHeaders;
  ```

- [ ] **Step 1: Write failing tests for `resolvePreviewResponseHeaders` and `signGetObject` preview headers**
  In `apps/api/src/infrastructure/rustfs/__tests__/policy-builder.spec.ts`, add tests asserting:
  - `'docs/report.PDF'` -> `{ contentType: 'application/pdf', forceAttachment: false }`
  - `'img/photo.webp'` -> `{ contentType: 'image/webp', forceAttachment: false }`
  - `'evil.html'`, `'icon.svg'`, `'hack.pdf.html'`, `'app.js'`, `'noext'` -> `{ contentType: 'application/octet-stream', forceAttachment: true }`.
  In `apps/api/src/modules/objects/__tests__/objects.service.spec.ts`, add a test verifying that uploading `xss.pdf` with `ContentType: 'text/html'` and `page.html` with `ContentType: 'text/html'`, then calling `presign-get` (`download: false`), returns `ResponseContentType: application/pdf` (`inline`) for `xss.pdf` and `ResponseContentType: application/octet-stream` (`attachment`) for `page.html` from live RustFS.
  In `apps/web/src/features/objects/__tests__/object-browser.spec.tsx`, add assertion that `.svg` object renders fallback binary icon rather than `<img>` in `ObjectInspector`, and `<img>`/`<iframe>` previews include `referrerPolicy="no-referrer"`.

- [ ] **Step 2: Run targeted tests to verify they fail**
  Run: `pnpm --filter @rustfs-cloud/api test src/infrastructure/rustfs/__tests__/policy-builder.spec.ts src/modules/objects/__tests__/objects.service.spec.ts && pnpm --filter @rustfs-cloud/web test src/features/objects/__tests__/object-browser.spec.tsx`
  Expected: FAIL (`resolvePreviewResponseHeaders` is not exported / `Content-Type` stays `text/html`).

- [ ] **Step 3: Implement `resolvePreviewResponseHeaders` and enforce in `RustfsS3Service.signGetObject`, `mime-utils.ts`, and `object-inspector.tsx`**
  - In `apps/api/src/infrastructure/rustfs/policy-builder.ts`, implement `resolvePreviewResponseHeaders(rawKey: string): PreviewResponseHeaders` using a strict allowlist map (`pdf`, `png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `bmp`, `ico`, `txt`, `csv`, `json`, `mp4`, `webm`, `mp3`, `wav`); everything else returns `{ contentType: 'application/octet-stream', forceAttachment: true }`.
  - In `apps/api/src/infrastructure/rustfs/rustfs-s3.client.ts` (`signGetObject`), when `opts.download === true`, pass `ResponseContentDisposition: buildContentDispositionAttachment(safeKey)`. When `opts.download !== true`, resolve headers via `resolvePreviewResponseHeaders(safeKey)` and pass `ResponseContentType: resolved.contentType` + `ResponseContentDisposition: resolved.forceAttachment ? buildContentDispositionAttachment(safeKey) : 'inline'`.
  - In `apps/web/src/features/objects/mime-utils.ts`, restrict `isPreviewableImage(mimeType)` to raster image MIME types (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/bmp`, `image/x-icon`), excluding `image/svg+xml`.
  - In `apps/web/src/features/objects/object-inspector.tsx`, add `referrerPolicy="no-referrer"` to preview `<img>` and `<iframe>`.

- [ ] **Step 4: Run targeted tests, typecheck, and lint**
  Run: `pnpm --filter @rustfs-cloud/api test src/infrastructure/rustfs/__tests__/policy-builder.spec.ts src/modules/objects/__tests__/objects.service.spec.ts && pnpm --filter @rustfs-cloud/web test src/features/objects/__tests__/object-browser.spec.tsx && pnpm typecheck && pnpm lint`
  Expected: PASS (`0` errors).

- [ ] **Step 5: Commit**
  ```bash
  git add apps/api/src/infrastructure/rustfs/policy-builder.ts apps/api/src/infrastructure/rustfs/rustfs-s3.client.ts apps/api/src/infrastructure/rustfs/__tests__/policy-builder.spec.ts apps/api/src/modules/objects/__tests__/objects.service.spec.ts apps/web/src/features/objects/mime-utils.ts apps/web/src/features/objects/object-inspector.tsx apps/web/src/features/objects/__tests__/object-browser.spec.tsx
  git commit -m "fix(security): enforce safe ResponseContentType on presign-get preview and disable inline SVG preview"
  ```

---

### Task 2: Redis-Backed Rate Limiting & Failed-Login Throttling on `/api/auth/*`

**Files:**
- Modify: `apps/api/src/infrastructure/redis/redis.service.ts`
- Create: `apps/api/src/common/guards/rate-limit.guard.ts`
- Modify: `apps/api/src/modules/auth/auth.controller.ts`
- Modify: `apps/api/src/modules/auth/auth.service.ts:357-419`
- Test: `apps/api/src/common/__tests__/bootstrap-security.spec.ts`
- Test: `apps/api/src/modules/auth/__tests__/auth.service.spec.ts`

**Interfaces:**
- Produces in `apps/api/src/infrastructure/redis/redis.service.ts`:
  ```ts
  export interface RateLimitCounterResult {
    count: number;
    ttlSeconds: number;
  }

  // Method on RedisService:
  async incrementRateLimit(key: string, windowSeconds: number): Promise<RateLimitCounterResult>;
  ```
- Produces in `apps/api/src/common/guards/rate-limit.guard.ts`:
  ```ts
  export interface RateLimitRule {
    namespace: string;
    limit: number;
    windowSeconds: number;
  }

  export const RateLimit = (...rules: RateLimitRule[]) => SetMetadata(RATE_LIMIT_KEY, rules);

  @Injectable()
  export class RateLimitGuard implements CanActivate { ... }
  ```

- [ ] **Step 1: Write failing tests for `incrementRateLimit`, `RateLimitGuard`, and `/api/auth/*` throttling**
  - In `apps/api/src/common/__tests__/bootstrap-security.spec.ts`, test `RedisService.incrementRateLimit(key, 30)` increments atomically and returns positive `ttlSeconds`.
  - In `apps/api/src/modules/auth/__tests__/auth.service.spec.ts`, add a test block using a unique `x-forwarded-for` test IP (`198.51.100.201` / `198.51.100.202` via loopback trusted proxy) verifying:
    - 10 failed `POST /api/auth/login` attempts with wrong password trigger `429 RATE_LIMITED` on attempt 11 (and a successful login from another IP resets/doesn't lock unrelated IP, while successful login clears the `(ip, email)` failed counter).
    - Exceeding per-IP limit on `POST /api/auth/register` (after 15 requests from `198.51.100.203`) returns `429 RATE_LIMITED` with a numeric `retry-after` response header.

- [ ] **Step 2: Run targeted tests to verify they fail**
  Run: `pnpm --filter @rustfs-cloud/api test src/common/__tests__/bootstrap-security.spec.ts src/modules/auth/__tests__/auth.service.spec.ts`
  Expected: FAIL (`incrementRateLimit` missing / 429 not returned).

- [ ] **Step 3: Implement `incrementRateLimit`, `RateLimitGuard`, and wire to `AuthController` + `AuthService.login`**
  - In `apps/api/src/infrastructure/redis/redis.service.ts`, add `incrementRateLimit(key: string, windowSeconds: number)` via Lua `INCR` + conditional `EXPIRE` + `TTL`.
  - Create `apps/api/src/common/guards/rate-limit.guard.ts`: reads `@RateLimit(...)` rules via `Reflector`, computes normalized IP from `req.ip` (fallback `'unknown'`), calls `redis.incrementRateLimit(\`rl:${rule.namespace}:${ipKey}\`, rule.windowSeconds)`, sets `reply.header('Retry-After', String(Math.max(1, ttlSeconds)))` and throws `AppError('RATE_LIMITED', 429, 'Too many requests, please try again later')` when `count > rule.limit`.
  - In `apps/api/src/modules/auth/auth.controller.ts`, apply `@UseGuards(RateLimitGuard)` + `@RateLimit(...)` on:
    - `register`: `{ namespace: 'auth_register', limit: 15, windowSeconds: 300 }`
    - `verifyEmail`: `{ namespace: 'auth_verify', limit: 20, windowSeconds: 300 }`
    - `resendVerification`: `{ namespace: 'auth_resend', limit: 15, windowSeconds: 300 }`
    - `login`: `{ namespace: 'auth_login_ip', limit: 30, windowSeconds: 60 }`
    - `refresh`: `{ namespace: 'auth_refresh', limit: 60, windowSeconds: 60 }`
    - `forgotPassword`: `{ namespace: 'auth_forgot', limit: 15, windowSeconds: 300 }`
    - `resetPassword`: `{ namespace: 'auth_reset', limit: 15, windowSeconds: 300 }`
  - In `apps/api/src/modules/auth/auth.service.ts` (`login`), track failed attempts in Redis at `auth:login_fail:${normalizedIp ?? 'unknown'}:${email}` (`windowSeconds: 900`, max `10` failed attempts). Check count >= 10 before Argon2 verify (throw `429 RATE_LIMITED`), increment on invalid credentials, and `redis.del(failKey)` on successful login. Clean up test rate-limit keys in `auth.service.spec.ts` `afterAll`.

- [ ] **Step 4: Run targeted tests, typecheck, and lint**
  Run: `pnpm --filter @rustfs-cloud/api test src/common/__tests__/bootstrap-security.spec.ts src/modules/auth/__tests__/auth.service.spec.ts && pnpm --filter @rustfs-cloud/api typecheck && pnpm --filter @rustfs-cloud/api lint`
  Expected: PASS (`0` errors, all existing auth tests stay green).

- [ ] **Step 5: Commit**
  ```bash
  git add apps/api/src/infrastructure/redis/redis.service.ts apps/api/src/common/guards/rate-limit.guard.ts apps/api/src/modules/auth/auth.controller.ts apps/api/src/modules/auth/auth.service.ts apps/api/src/common/__tests__/bootstrap-security.spec.ts apps/api/src/modules/auth/__tests__/auth.service.spec.ts
  git commit -m "feat(security): add Redis RateLimitGuard and failed-login throttling on auth endpoints"
  ```

---

### Task 3: Redis Per-User Lock, Short DB Transactions & Safe Ordering (`BucketsService` + `AdminService`)

**Files:**
- Modify: `apps/api/src/infrastructure/redis/redis.service.ts`
- Modify: `apps/api/src/modules/buckets/buckets.service.ts`
- Modify: `apps/api/src/modules/admin/admin.service.ts`
- Test: `apps/api/src/common/__tests__/bootstrap-security.spec.ts`
- Test: `apps/api/src/modules/buckets/__tests__/buckets.service.spec.ts`
- Test: `apps/api/src/modules/admin/__tests__/admin.service.spec.ts`

**Interfaces:**
- Produces in `apps/api/src/infrastructure/redis/redis.service.ts`:
  ```ts
  export interface UserLockOptions {
    ttlSeconds?: number;     // default 30
    waitTimeoutMs?: number;  // default 15_000
  }

  // Method on RedisService:
  async withUserLock<T>(
    userId: string,
    task: () => Promise<T>,
    opts?: UserLockOptions,
  ): Promise<T>;
  ```

- [ ] **Step 1: Write failing tests for `withUserLock`, non-blocking DB lock behavior, `deleteBucket` rollback safety, `suspendTenant` rollback safety, and `pending` rejection in `BucketsService`**
  - In `apps/api/src/common/__tests__/bootstrap-security.spec.ts`: test `withUserLock` serializes two concurrent tasks for the same `userId`, verifies owner-token release doesn't delete another holder's lock if expired/swapped, and throws `409 CONFLICT` on `waitTimeoutMs` expiration.
  - In `apps/api/src/modules/buckets/__tests__/buckets.service.spec.ts`:
    - Assert that when `rustfsS3.createBucketWithDefaults` runs, `users` row is NOT locked inside an open transaction (`pg_locks` or concurrent read/separate query succeeds without waiting on a `FOR UPDATE` row lock) while concurrent `createBucket` calls for the same `userId` are still serialized by `withUserLock` so total quota never exceeds plan limit.
    - In the existing `deleteBucket` test (`revokes all active bucket-scoped access keys...`): assert that when `rustfsS3.deleteBucket` rejects (e.g., `BUCKET_NOT_EMPTY` or `STORAGE_UNAVAILABLE`), all active scoped `accessKeys` (`k1`) remain `'active'` in DB and `deleteServiceAccount` was NOT called!
    - Assert `BucketsService.listBuckets` / `getOverview` rejects a `'pending'` user with `403 EMAIL_NOT_VERIFIED`.
  - In `apps/api/src/modules/admin/__tests__/admin.service.spec.ts`:
    - Add test verifying that if `rustfsAdmin.setIamUserStatus` (or `setPublicReadPolicy`) fails mid-way during `suspendTenant`, `users.status` and `jwt:bl:${userId}` are rolled back to `previousStatus` (`'active'`) and `null` respectively, rather than leaving split-brain state.

- [ ] **Step 2: Run targeted tests to verify they fail**
  Run: `pnpm --filter @rustfs-cloud/api test src/common/__tests__/bootstrap-security.spec.ts src/modules/buckets/__tests__/buckets.service.spec.ts src/modules/admin/__tests__/admin.service.spec.ts`
  Expected: FAIL (`withUserLock` missing / `deleteServiceAccount` called before `deleteBucket` / `suspendTenant` leaves `jwt:bl` set on error).

- [ ] **Step 3: Implement `withUserLock` and refactor `BucketsService` & `AdminService` per Spec §5.3**
  - In `apps/api/src/infrastructure/redis/redis.service.ts`: implement `withUserLock(userId, task, opts)` acquiring `lock:tenant:${userId}` with `randomBytes(16).toString('hex')`, backoff `50 -> 100 -> 200ms + jitter(0..40ms)` up to `waitTimeoutMs` (`15_000`), throwing `AppError('CONFLICT', 409, 'Another account storage operation is currently in progress')` on timeout, and releasing via Lua `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end`.
  - In `apps/api/src/modules/buckets/buckets.service.ts`:
    - Update `requireNonSuspendedUser` (or `requireActiveUser`): reject `status === 'pending'` with `403 EMAIL_NOT_VERIFIED` and `status !== 'active'` with `403 ACCOUNT_SUSPENDED`.
    - Wrap `createBucket`, `updateBucketQuota`, `deleteBucket`, and `syncUserUsage` in `this.redis.withUserLock(userId, ...)`:
      - `createBucket`: DB Short TX #1 (`FOR UPDATE` check) -> RustFS `createBucketWithDefaults` + `setBucketHardQuota` (outside TX, compensating `deleteBucket` on failure) -> DB Short TX #2 (`FOR UPDATE` re-check + `INSERT INTO buckets`, compensating `deleteBucket` on failure).
      - `updateBucketQuota`: DB Short TX #1 (`FOR UPDATE` check) -> RustFS `setBucketHardQuota` (outside TX) -> DB Short TX #2 (`FOR UPDATE` update `quotaBytes`, compensating `setBucketHardQuota(previousQuotaBytes)` on failure).
      - `syncUserUsage`: keep existing 2-TX ordering untouched (TX #1 saves shrunk `buckets.quotaBytes` before `setBucketHardQuota`, TX #2 flips `isOverQuota`), just wrapped in `withUserLock(userId)`.
      - `deleteBucket`: verify ownership & `isBucketEmpty` -> call `rustfsS3.deleteBucket` **FIRST** -> only on success, revoke scoped service accounts on RustFS & update `accessKeys` (`revoked`) + `buckets.deletedAt` in one short DB TX.
  - In `apps/api/src/modules/admin/admin.service.ts`:
    - Wrap `suspendTenant`, `unsuspendTenant`, and `updateTenantQuota` in `this.redis.withUserLock(targetUserId, ...)`.
    - `updateTenantQuota`: read `getBucketUsage` outside TX -> DB Short TX #1 (`FOR UPDATE` validates plan, writes usage cache, and for `over_quota_recovery_rebalance` persists shrunk `buckets.quotaBytes` while keeping `isOverQuota = true` & `planId` untouched) -> RustFS `applyHardQuotas` outside TX (with rollback on error) -> DB Short TX #2 (`FOR UPDATE` writes `buckets.quotaBytes` for non-recovery `autoRebalance`, `users.planId`, `users.customStorageBytes`, `users.isOverQuota`; compensates RustFS quotas if TX #2 fails).
    - `suspendTenant`: DB Short TX #1 (`users.status = 'suspended'`, revoke `authSessions`) + set `jwt:bl:${userId} = '1'` -> RustFS IAM deny + disable + strip public bucket policies (updating DB `isPublicRead = false` per privatized bucket) -> on RustFS error, compensate by restoring `users.status = previousStatus`, deleting `jwt:bl:${userId}`, and best-effort restoring IAM status/policy if mutated.

- [ ] **Step 4: Run targeted tests, typecheck, and lint**
  Run: `pnpm --filter @rustfs-cloud/api test src/common/__tests__/bootstrap-security.spec.ts src/modules/buckets/__tests__/buckets.service.spec.ts src/modules/admin/__tests__/admin.service.spec.ts && pnpm --filter @rustfs-cloud/api typecheck && pnpm --filter @rustfs-cloud/api lint`
  Expected: PASS (`0` errors).

- [ ] **Step 5: Commit**
  ```bash
  git add apps/api/src/infrastructure/redis/redis.service.ts apps/api/src/modules/buckets/buckets.service.ts apps/api/src/modules/admin/admin.service.ts apps/api/src/common/__tests__/bootstrap-security.spec.ts apps/api/src/modules/buckets/__tests__/buckets.service.spec.ts apps/api/src/modules/admin/__tests__/admin.service.spec.ts
  git commit -m "fix(concurrency): decouple RustFS calls from PG FOR UPDATE via Redis user lock and fix deleteBucket/suspendTenant rollback"
  ```

---

### Task 4: Frontend React 19 State Reset & `M3Select` Portal / Disabled Search Index Fix (`apps/web`)

**Files:**
- Modify: `apps/web/src/features/objects/object-inspector.tsx:77-83`
- Modify: `apps/web/src/features/objects/object-table.tsx:612-619`
- Modify: `apps/web/src/components/m3-select.tsx`
- Test: `apps/web/src/components/__tests__/m3-select.spec.tsx`
- Test: `apps/web/src/features/objects/__tests__/object-browser.spec.tsx`

**Interfaces:**
- No public prop signature changes to `M3Select`, `ObjectInspector`, or `BucketBrowserScreen`.

- [ ] **Step 1: Write failing tests for `M3Select` disabled search highlight, portal outside `<dialog>` vs inline inside `<dialog>`, and `ObjectInspector` state reset**
  - In `apps/web/src/components/__tests__/m3-select.spec.tsx`:
    - Add test where options are `[{ value: 'a-disabled', label: 'Alpha', disabled: true }, { value: 'b-active', label: 'Alpha Two' }, ...7 more]`; opening menu and typing `'Alpha'` then pressing `Enter` selects `'b-active'` (never the disabled option at index 0).
    - Add test verifying that when `M3Select` is rendered *outside* `<dialog>` (inside an `overflow-hidden` container), `[data-m3-select-popover="true"]` is mounted directly under `document.body`; and when rendered *inside* `<M3Dialog>`, `[data-m3-select-popover="true"]` stays inside the `<dialog>` element.
  - In `apps/web/src/features/objects/__tests__/object-browser.spec.tsx`:
    - Add test asserting switching between two inspected objects resets `copiedShare` / `imageLoadFailed` state cleanly.

- [ ] **Step 2: Run targeted web tests to verify they fail**
  Run: `pnpm --filter @rustfs-cloud/web test src/components/__tests__/m3-select.spec.tsx src/features/objects/__tests__/object-browser.spec.tsx`
  Expected: FAIL (`activeIndex` lands on disabled option / popover not portaled outside `<dialog>`).

- [ ] **Step 3: Fix `ObjectInspector`, `ObjectTable`, and `M3Select`**
  - In `apps/web/src/features/objects/object-inspector.tsx`: replace `lastObjectKeyRef` with `const [trackedObjectKey, setTrackedObjectKey] = useState(objectKey);` and reset `copiedShare`, `actionError`, `imageLoadFailed` when `trackedObjectKey !== objectKey`.
  - In `apps/web/src/features/objects/object-table.tsx`: replace `lastBucketNameRef` with `const [trackedBucketName, setTrackedBucketName] = useState(bucketName);` and reset `currentPrefix`, `selectedRowIds`, `inspectedObject`, `mutationError` when `trackedBucketName !== bucketName`.
  - In `apps/web/src/components/m3-select.tsx`:
    - Compute `insideDialog` when opening (`Boolean(containerRef.current?.closest('dialog'))`) and store in state `usePortal` (`!insideDialog`).
    - When `open && position`, render popover via `createPortal(popoverEl, document.body)` if `usePortal && typeof document !== 'undefined'`, otherwise render inline inside `containerRef` (preserving `<dialog>.showModal()` top-layer stacking).
    - Update `handlePointerDown` to ignore targets inside `containerRef.current` OR `popoverRef.current`.
    - In `searchInputRef` `onChange`, compute `const nextQuery = e.target.value;`, compute `nextFiltered` matching the same predicate, and set `activeIndex` to `nextFiltered.findIndex((opt) => !opt.disabled)` (so `-1` if none enabled, or first enabled match).

- [ ] **Step 4: Run targeted web tests, typecheck, and lint**
  Run: `pnpm --filter @rustfs-cloud/web test && pnpm --filter @rustfs-cloud/web typecheck && pnpm --filter @rustfs-cloud/web lint`
  Expected: PASS (`0` errors).

- [ ] **Step 5: Commit**
  ```bash
  git add apps/web/src/features/objects/object-inspector.tsx apps/web/src/features/objects/object-table.tsx apps/web/src/components/m3-select.tsx apps/web/src/components/__tests__/m3-select.spec.tsx apps/web/src/features/objects/__tests__/object-browser.spec.tsx
  git commit -m "fix(web): replace render-phase ref mutations with React 19 state sync and harden M3Select portal and search index"
  ```

---

### Task 5: Full Verification (`typecheck`, `lint`, `test`, `test:e2e`)

**Files:**
- Verify only (no code edits expected unless E2E exposes a regression).

- [ ] **Step 1: Run full monorepo `typecheck`, `lint`, and `test`**
  Run: `pnpm typecheck && pnpm lint && pnpm test`
  Expected: All 3 tasks exit `0` across `@rustfs-cloud/shared`, `@rustfs-cloud/api`, `@rustfs-cloud/web`.

- [ ] **Step 2: Run Playwright E2E suite against live local stack**
  Run: `pnpm test:e2e`
  Expected: All Playwright tests in `e2e/mvp-acceptance.spec.ts` pass (exit `0`).

- [ ] **Step 3: Check `git status` & `git log -n 5`**
  Verify clean working tree and clean atomic commits.
