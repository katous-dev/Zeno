# Thiết kế: Zeno Media Engine & CDN Pipeline (Rust Media Gateway + HLS Video Worker)

- **Ngày:** 2026-11-29
- **Quy mô:** Project (`services/media` mới bằng Rust, `apps/api`, `packages/shared`, `apps/web`, `infra/caddy`, `infra/docker-compose*.yml`, DB migration)
- **Trạng thái:** Ready for Review — đã hoàn tất Builder Check & chốt các quyết định sản phẩm; chờ người dùng phê duyệt trước khi lập plan chi tiết.

---

## 1. Mục tiêu & Lý do (Intent & Why)

Zeno hiện là nền tảng lưu trữ S3 multi-tenant (Control Plane bằng NestJS/Fastify + PostgreSQL + Redis, Data Plane qua Caddy → RustFS `1.0.4`). Mục tiêu mở rộng tiếp theo là biến Zeno thành **Public Media Hosting & Media Engine cho các app bên ngoài**:
- App bên ngoài chỉ cần upload **1 file ảnh hoặc video gốc**, sau đó nhúng qua `cdn.<domain>` với khả năng tự động resize/crop/nén ảnh (`WebP`/`AVIF`) theo URL và phát video theo chuẩn **HLS adaptive streaming** (`360p/720p/1080p` + thumbnail).
- Giữ nguyên sự gọn nhẹ và bảo mật của bản MVP: không đẩy byte file qua container `api` (Node.js `512m` RAM), không làm hỏng tính tương thích S3 thuần trên `s3.<domain>`, và bảo vệ VPS khỏi bị spam CPU/RAM hay Stored XSS khi phát public.

---

## 2. Goals, Non-goals & Anti-goals

### Goals
- Tách `services/media` (1 codebase Rust duy nhất) chạy thành **2 container tách biệt trong production** để cô lập tải CPU/RAM:
  1. **`media-gateway` (`cdn.<domain>`):** Tối ưu & biến đổi ảnh đồng bộ (`JPG`/`PNG`/`WebP`/`AVIF`/`GIF`), strip metadata EXIF/GPS, phục vụ HLS playlists/segments, kiểm tra magic bytes chống XSS, hỗ trợ LRU disk cache tùy chọn ở chế độ Caddy-only, và thực thi xác thực Preset / HMAC URL.
  2. **`media-worker` (Async FFmpeg HLS):** Chạy nền riêng với volume đĩa tạm độc lập (`/var/lib/zeno-media-tmp`), xử lý job nén video + cắt HLS adaptive ladder (`<=` độ phân giải gốc, tối đa `360p/720p/1080p`) và trích xuất thumbnail bằng `ffmpeg`, ghi kết quả vào bucket hệ thống tách riêng.
- Tích hợp **Media API & Tenant API Keys** trên `apps/api` cho app bên ngoài (`init upload` → Presigned PUT/Multipart thẳng tới `s3.<domain>` → `complete` trigger job + **Webhook HMAC** báo hoàn tất/thất bại), đồng thời hỗ trợ **`auto_transcode_video` & nút "Chuyển HLS" thủ công ngay trên Zeno Dashboard (`apps/web`)**.
- Hỗ trợ browser upload trực tiếp từ domain app ngoài lên `s3.<domain>` qua cấu hình `upload_cors_origins` per-bucket (tách riêng khỏi `cdn_cors_origins`).
- Hỗ trợ **cả Bucket Public lẫn Bucket Private** trên `cdn.<domain>`: Public dùng Preset hoặc HMAC; Private bắt buộc HMAC token có thời hạn (Gateway tự truyền tiếp token vào playlist `.m3u8` và segment con).
- **Tính gộp dung lượng (gốc + HLS/thumbnail)** vào `effectiveStorageLimitBytes` của tenant để chặn upload/transcode mới khi vượt gói (`is_over_quota`), nhưng **không cắt ngang truy cập đọc CDN** đối với các file đã có.
- Tương thích mọi CDN Edge phổ biến (Cloudflare Free/Pro, AWS CloudFront, BunnyCDN, hoặc Caddy-only): định dạng ảnh tường minh trong URL/preset, không lệ thuộc `Vary: Accept`.

