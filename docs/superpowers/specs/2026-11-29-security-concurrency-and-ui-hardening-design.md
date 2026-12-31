# Thiết kế: Vá Triệt để Bảo mật, Concurrency Lock & Lỗi UI/State (Pre-Feature Hardening)

- **Ngày:** 2026-11-29
- **Quy mô:** Project (`apps/api`, `apps/web`, `packages/shared`, integration + E2E tests)
- **Mục tiêu tổng thể:** Khắc phục toàn bộ lỗ hổng bảo mật, lỗi nghẽn pool DB khi giữ lock lâu, rủi ro split-brain khi rollback và lỗi React 19 / UI edge-cases trên bản MVP trước khi phát triển tính năng mới.

---

## 1. Mục tiêu & Lý do (Intent & Why)
Bản MVP **Zeno** hiện tại đã có kiến trúc Control/Data Plane tốt và vượt qua toàn bộ unit/integration tests, nhưng quá trình rà soát code chỉ ra 4 nhóm lỗi nghiêm trọng có thể gây rủi ro bảo mật hoặc sập/kẹt trạng thái khi mở rộng tính năng:
1. **Stored XSS khi preview qua `s3.` / `localhost`:** `presign-get` khi xem trước (`download: false`) không ép `ResponseContentType` an toàn, còn `ObjectInspector` nhúng `<iframe src={shareUrl}>` cho bất kỳ file đuôi `.pdf` nào mà không có cơ chế ngăn HTML/SVG/JS thực thi.
2. **Thiếu Rate Limit chống Brute-Force & Spam trên `/api/auth/*`:** `login`, `verify-email`, `reset-password`, `refresh` không có rate limit; `register`/`forgot-password`/`resend-verification` chỉ limit theo email, dễ bị spam Argon2id làm nghẽn CPU hoặc cạn quota mail.
3. **Giữ DB lock `FOR UPDATE` xuyên suốt HTTP call & polling 10s + Split-brain ở `deleteBucket`/`suspendTenant`:** `BucketsService` và `AdminService` giữ connection `pg.Pool` (`max: 15`) trong lúc chờ RustFS và polling `datausageinfo`; `deleteBucket` thu hồi access key trước khi xoá bucket; `suspendTenant` đổi session/blacklist trước khi cập nhật `users.status` và thiếu rollback nếu RustFS lỗi giữa chừng.
4. **Lỗi React 19 render-phase `ref` mutation, `M3Select` edge-cases & thiếu check `pending` ở `BucketsService`:** `ObjectInspector` và `ObjectTable` sửa `ref.current` trong thân render để gọi `setState`; `M3Select` đặt `activeIndex = 0` vào option `disabled` khi gõ search và có thể bị cắt bởi `overflow-hidden` khi đặt ngoài `<dialog>`.

---

## 2. Goals, Non-goals & Anti-goals
- **Goals:**
  - Chặn triệt để Stored XSS qua `ResponseContentType` / `ResponseContentDisposition` ở `presign-get` mà vẫn giữ hoạt động preview ảnh/PDF trên trình duyệt.
  - Bổ sung `RedisRateLimitGuard` dùng chung cho `/api/auth/*` (theo IP + cặp IP/email), không thêm dependency ngoài.
  - Giải phóng PostgreSQL connection khỏi các thao tác gọi RustFS bằng Redis per-user mutex + short `FOR UPDATE` transactions, đồng thời sửa thứ tự rollback của `deleteBucket` và `suspendTenant`.
  - Vá triệt để lỗi React 19 render `ref` ở `ObjectInspector`/`ObjectTable`, sửa `M3Select` (portal an toàn ngoài `<dialog>` + skip option `disabled` khi lọc), và đồng bộ kiểm tra `status !== 'active'` ở `BucketsService`.
  - Xác minh toàn bộ bằng `pnpm typecheck`, `pnpm lint`, `pnpm test`, và `pnpm test:e2e`.
- **Non-goals:**
  - Chưa xây dựng tính năng sản phẩm mới (sẽ brainstorm & thiết kế riêng ngay sau đợt hardening này).
  - Không thay đổi cấu trúc bảng PostgreSQL hiện tại (không cần DB migration).
  - Không thay đổi cơ chế `seed.ts` hoặc thay thế `M3Dialog`.
