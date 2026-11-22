# Zeno — Nền tảng Lưu trữ Đám mây Đa người dùng (RustFS S3-Compatible)

**Zeno** là nền tảng quản trị và cổng người dùng (Multi-Tenant Cloud Storage Portal & Control Plane) tương thích chuẩn Amazon S3, xây dựng trên nhân lưu trữ hiệu năng cao **[RustFS](https://rustfs.com)** (`rustfs/rustfs:1.0.4`) theo mô hình cô lập **`Bucket-per-user`** (`u<8hex>-<bucket>`).

Hệ thống tách biệt hoàn toàn **Control Plane** (xác thực, phân quyền IAM, cấp phát quota, khoá truy cập, nhật ký kiểm toán) và **Data Plane** (trình duyệt upload/download trực tiếp lên RustFS qua Presigned URL & Multipart Upload không nghẽn băng thông qua API).

---

## Kiến trúc tổng quan

```mermaid
flowchart LR
  Browser["Trình duyệt / AWS CLI / S3 SDK"]
  Caddy["Caddy 2 Reverse Proxy (TLS 80/443)"]
  Web["apps/web (Next.js 15 App Router — M3 UI)"]
  Api["apps/api (NestJS 11 Fastify Control Plane)"]
  PG[("PostgreSQL 16 (Drizzle ORM)")]
  Redis[("Redis 7 (Locks, Cache, JWT Blacklist)")]
  RustFS[("RustFS 1.0.4 (4-Disk Pool S3 Engine)")]

  Browser -->|"app.* (UI)"| Caddy --> Web
  Browser -->|"api.* (REST + Cookie/JWT)"| Caddy --> Api
  Browser -->|"s3.* (Presigned PUT/GET & S3 SDK — unbuffered)"| Caddy --> RustFS
  Api --> PG
  Api --> Redis
  Api -->|"Admin v3 SigV4 & Internal S3"| RustFS
```

### Tính năng nổi bật
- **Cô lập Đa người dùng (`Bucket-per-user`):** Mỗi người dùng có IAM user riêng (`u_<hex>`) và tiền tố bucket riêng (`u<8hex>-`), chặn hoàn toàn `s3:ListAllMyBuckets` toàn cụm và truy cập chéo tenant.
- **Data Plane trực tiếp & Multipart Upload an toàn:** Upload file lớn chia part song song (tối đa 2 file × 4 part, tự động retry 3 lần, tự gọi `AbortMultipartUpload` khi bấm Huỷ), ép chính xác `Content-Length` cho từng part kể cả part cuối lẻ byte.
- **Quản trị Hạn mức (Hard Quota) chống Race Condition:** Khoá dòng `SELECT ... FOR UPDATE` trên PostgreSQL kết hợp Hard Bucket Quota trên RustFS, hỗ trợ hạ gói linh hoạt (Scenario 1 Over-Quota chỉ đọc & Scenario 2 thu hẹp tỷ lệ) và đồng bộ dung lượng định kỳ 5 phút/lần.
- **S3 Access Keys (Service Accounts) hiển thị 1 lần:** Cấp khoá đọc (`read_only`) hoặc đọc/ghi (`read_write`) giới hạn theo từng bucket hoặc toàn bộ prefix của user, kèm hạn sử dụng tự động thu hồi; tuyệt đối không lưu `secretAccessKey` trong DB, Redis hay log.
- **Bảo mật Phiên & Khoá khẩn cấp 3 lớp:** Refresh Token Rotation ở `HttpOnly` cookie kèm `navigator.locks` đa tab + ân hạn 5s chống khoá nhầm + phát hiện đánh cắp token; khi Super Admin bấm **Suspend**, lập tức chặn cả Web API (`jwt:bl:<userId>`), S3 SDK (Explicit Deny) và Public Bucket ẩn danh.
- **Giao diện Material Design 3:** Hỗ trợ Light/Dark mode, bảng Object Browser ảo hoá mượt hàng chục nghìn dòng (`@tanstack/react-virtual`), Side Sheet xem trước ảnh/PDF và phím tắt (`Ctrl/Cmd + K`, `Esc`, `Backspace`).

---

## Công nghệ sử dụng

| Tầng | Công nghệ |
| :--- | :--- |
| **Monorepo** | `pnpm` Workspaces + Turborepo + TypeScript Strict + Biome |
| **Frontend (`apps/web`)** | Next.js 15 (`output: 'standalone'`), React 19, Tailwind CSS, Material Design 3 Tokens, TanStack Query v5, TanStack Table & Virtual |
| **Backend (`apps/api`)** | NestJS 11 (`@nestjs/platform-fastify`), Pino Structured Logger (tự động redact secret), Drizzle ORM, `@node-rs/argon2`, `@aws-sdk/client-s3`, `aws4fetch` |
| **Shared (`packages/shared`)** | Hợp đồng kiểu dữ liệu TypeScript & Zod Validation dùng chung giữa Web và API |
| **Hạ tầng & Kiểm thử** | PostgreSQL 16, Redis 7, `rustfs/rustfs:1.0.4`, Caddy 2, Mailpit (dev) / Resend (prod), Vitest, Playwright Chromium E2E |

---

## Cấu trúc thư mục

```text
Zeno/
├── apps/
│   ├── api/                 # NestJS + Fastify Control Plane API (cổng 4000)
│   └── web/                 # Next.js App Router User Portal & Super Admin UI (cổng 3000)
├── packages/
│   └── shared/              # Shared DTOs, Error Codes & Zod Schemas
├── infra/
│   ├── caddy/Caddyfile      # Reverse proxy tách app., api., s3. (flush_interval -1)
│   ├── docker-compose.dev.yml
│   └── docker-compose.prod.yml
├── e2e/                     # Kiểm thử toàn luồng Playwright Chromium + S3 SDK
├── docs/                    # Đặc tả kỹ thuật Master Spec & bản xem trước giao diện M3
├── .env.example             # Mẫu cấu hình môi trường Local Development
└── .env.prod.example        # Mẫu cấu hình môi trường Production
```

---

## Hướng dẫn chạy Local Development

### 1. Yêu cầu môi trường
- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10` (hoặc bật qua `corepack enable`)
- **Docker Desktop** (hoặc Docker Engine + Docker Compose v2) đang chạy

### 2. Cài đặt thư viện & biến môi trường
```bash
# Cài đặt toàn bộ dependencies trong monorepo
pnpm install

# Tạo file .env cho môi trường local (tuỳ chọn — hệ thống đã có sẵn giá trị mặc định khớp docker-compose.dev.yml)
cp .env.example .env
```
> Trên Windows PowerShell: `Copy-Item .env.example .env`

### 3. Khởi động hạ tầng Docker (PostgreSQL, Redis, RustFS 1.0.4, Mailpit)
```bash
pnpm infra:up
```

### 4. Chạy Migration & khởi tạo dữ liệu mẫu (Plans + Super Admin)
```bash
pnpm db:setup
```

### 5. Chạy ứng dụng (API + Web chạy song song)
```bash
pnpm dev
```

### 6. Các cổng dịch vụ & Tài khoản mặc định ở Local

| Dịch vụ | Địa chỉ | Ghi chú |
| :--- | :--- | :--- |
| **Zeno Web Portal** | http://localhost:3000 | Giao diện người dùng & Super Admin |
| **Zeno Control Plane API** | http://localhost:4000/api/health | REST API Backend |
| **S3 Endpoint (RustFS)** | http://localhost:9000 | Dùng cho Presigned URL, AWS CLI & S3 SDK (`path-style`) |
| **RustFS Console (chỉ mở ở Dev)** | http://localhost:9001 | `rustfsadmin` / `rustfsadmin` |
| **Mailpit Web UI (Hộp thư Dev)** | http://localhost:8025 | Nhận email xác thực đăng ký & đặt lại mật khẩu |

**Tài khoản Super Admin khởi tạo sẵn (`pnpm db:seed`):**
- **Email:** `admin@rustfs.local`
- **Mật khẩu:** `ChangeMe123!`

> **Luồng đăng ký tài khoản người dùng mới ở Local:**
> 1. Truy cập http://localhost:3000/register và đăng ký tài khoản mới.
> 2. Mở hộp thư local tại http://localhost:8025 để bấm link xác thực email (hệ thống tự động khởi tạo IAM user trên RustFS ngay bước này).
> 3. Đăng nhập tại http://localhost:3000/login để tạo Bucket, upload dữ liệu và cấp S3 Access Key.

---

## Kết nối bằng AWS CLI / S3 SDK

Sau khi tạo **Access Key** tại màn hình `Access Keys` trên Zeno Portal, cấu hình AWS CLI với chế độ **Path-Style** (`addressing_style = path`):

```bash
aws configure set aws_access_key_id <ACCESS_KEY_ID> --profile zeno
aws configure set aws_secret_access_key <SECRET_ACCESS_KEY> --profile zeno
aws configure set default.region us-east-1 --profile zeno
aws configure set default.s3.addressing_style path --profile zeno

# Upload & liệt kê file trong bucket được cấp quyền (ví dụ u1a2b3c4-media)
aws --profile zeno --endpoint-url http://localhost:9000 s3 cp ./banner.png s3://u1a2b3c4-media/banner.png
aws --profile zeno --endpoint-url http://localhost:9000 s3 ls s3://u1a2b3c4-media/
```

---

## Các lệnh phát triển & Kiểm thử chất lượng

| Lệnh | Mô tả |
| :--- | :--- |
| `pnpm dev` | Chạy chế độ phát triển nóng cho cả `shared`, `api`, `web` |
| `pnpm build` | Build toàn bộ các gói cho production |
| `pnpm typecheck` | Kiểm tra kiểu TypeScript nghiêm ngặt toàn monorepo |
| `pnpm lint` | Kiểm tra quy chuẩn mã nguồn bằng Biome |
| `pnpm test` | Chạy toàn bộ Unit & Integration test (`shared`, `web`, `api`) |
| `pnpm test:e2e` | Chạy kiểm thử toàn luồng Playwright Chromium + S3 SDK thực tế |
| `pnpm infra:down` | Tắt các container hạ tầng local (giữ nguyên dữ liệu volume) |

---

## Triển khai Production (Docker Compose + Caddy Auto-HTTPS)

1. Trỏ 3 bản ghi DNS `A`/`AAAA` về IP máy chủ cho:
   - `app.<ten-mien>` (Giao diện Web)
   - `api.<ten-mien>` (Control Plane API)
   - `s3.<ten-mien>` (S3 Data Plane Endpoint — Caddy tự động tắt buffer để truyền thẳng luồng Multipart)
2. Tạo file `.env.prod` từ mẫu và thay toàn bộ mật khẩu/khoá bí mật thật (API sẽ từ chối khởi động ở `NODE_ENV=production` nếu còn giữ giá trị mặc định hoặc `replace-with-*`):
   ```bash
   cp .env.prod.example .env.prod
   ```
3. Cấu hình 4 ổ đĩa vật lý độc lập cho RustFS qua `RUSTFS_DISK_1` .. `RUSTFS_DISK_4` trong `.env.prod` (nếu chỉ thử nghiệm trên máy chủ 1 ổ đĩa dùng Docker named volumes, comment `RUSTFS_DISK_1..4` và đặt `RUSTFS_UNSAFE_BYPASS_DISK_CHECK=true`).
4. Khởi chạy toàn bộ cụm Production (chỉ duy nhất Caddy mở cổng `80`/`443` ra ngoài; container `api` tự động chạy `migrate` + `seed` khi khởi động):
   ```bash
   pnpm prod:up
   ```
5. Kiểm tra trạng thái hoặc dừng cụm:
   ```bash
   docker compose -f infra/docker-compose.prod.yml ps
   pnpm prod:down
   ```

---

## Tài liệu tham khảo nội bộ
- Đặc tả kỹ thuật tổng thể: [`docs/rustfs_cloud_admin_master_spec.md`](./docs/rustfs_cloud_admin_master_spec.md)
- Nguyên mẫu giao diện Material Design 3: [`docs/rustfs_cloud_admin_material_design_3_preview.html`](./docs/rustfs_cloud_admin_material_design_3_preview.html)
- Quy tắc kiến trúc & bảo mật cho lập trình viên/agent: [`AGENT.md`](./AGENT.md)