### Non-goals
- Không viết lại Control Plane (`auth`, `buckets`, `access-keys`, `admin`, `audit-logs`, `objects` presign) từ NestJS sang Rust.
- Không nén/transcode video đồng bộ ngay trong HTTP `GET` request.
- Không hỗ trợ live-streaming (RTMP/WebRTC) hay DRM (Widevine/FairPlay) trong v1.
- Chưa xây dựng tính năng Custom Domain (`CNAME` per-bucket) tự động cấp SSL cho từng khách hàng trong v1 (để pha sau, v1 dùng `cdn.<domain>` thống nhất).
- Chưa tính phí tự động theo băng thông Egress (nhưng có thể ghi log/counter phục vụ giai đoạn sau).

### Anti-goals
- Không route luồng upload file byte đi vòng qua container `api` Node.js.
- Không để bucket `is_public_read = true` render inline file `.html`, `.htm`, `.js`, `.svg` chứa script trên domain CDN.
- Không lưu file HLS/thumbnail vào chung bucket S3 mà user thao tác trực tiếp bằng S3 SDK (tránh user xóa nhầm làm vỡ link hoặc chết ngang khi Hard Quota của bucket gốc sắp đầy).
- Không dựa vào Redis làm nguồn lưu trạng thái job duy nhất (vì Redis hiện chạy thuần cache `--save ""` và `--maxmemory-policy allkeys-lru`).

---

## 3. Ràng buộc kỹ thuật (Constraints)

- **Từ kiến trúc hiện có trong repo:**
  - `apps/api`: `pg.Pool max: 15` (`DatabaseModule`), giữ invariant `withUserLock` + short `FOR UPDATE` transactions (không giữ DB lock xuyên suốt các HTTP call tới RustFS).
  - `redis`: Cấu hình `--maxmemory 128mb --maxmemory-policy allkeys-lru --save ""` (`infra/docker-compose.prod.yml`). Vì dữ liệu Redis có thể bị evict khi đầy RAM hoặc mất khi restart, **bảng job bền vững phải nằm ở PostgreSQL (`media_jobs`)**; Redis chỉ dùng cho cache metadata ngắn hạn, distributed lock, rate limit và tín hiệu đánh thức worker (`LPUSH`/`PUBLISH`).
  - `rustfs/rustfs:1.0.4`: Chạy 4-disk pool, `mem_limit: 1024m`. Mọi Admin/S3 interaction từ `apps/api` nằm trong `apps/api/src/infrastructure/rustfs/`.
  - Giới hạn số nguyên JS (`bigint({ mode: 'number' })`): Trần an toàn là `Number.MAX_SAFE_INTEGER` (~8 PiB); Multipart upload `S3_MAX_PARTS = 10_000`, `DEFAULT_MPU_PART_SIZE_BYTES = 8 MiB` (khi xử lý file lớn cần đảm bảo `partSize <= 5 GiB`).
  - `infra/caddy/Caddyfile`: Giữ `{$S3_DOMAIN}` unbuffered (`flush_interval -1`); bổ sung block `{$CDN_DOMAIN}` trỏ tới `services/media`.
- **An toàn tài nguyên VPS & Tách container:** FFmpeg encode video rất nặng CPU/RAM nên `media-gateway` và `media-worker` phải tách container riêng (`--mode gateway` vs `--mode worker`) trong `docker-compose.prod.yml` kèm giới hạn `mem_limit`/`cpus` rõ ràng (để FFmpeg không làm OOM Gateway HTTP, `rustfs`, `postgres` hay `api`). `media-worker` mount Docker volume đĩa riêng cho file tạm và giới hạn concurrency chặt chẽ (mặc định 1 job/worker, giới hạn `ffmpeg -threads`) kèm trần kích thước/thời lượng video riêng theo gói.
- **Tách biệt CORS Upload vs CDN:** Theo quy định an toàn trong `AGENT.md`, mặc định RustFS bucket chỉ cho `APP_URL`; khi mở rộng hỗ trợ browser upload từ app ngoài, **chỉ thêm các origin hợp lệ từ `buckets.upload_cors_origins`** (cấm `*` ở CORS `PUT`), tách biệt hoàn toàn với `buckets.cdn_cors_origins` (cho `GET`/`HEAD` trên `cdn.<domain>`). (Sẽ cập nhật ghi chú invariant tương ứng trong `AGENT.md` khi triển khai.)