- **Anti-goals:**
  - Không giữ connection PostgreSQL mở trong khi poll RustFS.
  - Không phá vỡ `M3Select` bên trong `<dialog>.showModal()` (`top-layer`) khi xử lý portal.
  - Không làm hỏng các test hiện có trong `auth.service.spec.ts`, `buckets.service.spec.ts`, `admin.service.spec.ts`, `objects.service.spec.ts`, `object-browser.spec.tsx`, `m3-select.spec.tsx`, và `e2e/mvp-acceptance.spec.ts`.

---

## 3. Ràng buộc kỹ thuật (Constraints)
- **Tuân thủ `AGENT.md`:**
  - Mọi SDK/SigV4 call tới RustFS nằm gọn trong `apps/api/src/infrastructure/rustfs/`.
  - `pg.Pool` giới hạn `max: 15`; vẫn giữ `SELECT ... FROM users WHERE id = $1 FOR UPDATE` ở tầng DB khi đọc/ghi hạn mức quota, nhưng transaction phải kết thúc nhanh chóng (chỉ chứa query DB).
  - `M3Dialog` dùng HTML5 `<dialog>.showModal()` (`top-layer`): popover đặt bên trong `<dialog>` không được `createPortal(..., document.body)` kẻo bị chìm sau backdrop của `<dialog>`.
  - Giữ tương thích với hợp đồng API hiện có ở `packages/shared` (không làm gãy frontend hoặc E2E).

---

## 4. Các phương án đã cân nhắc & Đã chọn (Approaches)

1. **Bảo mật Preview & Content-Type:**
   - **Đã chọn:** Ép `ResponseContentType` & `ResponseContentDisposition` theo allowlist an toàn khi `presignGet` chạy ở chế độ preview (`download !== true`). Các MIME an toàn (`application/pdf`, ảnh raster `image/png|jpeg|gif|webp|avif|bmp|x-icon`, `text/plain`, `text/csv`, `application/json`, video/audio chuẩn) được ép `ResponseContentType` khớp với phần mở rộng an toàn; các loại chủ động/nguy hiểm (`text/html`, `image/svg+xml`, `application/xhtml+xml`, `text/javascript`, `application/javascript`, `text/xml`, `application/xml` hoặc loại không thuộc allowlist inline) bị ép `ResponseContentType: application/octet-stream` và `ResponseContentDisposition: attachment`.
   - *Trade-off:* Không chặn người dùng upload file `.html`/`.svg` lên lưu trữ (vẫn dùng làm static/asset bucket được), nhưng bất kỳ link `presign-get` preview nào đều không thể thực thi JS trên origin `s3.` hay `localhost`. `ObjectInspector` giữ `<iframe src={shareUrl} />` để PDF viewer tích hợp của Chrome/Edge hoạt động bình thường.
2. **Rate Limiting cho `/api/auth/*`:**
   - **Đã chọn:** Tự xây `RateLimitGuard` + `@RateLimit(...)` decorator dùng `RedisService` (fixed-window atomic Lua script `INCR` + `EXPIRE`), không cài thêm package ngoài, hỗ trợ đặt nhiều bucket key (theo `ip` và theo `ip + email`), trả `429 RATE_LIMITED` kèm header `Retry-After`.
   - *Trade-off:* Đủ nhẹ, chạy đồng nhất cả với Fastify `app.inject()` trong test lẫn production sau Caddy `trustProxy`.
3. **Concurrency Lock & Rollback (`BucketsService` & `AdminService`):**
   - **Đã chọn:** Bổ sung helper phân tán `withUserLock(userId)` trên `RedisService` (`SET NX EX 30` với token ngẫu nhiên, spin-wait có jitter tối đa ~15s, nhả lock bằng Lua script kiểm tra đúng token chủ sở hữu). Bọc `withUserLock` ngoài các hàm thay đổi bucket/quota/suspend; tách mỗi hàm thành 3 bước: (a) short DB `FOR UPDATE` check, (b) gọi RustFS ngoài DB transaction (có rollback nội bộ RustFS), (c) short DB `FOR UPDATE` commit (có rollback RustFS nếu DB fail). Đồng thời đảo thứ tự `deleteBucket` (xoá bucket trên RustFS trước khi thu hồi access keys) và bổ sung rollback trạng thái DB/Redis/IAM cho `suspendTenant`.
   - *Trade-off:* Đảm bảo đồng thời cả tính tuần tự concurrency lẫn không giữ connection Postgres trong lúc chờ polling RustFS 10s. Nếu Redis lỗi không lấy được lock sau 15s, trả `409 CONFLICT`.