---

## 4. Các phương án đã cân nhắc & Đã chọn (Approaches)

1. **Phương án 1 (ĐÃ CHỌN): Kiến trúc Tách luồng + 1 Rust Media Service hợp nhất (`services/media`)**
   - **Mô tả:** Giữ nguyên `s3.<domain>` cho upload/SDK; dùng Media API Keys + flow `init -> presign -> complete` trên `apps/api` để kích hoạt video job bền vững qua Postgres + Redis; `services/media` bằng Rust vừa phục vụ `cdn.<domain>` (resize ảnh tức thì + HLS/private token gate), vừa chạy worker FFmpeg xử lý video nền ghi vào bucket hệ thống tách riêng (`zeno-media-derived`).
   - **Trade-off:** App ngoài cần gọi Media API (`complete`) nếu muốn tự động cắt HLS khi upload video (còn ảnh upload qua S3 SDK vẫn dùng được `cdn.<domain>` ngay lập tức). Đổi lại hệ thống cực kỳ ổn định, không lệ thuộc vào webhook chưa kiểm chứng của `rustfs:1.0.4`, và chỉ vận hành thêm 1 codebase/service Rust duy nhất.
2. **Phương án 2 (Đã loại cho v1): 100% S3-Native + RustFS Bucket Event Webhook**
   - **Mô tả:** Bất kỳ `PutObject` nào từ S3 SDK tự kích hoạt webhook của RustFS để cắt HLS.
   - **Lý do loại:** Repo hiện chưa cấu hình hay smoke-test tính năng Bucket Notification của `rustfs:1.0.4`; dễ lệch trạng thái Postgres–RustFS khi webhook mất hoặc retry. (Vẫn có thể gắn thêm làm trigger phụ ở pha sau vào đúng bảng `media_jobs` mà không phá kiến trúc Phương án 1).
3. **Phương án 3 (Đã loại): Dùng sẵn `imgproxy` + Worker video tách rời**
   - **Mô tả:** Cắm container `imgproxy` cho ảnh và viết riêng worker khác cho video.
   - **Lý do loại:** Phải vận hành thêm 2 thành phần khác stack, khó đồng bộ logic kiểm tra tenant/bucket state (`is_public_read`, `status`, `is_over_quota`, CORS per-bucket, HLS token propagation) vào một chỗ thống nhất.

---

## 5. Thiết kế chi tiết các phần đã chốt (Architecture & Decided Design)

### 5.1. Topology & Định tuyến Domain
| Domain | Upstream (`Caddy`) | Nhiệm vụ |
| :--- | :--- | :--- |
| `{$APP_DOMAIN}` | `web:3000` | Dashboard Next.js |
| `{$API_DOMAIN}` | `api:4000` | Control Plane NestJS (Auth, Buckets, Keys, Media API, Webhooks) |
| `{$S3_DOMAIN}` | `rustfs:9000` (`flush_interval -1`) | S3 Data Plane thuần: AWS SDK, Access Keys, Presigned PUT/Multipart, Presigned GET nội bộ |
| `{$CDN_DOMAIN}` | `media-gateway:8080` (Rust) | Public/Signed Media Gateway (đứng sau Cloudflare / CloudFront / BunnyCDN hoặc chạy trực tiếp) |

### 5.2. Mô hình Dữ liệu & Lưu trữ Phái sinh (Derived Storage + Quota)
- **Bucket hệ thống tách riêng:** Tạo một bucket hệ thống ẩn ở RustFS lúc bootstrap (mặc định `zeno-media-derived`, cấu hình qua env `MEDIA_DERIVED_BUCKET`). Tenant không có quyền IAM trực tiếp trên bucket này (chỉ backend `api` và `services/media` dùng credential admin nội bộ).
- **Cấu trúc key trong `zeno-media-derived`:** `<userId>/<bucketId>/<assetId>/hls/master.m3u8`, `<assetId>/hls/<rendition>/index.m3u8`, `<assetId>/hls/<rendition>/seg_0001.ts` (hoặc `.m4s`), `<assetId>/poster.webp`.
- **Bảng PostgreSQL mới & mở rộng (thiết kế logic):**
  1. `media_api_keys`: `id`, `user_id`, `bucket_id` (nullable = all buckets của tenant), `name`, `key_prefix`, `key_hash` (SHA-256), `webhook_secret_encrypted` (AES-256-GCM bằng `MEDIA_SECRET_ENCRYPTION_KEY` trong env để ký HMAC webhook đi ra — *Architect call* tuân thủ Zero Secret Leakage), `scopes` (`upload`, `sign_url`, `read_jobs`), `status` (`active` | `revoked`), `last_used_at`, `created_at`.
  2. `media_assets`: `id` (UUID mới cho mỗi bản upload/overwrite), `user_id`, `bucket_id`, `object_key`, `kind` (`image` | `video`), `source_size_bytes`, `source_etag`, `mime_detected`, `width`, `height`, `duration_ms`, `derived_bucket`, `derived_prefix`, `derived_bytes` (default `0`), `hls_status` (`none` | `pending` | `processing` | `ready` | `failed`), `hls_renditions` (jsonb), `webhook_url`, `superseded_at` (timestamp khi có bản ghi đè thay thế), `created_at`, `updated_at`, `deleted_at`.
  3. `media_jobs`: `id`, `asset_id`, `user_id`, `bucket_id`, `job_type` (`video_hls`), `status` (`pending` | `processing` | `completed` | `failed` | `cancelled`), `attempts`, `max_attempts`, `last_error`, `locked_by`, `locked_at`, `started_at`, `finished_at`, `created_at`.
  4. Mở rộng `buckets`: `auto_transcode_video` (boolean, default `false`), `upload_cors_origins` (jsonb `string[]`, default `[]` — đồng bộ lên RustFS `PutBucketCors` kèm `APP_URL`, cấm `*`), `cdn_cors_origins` (jsonb `string[]`, default `["*"]` — chỉ cho `GET`/`HEAD` trên `cdn.<domain>`), `cdn_enabled` (boolean, default `true`).
  5. Mở rộng `plans`: `allow_video_hls` (boolean), `max_video_transcode_bytes` (bigint `{ mode: 'number' }`, nullable), `max_video_duration_sec` (integer, nullable). Seed mặc định (*Architect call*): `free` có `allow_video_hls = false`; `pro` có `allow_video_hls = true`, `max_video_transcode_bytes = 1 GiB`, `max_video_duration_sec = 1800` (30 phút).
- **Tính gộp Quota & Bảo vệ Hard Quota (*Architect call* giữ invariant `BucketsService`):**
  - `buckets.quotaBytes` **tiếp tục là Hard Quota cho các object gốc** trong bucket của user (`SUM(buckets.quotaBytes) <= effectiveStorageLimitBytes`, giữ nguyên `shrinkQuotasToFit` và tránh thu hẹp bucket quota giữa chừng gây lỗi RustFS).
  - Tổng dung lượng thực dùng của tenant = `SUM(buckets.used_bytes_cached)` + `SUM(media_assets.derived_bytes WHERE deleted_at IS NULL)`.
  - Trước khi xếp hàng hoặc chạy `video_hls`, kiểm tra headroom còn lại (`totalUsed + totalDerived + ước tính ~1.2x source_size_bytes <= effectiveStorageLimitBytes`); nếu không đủ trả `QUOTA_EXCEEDED` và báo qua webhook.
  - Khi tổng `used + derived > effectiveStorageLimitBytes` (kiểm tra ngay khi `complete` / xong transcode và trong `BucketsUsageCron` 5 phút), cập nhật `users.is_over_quota = true` để chặn upload mới và job transcode mới.
  - **Không chặn đọc CDN khi hết quota:** `media-gateway` **chỉ chặn HTTP `GET` trên `cdn.<domain>` khi `users.status === 'suspended'`, `buckets.deleted_at !== null`, hoặc `buckets.cdn_enabled === false`** — khi `is_over_quota = true`, các ảnh/video đã lưu vẫn tiếp tục phát bình thường.