4. **Frontend React 19 & `M3Select` & `BucketsService` status:**
   - **Đã chọn:** Sửa pattern `ref` trong render thành React state-sync chuẩn (`useState` lưu `prevKey` so sánh để reset state hoặc `key` prop); cập nhật `M3Select` tìm option không `disabled` đầu tiên khi lọc search và chọn portal target thông minh (nếu `containerRef` nằm trong `<dialog>` thì render tại chỗ/trong `<dialog>`, nếu nằm ngoài `<dialog>` thì `createPortal(..., document.body)`). Kiểm tra đủ `status !== 'active'` ở `BucketsService.requireNonSuspendedUser`.

---

## 5. Thiết kế chi tiết từng phần

### 5.1. Bảo mật `presignGet` & Preview (`apps/api` + `apps/web`)
- **Backend (`apps/api/src/infrastructure/rustfs/policy-builder.ts` & `rustfs-s3.client.ts`):**
  - Thêm helper `resolvePreviewResponseHeaders(key: string): { contentType: string; forceAttachment: boolean }`:
    - Dựa vào phần mở rộng của `key` (lowercase, sau dấu `.` cuối cùng ở tên file):
      - Safe inline map: `pdf -> application/pdf`, `png -> image/png`, `jpg/jpeg -> image/jpeg`, `gif -> image/gif`, `webp -> image/webp`, `avif -> image/avif`, `bmp -> image/bmp`, `ico -> image/x-icon`, `txt -> text/plain; charset=utf-8`, `csv -> text/csv; charset=utf-8`, `json -> application/json`, `mp4 -> video/mp4`, `webm -> video/webm`, `mp3 -> audio/mpeg`, `wav -> audio/wav`.
      - Mọi phần mở rộng khác (bao gồm `.html`, `.htm`, `.svg`, `.xhtml`, `.js`, `.mjs`, `.xml`, `.exe`, hoặc không có đuôi): trả `{ contentType: 'application/octet-stream', forceAttachment: true }`.
  - Trong `RustfsS3Service.signGetObject(bucketName, key, opts)`:
    - Nếu `opts.download === true`: giữ `ResponseContentDisposition: buildContentDispositionAttachment(safeKey)`.
    - Nếu `opts.download !== true` (preview / share link):
      - Gọi `resolvePreviewResponseHeaders(safeKey)`.
      - Luôn gán `ResponseContentType: resolved.contentType`.
      - Nếu `resolved.forceAttachment === true`, gán thêm `ResponseContentDisposition: buildContentDispositionAttachment(safeKey)`; ngược lại gán `ResponseContentDisposition: 'inline'`.