- **Ghi đè (Overwrite) cùng `object_key` & Dọn dẹp đồng bộ (Cleanup):**
  - **Overwrite video cùng tên file:** Khi ghi đè `(bucket_id, object_key)`, hệ thống **tạo `assetId` & URL `/v/<newAssetId>/hls/master.m3u8` mới** (giữ nguyên tính `Cache-Control: immutable` của CDN và không làm gãy playback trong lúc đang nén bản mới). Bản cũ giữ nguyên trạng thái cho tới khi bản mới chạy xong (hoặc khi hoàn tất `complete` theo lựa chọn xóa/giữ), sau đó đánh dấu `superseded_at` / `deleted_at` và xóa `derived_prefix` cũ trên `zeno-media-derived`.
  - Khi user gọi `deleteObjects`, `emptyBucket`, hoặc `deleteBucket` từ Dashboard/API: đánh dấu `media_assets.deleted_at`, hủy các `media_jobs` chưa hoàn thành, và xóa prefix `<derived_prefix>` trên `zeno-media-derived` (có background sweep định kỳ dọn các `deleted_at` quá hạn phòng trường hợp xóa S3 bị lỗi mạng tạm thời).
  - Nếu file gốc bị xóa trực tiếp bằng S3 SDK ngoài luồng API, khi `services/media` gặp `404 NoSuchKey` từ `rustfs:9000` (hoặc qua cron đối chiếu định kỳ), đánh dấu orphan để dọn derived tương ứng.

### 5.3. Luồng Upload App Ngoài, Zeno Dashboard, Trigger Video & Webhook
- **Xác thực App ngoài:** Dùng `Authorization: Bearer zeno_mk_...` (từ `media_api_keys`), kiểm tra tenant `status === 'active'`, chưa bị `isOverQuota`, và phạm vi `bucket_id`.
- **Quy trình 3 bước cho Media API (không qua RAM `api`):**
  1. `POST /api/v1/media/uploads/init`: Nhận `bucketId`, `key`, `declaredSize`, `contentType`, `transcodeVideo?: boolean`, `webhookUrl?: string`. Kiểm tra `maxFileSizeBytes`, kiểm tra `quota` và trần `max_video_transcode_bytes` (nếu yêu cầu transcode), trả về URL Presigned PUT (hoặc Multipart Init + Part URLs) trỏ thẳng tới `{$S3_DOMAIN}` kèm `assetId` / `uploadSessionId`.
  2. App ngoài (từ backend hoặc trực tiếp từ trình duyệt nếu domain nằm trong `buckets.upload_cors_origins`) đẩy binary thẳng lên `{$S3_DOMAIN}` (`rustfs:9000`).
  3. `POST /api/v1/media/uploads/:assetId/complete`: `apps/api` gọi `HeadObject` lên RustFS để xác nhận file đã tồn tại + lấy `ContentLength` & `ETag` thật. Nếu là video và `bucket.auto_transcode_video || input.transcodeVideo`, tạo bản ghi `media_assets` + `media_jobs (status='pending')` trong Postgres và bắn tín hiệu `LPUSH` vào Redis `media:jobs:notify`.
- **Đồng bộ với Zeno Dashboard (`apps/web` + `ObjectsService`):**
  - Bổ sung endpoint xác nhận hoàn tất upload đơn (`POST /api/v1/buckets/:bucketId/objects/complete-put`) và hook vào `ObjectsService.completeMultipart` để khi `bucket.auto_transcode_video = true` và object là video hợp lệ, Dashboard upload cũng tự động tạo `media_assets` + xếp hàng `video_hls`.
  - Bổ sung endpoint & nút bấm **"Chuyển HLS"** thủ công (`POST /api/v1/buckets/:bucketId/objects/transcode`) trong `apps/web` cho các video đã upload sẵn trước đó (kể cả upload qua S3 SDK).
- **Webhook thông báo kết quả Video:**
  - Khi `media_jobs` chuyển `completed` hoặc `failed`, `apps/api` giải mã `webhook_secret_encrypted` của `media_api_key` tương ứng để gửi HTTP POST tới `webhook_url` đã đăng ký (bắt buộc HTTPS ở production, chặn private/loopback IP chống SSRF), kèm header `X-Zeno-Timestamp` và `X-Zeno-Signature` (`HMAC-SHA256`), retry exponential backoff tối đa 5 lần. Secret chỉ hiển thị 1 lần lúc tạo/rotate key, không lưu plaintext trong DB hay log.

### 5.4. Pipeline Xử lý Video (`media-worker` Container + FFmpeg)
- **Tách container & kiểm tra đầu vào:** `media-worker` (`--mode worker`) chạy container riêng với scratch volume riêng (`/var/lib/zeno-media-tmp`), `mem_limit: 1536m`, `cpus: 1.50`, concurrency mặc định `1` job đồng thời. Trước khi encode, chạy `ffprobe` kiểm tra `duration_ms <= plan.max_video_duration_sec * 1000` và stream hợp lệ; nếu vượt ngưỡng thì hủy job (`VIDEO_LIMIT_EXCEEDED`) và bắn webhook lỗi.
- **Adaptive Ladder không upscale:** Chỉ tạo các tầng có chiều cao `<= sourceHeight` trong tập cố định `[360p, 720p, 1080p]` (ví dụ nguồn 720p → chỉ tạo `360p` và `720p`, plus fallback tối thiểu nếu nguồn `< 360p` thì giữ 1 mức `<= sourceHeight`).
- **Định dạng đầu ra:** Video H.264 (`libx264`, profile tương thích rộng) + Audio AAC, xuất HLS (`master.m3u8` + `<rendition>/index.m3u8` + segments `.ts` hoặc fMP4 `.m4s`) và 1 ảnh bìa `poster.webp` cắt ở giây đầu hợp lệ.
- **Ổn định & Bền vững:**
  - Worker claim job bằng SQL atomic (`UPDATE media_jobs ... FOR UPDATE SKIP LOCKED`) với heartbeat gia hạn `locked_at`; khi worker restart, các job có `locked_at` quá hạn (vd 15 phút) tự động được thu hồi để chạy lại.
  - Dọn sạch thư mục tạm `/var/lib/zeno-media-tmp/<jobId>` trong `finally` dù thành công hay lỗi.

### 5.5. Hợp đồng URL CDN, Biến đổi Ảnh, Bảo mật & HLS Token
- **Đường dẫn CDN chuẩn (CDN-agnostic, tương thích Cloudflare Free/Pro, CloudFront, BunnyCDN):**
  - Ảnh theo Preset (chỉ dùng cho Bucket Public):
    `GET https://cdn.<domain>/p/<preset>/<rustfsBucketName>/<key>?v=<etag>`
    Preset chuẩn mặc định: `thumb` (`200x200` cover WebP), `sm` (`480w` WebP), `md` (`960w` WebP), `lg` (`1600w` WebP), `orig` (gốc an toàn đã lọc XSS/magic bytes).
  - Ảnh hoặc File tùy biến có chữ ký HMAC (dùng cho mọi bucket, bắt buộc với Bucket Private):
    `GET https://cdn.<domain>/s/<hmacSig>/<exp>/<opsB64>/<rustfsBucketName>/<key>`
    `ops` JSON/kv cho phép: `w`, `h`, `fit` (`cover|contain|inside`), `q` (`1..95`), `f` (`webp|avif|jpeg|png|orig`).
    *Vì định dạng đầu ra (`f=...` hoặc nằm trong Preset) là tường minh trong URL, CDN Edge phân tách cache key chính xác mà không cần header `Vary: Accept`.*
  - Video HLS & Poster:
    - Public bucket: `GET https://cdn.<domain>/v/<assetId>/poster.webp`, `GET https://cdn.<domain>/v/<assetId>/hls/master.m3u8` (và `<rendition>/index.m3u8`, segment).
    - Private bucket: `GET https://cdn.<domain>/vs/<hmacSig>/<exp>/<assetId>/hls/master.m3u8`. Khi phục vụ `.m3u8` private, `services/media` **viết lại các dòng URI con (rendition `.m3u8` và segment)** để gắn sẵn token HMAC hợp lệ cho phạm vi `<assetId>` đó, giúp trình phát (`hls.js` / Safari native `<video>`) phát mượt mà không lộ bucket ra ngoài.