- **Frontend (`apps/web/src/features/objects/object-inspector.tsx` & `mime-utils.ts`):**
  - Trong `mime-utils.ts`: `isPreviewableImage(mimeType)` chỉ trả `true` cho các MIME ảnh raster an toàn (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/bmp`, `image/x-icon`), không preview inline `image/svg+xml`.
  - Trong `object-inspector.tsx`: thêm `referrerPolicy="no-referrer"` cho `<img>` và `<iframe>` preview; bỏ đột biến `ref` trong lúc render (thay bằng state `prevObjectKey` hoặc reset qua `useState`).

### 5.2. Rate Limiting `/api/auth/*` (`apps/api`)
- **Redis Atomic Window (`RedisService.incrementRateLimit(key, windowSeconds)`):**
  - Thực thi Lua script:
    ```lua
    local count = redis.call("INCR", KEYS[1])
    if count == 1 then
      redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
    end
    local ttl = redis.call("TTL", KEYS[1])
    return {count, ttl}
    ```
- **Guard & Decorator (`apps/api/src/common/guards/rate-limit.guard.ts`):**
  - Hỗ trợ metadata `@RateLimit({ namespace, limit, windowSeconds, keyMode: 'ip' | 'ip_and_email' })` (có thể gắn nhiều rule qua mảng).
  - Áp dụng trên `AuthController`:
    - `POST /api/auth/login`: `ip` limit `30 / 60s` + kiểm tra thêm failed login counter theo `(ip, normalizedEmail)` (ví dụ `10 lần sai / 900s`, reset khi đăng nhập đúng) trong `AuthService.login`. *Lưu ý:* chọn ngưỡng IP `30 / 60s` để không làm gãy chuỗi test tích hợp trong `auth.service.spec.ts` chạy từ `127.0.0.1`, đồng thời vẫn chặn brute-force hiệu quả theo `(ip, email)` sau 10 lần sai.
    - `POST /api/auth/register`: `ip` limit `15 / 300s` (kèm rule hiện có `1 / 60s` theo `email`).
    - `POST /api/auth/forgot-password`: `ip` limit `15 / 300s` (kèm `1 / 60s` theo `email`).
    - `POST /api/auth/resend-verification`: `ip` limit `15 / 300s` (kèm `1 / 60s` theo `email`).
    - `POST /api/auth/verify-email`: `ip` limit `20 / 300s`.
    - `POST /api/auth/reset-password`: `ip` limit `15 / 300s`.
    - `POST /api/auth/refresh`: `ip` limit `60 / 60s`.
  - Khi vượt ngưỡng: đặt header `Retry-After` (giây) trên Fastify reply và ném `AppError('RATE_LIMITED', 429, 'Too many requests, please try again later')`.

### 5.3. Redis Per-User Lock, Short DB Transactions & Safe Ordering (`apps/api`)
- **Redis Distributed User Lock (`RedisService.withUserLock(userId, fn)`):**
  - Lock key: `lock:tenant:${userId}`, TTL `30s`, value là `randomBytes(16).toString('hex')`.
  - Cơ chế thử lại: nếu `setNxEx` trả `false`, sleep `50ms -> 100ms -> 200ms` (+ jitter 0–40ms) tối đa `15_000ms`. Nếu quá hạn, ném `AppError('CONFLICT', 409, 'Another account storage operation is currently in progress')`.
  - Khi kết thúc (trong `finally`), gọi Lua script chỉ xoá key nếu value khớp với token của chính mình (tránh xoá nhầm lock của request khác nếu quá TTL).
- **`BucketsService.createBucket`:**
  - Chạy trong `withUserLock(userId)`:
    1. **DB Short TX #1 (`FOR UPDATE` trên `users`):** kiểm tra user `active`, `!isOverQuota`, plan tồn tại, `activeBuckets.length < plan.maxBuckets`, chưa trùng tên, `currentAllocated + quotaBytes <= effectiveLimit`. Không gọi RustFS trong TX này.
    2. **RustFS Calls (ngoài TX):** gọi `rustfsS3.createBucketWithDefaults(rustfsBucketName)` rồi `rustfsAdmin.setBucketHardQuota(rustfsBucketName, input.quotaBytes)` (có compensating `deleteBucket` nếu `setBucketHardQuota` lỗi).
    3. **DB Short TX #2 (`FOR UPDATE` trên `users`):** re-check nhanh `activeBuckets` & limit (đề phòng thay đổi từ ngoài lock) rồi `INSERT INTO buckets`. Nếu TX #2 lỗi, chạy compensating `rustfsS3.deleteBucket(rustfsBucketName)`.
- **`BucketsService.updateBucketQuota`:**
  - Chạy trong `withUserLock(userId)`:
    1. **DB Short TX #1 (`FOR UPDATE`):** kiểm tra user `active`, `!isOverQuota`, ownership bucket, `quotaBytes >= usedBytesCached`, và `otherAllocated + quotaBytes <= effectiveLimit`. Lấy snapshot `rustfsBucketName` và `previousQuotaBytes`.
    2. **RustFS Call (ngoài TX):** `rustfsAdmin.setBucketHardQuota(bucket.rustfsBucketName, input.quotaBytes)`.
    3. **DB Short TX #2 (`FOR UPDATE`):** `UPDATE buckets SET quota_bytes = ...`. Nếu TX #2 fail, rollback RustFS quota về `previousQuotaBytes`.
- **`BucketsService.syncUserUsage`:**
  - `syncUserUsage` hiện đã thực hiện các lời gọi RustFS ngoài DB transaction; chỉ cần bọc toàn bộ `syncUserUsage(userId)` trong `withUserLock(userId)` và **giữ nguyên cấu trúc 2-TX hiện có**:
    1. Đọc `getBucketUsage` từ RustFS ngoài TX.
    2. **DB Short TX #1 (`FOR UPDATE`):** cập nhật `usedBytesCached`, `objectCountCached`, `usageSyncedAt`, và nếu `isOverQuota && totalUsed <= effectiveLimit && totalQuota > effectiveLimit` thì thu hẹp và lưu `buckets.quotaBytes` ngay trong TX #1 (đảm bảo `SUM(buckets.quota_bytes) <= effective_plan_limit` TRƯỚC khi gọi RustFS theo đúng `AGENT.md` §4 và `buckets.service.spec.ts`), trong khi vẫn giữ nguyên `users.isOverQuota = true`.
    3. **RustFS Calls (ngoài TX):** gọi `setBucketHardQuota` cho `syncTargets`.
    4. **DB Short TX #2 (`FOR UPDATE`):** chỉ cập nhật `users.isOverQuota` sau khi các lệnh RustFS thành công.
- **`AdminService.updateTenantQuota`:**
  - Chạy trong `withUserLock(targetUserId)`:
    1. Đọc danh sách buckets + `getBucketUsage` từ RustFS ngoài TX.
    2. **DB Short TX #1 (`FOR UPDATE` trên `users`):** kiểm tra `nextPlan`, cập nhật `usedBytesCached`/`objectCountCached`/`usageSyncedAt`, tính toán kịch bản (`over_quota_clamp`, `soft_downgrade`, `auto_rebalance`, `over_quota_recovery_rebalance`, `upgrade_or_within_limit`). Riêng nhánh `over_quota_recovery_rebalance` (khi `lockedUser.isOverQuota === true`), lưu `buckets.quotaBytes` đã thu hẹp ngay trong TX #1 để giữ invariant của `AGENT.md` §4; chưa đổi `users.planId`, `users.customStorageBytes`, `users.isOverQuota` ở TX #1 (khớp `admin.service.spec.ts`).
    3. **RustFS Calls (ngoài TX):** áp dụng danh sách quota mới qua `applyHardQuotas` (có compensating rollback các bucket đã đổi về giá trị cũ nếu 1 bucket bị lỗi).
    4. **DB Short TX #2 (`FOR UPDATE` trên `users`):** cập nhật `buckets.quotaBytes` (cho nhánh `auto_rebalance` khi không over-quota), `users.planId`, `users.customStorageBytes`, `users.isOverQuota`. Nếu TX #2 fail, chạy compensating rollback `setBucketHardQuota` trên RustFS.
- **`BucketsService.deleteBucket` (Sửa thứ tự tránh mất key):**
  - Chạy trong `withUserLock(userId)`:
    1. Kiểm tra ownership + `rustfsS3.isBucketEmpty(bucket.rustfsBucketName)` (trả `409 BUCKET_NOT_EMPTY` nếu không rỗng).
    2. Gọi `rustfsS3.deleteBucket(bucket.rustfsBucketName)` **TRƯỚC** (nếu S3 SDK vừa upload song song làm bucket không rỗng, RustFS ném lỗi `BucketNotEmpty` -> map `409 BUCKET_NOT_EMPTY`, các access key của bucket vẫn nguyên vẹn).
    3. Chỉ sau khi RustFS xoá bucket thành công: đọc `activeScopedKeys`, gọi `rustfsAdmin.deleteServiceAccount` cho từng key, rồi chạy 1 DB transaction cập nhật `accessKeys.status = 'revoked'` và `buckets.deletedAt = now()`.
- **`AdminService.suspendTenant` (Đảm bảo nhất quán trạng thái + Rollback):**
  - Chạy trong `withUserLock(targetUserId)`:
    1. Lưu `previousStatus = user.status` và danh sách `publicBuckets`.
    2. **Short DB TX + Redis:** cập nhật `users.status = 'suspended'`, revoke `authSessions`, ghi `jwt:bl:${user.id} = '1'` (15 phút).
    3. **RustFS Enforcement:** nếu `iamProvisionedAt !== null`, attach deny policy + disable IAM user; lặp qua `publicBuckets` tắt public policy + bật `PublicAccessBlock` + cập nhật DB `isPublicRead = false`.
    4. **Compensating Rollback nếu Step 3 lỗi:** khôi phục `users.status = previousStatus`, xoá `jwt:bl:${user.id}`, và nếu đã disable/đổi policy IAM user thì gọi lại `setIamUserStatus(true)` + `attachUserPolicy(buildTenantIamPolicy(...))` (best-effort) trước khi ném lỗi gốc ra ngoài.
- **`BucketsService.requireNonSuspendedUser`:**
  - Kiểm tra đầy đủ: `pending` -> `403 EMAIL_NOT_VERIFIED`, `!== 'active'` -> `403 ACCOUNT_SUSPENDED` (đồng bộ với `ObjectsService` và `AccessKeysService`).

### 5.4. Frontend React 19 & `M3Select` (`apps/web`)
- **`ObjectInspector` (`object-inspector.tsx`) & `BucketBrowserScreen` (`object-table.tsx`):**
  - Loại bỏ hoàn toàn pattern đọc/ghi `ref.current` trong render để gọi `setState`.
  - Thay bằng React state-sync chuẩn:
    - Ở `ObjectInspector`: `const [trackedKey, setTrackedKey] = useState(objectKey); if (trackedKey !== objectKey) { setTrackedKey(objectKey); setCopiedShare(false); setActionError(null); setImageLoadFailed(false); }`
    - Ở `BucketBrowserScreen`: `const [trackedBucketName, setTrackedBucketName] = useState(bucketName); if (trackedBucketName !== bucketName) { setTrackedBucketName(bucketName); setCurrentPrefix(''); setSelectedRowIds(new Set()); setInspectedObject(null); setMutationError(null); }`
- **`M3Select` (`m3-select.tsx`):**
  - Khi gõ trong ô tìm kiếm (`searchInputRef.onChange`), tính `firstEnabled = nextFiltered.findIndex((opt) => !opt.disabled)` thay vì `setActiveIndex(0)` (tránh highlight option bị `disabled`).
  - Portal thông minh khi `open && position`: kiểm tra `const insideDialog = Boolean(containerRef.current?.closest('dialog'));` — nếu `insideDialog === true`, giữ render popover trong DOM của `M3Select` (để nằm trên `top-layer` của `<dialog>.showModal()`); nếu `insideDialog === false` và `typeof document !== 'undefined'`, dùng `createPortal(..., document.body)` để tránh bị cắt bởi `overflow-hidden` của card/panel cha. Cập nhật `handlePointerDown` để kiểm tra cả `containerRef.current?.contains(target)` lẫn `popoverRef.current?.contains(target)`.

---

## 6. Phần giao cho bước thực thi (Left to Builder)
- Cập nhật/bổ sung test cho toàn bộ các điểm sửa:
  - Unit + integration tests cho `presignGet` (HTML/SVG ép `attachment` + `application/octet-stream`, PDF ép `application/pdf` + `inline`).
  - Integration tests cho `RateLimitGuard` & failed-login lock (dùng `x-forwarded-for` hoặc IP riêng trong test để kiểm chứng `429 RATE_LIMITED` + `Retry-After` mà không ảnh hưởng suite `auth.service.spec.ts`).
  - Integration tests cho `withUserLock`, `deleteBucket` fail giữ nguyên access keys, `suspendTenant` fail rollback `users.status` + `jwt:bl`, và `BucketsService` từ chối user `pending`.
  - Vitest UI tests cho `ObjectInspector` (SVG không render `<img>`, chuyển object reset state sạch sẽ), `BucketBrowserScreen` chuyển bucket, `M3Select` search bỏ qua option `disabled` đầu danh sách và portal ngoài `<dialog>` vs inline trong `<dialog>`.
- Chạy xác minh đầy đủ: `pnpm typecheck`, `pnpm lint`, `pnpm test`, và `pnpm test:e2e`.