- **Cache Headers & Origin Cache cho chế độ Caddy-only (*Architect call*):**
  - Bucket Public (`is_public_read = true`): `Cache-Control: public, max-age=31536000, immutable` (khuyến khích gắn `?v=<etag>` hoặc key bất biến; hỗ trợ adapter Purge Cache CDN khi ghi đè/xóa nếu cấu hình token Cloudflare/CloudFront).
  - Bucket Private: `Cache-Control: private, no-store` (chặn CDN Edge cache chéo người dùng).
  - **Caddy-only Origin Image Cache:** `media-gateway` hỗ trợ cache đĩa cục bộ có giới hạn dung lượng (LRU eviction, bật qua `MEDIA_CACHE_DIR` & `MEDIA_CACHE_MAX_BYTES`, mặc định ~`1 GiB` cho bản chạy trực tiếp sau Caddy không có CDN Edge) theo key `(bucket, objectKey, sourceEtag, transformOps)` để tránh phải nén lại `WebP`/`AVIF` ở mỗi lượt tải. Khi gắn CDN ngoài (`Cloudflare`/`CloudFront`), có thể giảm hoặc đặt `0` để stateless hoàn toàn.
- **Bảo mật nội dung & Chống quá tải trên `services/media`:**
  - **Magic-byte inspection:** Đọc các byte đầu của file nguồn từ RustFS trước khi phát. Chỉ trả `Content-Disposition: inline` cho ảnh raster an toàn (`jpeg`, `png`, `webp`, `avif`, `gif`) và video/HLS (`mp4`, `webm`, `m3u8`, `ts`, `m4s`). Các loại file chủ động/nguy hiểm (`.html`, `.htm`, `.js`, `.svg`, `.xml`, hoặc MIME lạ) bị chặn khỏi pipeline transform (`415/403`) và nếu tải nguyên bản qua `/p/orig/...` sẽ bị ép `Content-Type: application/octet-stream` + `Content-Disposition: attachment`.
  - **Headers bắt buộc trên mọi response của `cdn.<domain>`:** `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox` (ngăn tuyệt đối script chạy ngay cả khi có lỗ hổng MIME), và tách hẳn domain `cdn.<domain>` khỏi `APP_DOMAIN` (không chia sẻ cookie).
  - **Chống Decompression Bomb & CPU Flood:** Kiểm tra kích thước tối đa trước decode (vd `max_input_bytes`, `max_pixels` như `100 MP`, `max_output_width/height`), giới hạn semaphore số request transform ảnh đồng thời, và tự động strip toàn bộ EXIF/GPS (sau khi đã xoay ảnh theo `Orientation` tag).
  - **CORS per-bucket trên `cdn.<domain>`:** `services/media` trả `Access-Control-Allow-Origin` khớp với `buckets.cdn_cors_origins` (mặc định `*` cho `GET`/`HEAD` nếu là public media, hoặc phản hồi origin khớp trong allowlist + `Vary: Origin`).

---

## 6. Những phần để lại cho Builder quyết định chi tiết (Left to the Builder)

Các chi tiết triển khai dưới đây có thể do kỹ sư xây dựng chọn phương án sạch nhất trong giai đoạn lập plan/code mà không cần hỏi lại người dùng:
- Bộ thư viện Rust cụ thể bên trong `services/media` (ví dụ `axum` + `reqwest` + `aws-sigv4`/`rust-s3` + `fast_image_resize` + `image`/`webp`/`ravif`, hay wrapper `libvips-rs`) miễn đạt chuẩn static/container nhẹ, strip EXIF, kiểm tra header magic bytes trước decode, và pass benchmark tải.
- Tham số nén cụ thể của `ffmpeg` (như `-preset veryfast`, `-crf 23`, segment duration `4s`–`6s`, audio bitrate `128k`) và cấu trúc chính xác của `Dockerfile` cho `services/media` (cài `ffmpeg` bản gọn).
- Cấu trúc schema/ORM chi tiết và tên các endpoint/DTO bổ sung trong `packages/shared` miễn tương thích hoàn toàn với các endpoint MVP hiện hữu.
- Bố cục UI trong `apps/web` (tái sử dụng `M3Dialog`, Side Sheet chi tiết Bucket/Object theo thiết kế Material Design 3 hiện có của Zeno) để hiển thị link CDN, quản lý `media_api_keys`, cấu hình `auto_transcode_video` / `cdn_cors_origins`, và xem trạng thái HLS job.
- Chi tiết adapter cache purge (Cloudflare / CloudFront optional env hooks) và cron GC dọn derived orphans.
