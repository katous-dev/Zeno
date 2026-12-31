# Đặc tả Kiến trúc, Tiêu chuẩn Kỹ thuật & Kế hoạch Triển khai — RustFS Multi-Tenant Cloud Admin

> **Tài liệu chuẩn duy nhất (Single Source of Truth):** Tài liệu này hợp nhất toàn bộ kiến trúc hệ thống, thiết kế cơ sở dữ liệu, quy tắc nghiệp vụ & xử lý biên (edge cases), bảo mật đa lớp, tiêu chuẩn kỹ thuật và lộ trình triển khai MVP cho nền tảng **RustFS Cloud Admin**. Bản xem trước giao diện được giữ riêng tại file `docs/rustfs_cloud_admin_material_design_3_preview.html`.

---

## Mục lục

1. [Tổng quan & Lý do chọn RustFS](#1-tổng-quan--lý-do-chọn-rustfs)
2. [Kiến trúc Tổng thể & Mô hình Cô lập Bucket-per-user](#2-kiến-trúc-tổng-thể--mô-hình-cô-lập-bucket-per-user)
3. [Tech Stack & Cấu trúc Monorepo](#3-tech-stack--cấu-trúc-monorepo)
4. [Thiết kế Cơ sở dữ liệu (PostgreSQL + Drizzle ORM)](#4-thiết-kế-cơ-sở-dữ-liệu-postgresql--drizzle-orm)
5. [Quy tắc Nghiệp vụ & Xử lý Edge Cases Cốt lõi](#5-quy-tắc-nghiệp-vụ--xử-lý-edge-cases-cốt-lõi)
6. [Bảo mật Đa lớp & Xác thực Nâng cao](#6-bảo-mật-đa-lớp--xác-thực-nâng-cao)
7. [Tiêu chuẩn Clean Code & Hợp đồng API](#7-tiêu-chuẩn-clean-code--hợp-đồng-api)
8. [Phạm vi Sản phẩm (MVP Scope) & Chuẩn UI/UX Material Design 3](#8-phạm-vi-sản-phẩm-mvp-scope--chuẩn-uiux-material-design-3)
9. [Tối ưu Tài nguyên, Hạ tầng & Quy trình Vận hành](#9-tối-ưu-tài-nguyên-hạ-tầng--quy-trình-vận-hành)
10. [Lộ trình Triển khai Chi tiết](#10-lộ-trình-triển-khai-chi-tiết)
11. [Bảng Kiểm soát Rủi ro & Checklist Nghiệm thu Production](#11-bảng-kiểm-soát-rủi-ro--checklist-nghiệm-thu-production)

---

## 1. Tổng quan & Lý do chọn RustFS

- **Nền tảng lưu trữ lõi:** [RustFS](https://github.com/rustfs/rustfs) là hệ thống lưu trữ đối tượng phân tán mã nguồn mở viết bằng Rust, tương thích giao thức [Amazon S3](https://docs.rustfs.com/en/administration/protocols/s3) và phát hành theo giấy phép **Apache 2.0** (an toàn cho mục đích thương mại và tự vận hành).
- **Khả năng sẵn có được tận dụng:** Hệ thống [IAM chuẩn AWS](https://docs.rustfs.com/en/security-compliance/iam) (users, groups, JSON policies), [Service Accounts & STS](https://docs.rustfs.com/en/security-compliance/iam/sts) (khóa dẫn xuất kèm ngày hết hạn và inline session policy), [Public Access Block & Bucket Policy](https://docs.rustfs.com/en/administration/data/bucket/policy), và **Hard Bucket Quota** ([RustFS Bucket Quota](https://docs.rustfs.com/zh/administration/data/bucket/quota)).
- **Lý do tự xây dựng Control Plane thay vì dùng Console mặc định:** [RustFS Console](https://github.com/rustfs) (kết hợp [OIDC](https://docs.rustfs.com/en/security-compliance/oidc)) phù hợp cho quản trị nội bộ, nhưng để phục vụ nhiều người dùng độc lập kiểu AWS S3 (đăng ký tự do, xác thực email, phân bổ gói dung lượng, giao diện riêng, nhật ký kiểm toán theo tenant), cần xây dựng lớp Web Admin + Backend Control Plane đứng giữa.

---

## 2. Kiến trúc Tổng thể & Mô hình Cô lập Bucket-per-user

Hệ thống tách bạch rõ **Control Plane** (Web Admin + NestJS API + PostgreSQL + Redis) và **Data Plane** (trình duyệt/SDK truyền dữ liệu trực tiếp tới RustFS qua Presigned URL hoặc S3 API).

### 2.1. Luồng điều phối 5 bước cho mỗi Tenant

1. **Đăng ký, Xác thực Email & Tạo IAM User trễ (Anti-spam):** Khi đăng ký, tài khoản ở trạng thái `pending` và chưa chạm tới RustFS. Chỉ **sau khi user xác thực email thành công** (`pending` → `active`), Backend mới gọi RustFS Admin API (`add-user`) tạo IAM User cố định (ví dụ `u_9f8a2b1c`), gắn IAM policy cô lập và ghi nhận `iam_provisioned_at = now()` để hỗ trợ retry idempotent nếu lỗi mạng ([RustFS IAM](https://docs.rustfs.com/en/security-compliance/iam)).
2. **Gắn IAM Policy cô lập theo prefix cố định 10 ký tự:** Backend sinh JSON policy giới hạn thao tác trong các bucket có prefix `u9f8a2b1c-` (`u<8hex>-`) rồi gắn vào IAM User qua `set-user-or-group-policy` hoặc `idp/builtin/policy/attach` ([RustFS IAM](https://docs.rustfs.com/en/security-compliance/iam)).
3. **Proxy tạo/xóa Bucket qua Backend (kèm Compensating Rollback):** Không cấp quyền `s3:CreateBucket` hay `s3:DeleteBucket` trực tiếp cho user. Khi tạo bucket qua NestJS, hệ thống khóa dòng `users FOR UPDATE`, kiểm tra giới hạn gói, tự chèn prefix `u<8hex>-`, và thiết lập đồng bộ trên RustFS:
   - Bật mặc định **Public Access Block** ([Bucket Policy](https://docs.rustfs.com/en/administration/data/bucket/policy)).
   - Áp **Hard Bucket Quota** theo dung lượng phân bổ ([RustFS Bucket Quota](https://docs.rustfs.com/zh/administration/data/bucket/quota)).
   - Gắn **Lifecycle Rule** tự dọn part rác `AbortIncompleteMultipartUpload` sau **1 ngày** ([RustFS S3](https://docs.rustfs.com/en/administration/protocols/s3)).
   - Áp **Bucket CORS** chuẩn có `ExposeHeaders: ["ETag"]` phục vụ Multipart Upload từ trình duyệt.
   - Nếu bất kỳ bước cấu hình hoặc ghi DB nào thất bại, thực thi **Compensating Rollback** xóa ngay bucket vừa tạo trên RustFS để không sinh bucket mồ côi.
4. **Tự cấp Access Key bằng Service Account:** Khi user cần khóa cho ứng dụng/SDK ngoài, Backend gọi `add-service-account` gắn dưới IAM User cha (`targetUser`), tùy chọn đặt ngày hết hạn (`expires_at`) và inline session policy giới hạn vào 1 bucket hoặc chỉ đọc/chỉ ghi ([Service Accounts and STS](https://docs.rustfs.com/en/security-compliance/iam/sts)).
5. **Upload/Download trực tiếp trên Web:** Backend xác thực quyền sở hữu kép rồi sinh **Presigned GET/PUT URL** (bật `forcePathStyle: true`, hỗ trợ **Multipart Upload** cho file lớn) để trình duyệt trao đổi dữ liệu trực tiếp với RustFS ([RustFS S3](https://docs.rustfs.com/en/administration/protocols/s3)).

### 2.2. Mẫu IAM Policy JSON chuẩn cho từng User

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:ListBucket",
        "s3:GetBucketLocation"
      ],
      "Resource": [
        "arn:aws:s3:::u9f8a2b1c-*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": [
        "arn:aws:s3:::u9f8a2b1c-*/*"
      ]
    }
  ]
}
```

> **Lưu ý quan trọng:** Tuyệt đối không cấp quyền `s3:ListAllMyBuckets` trong IAM policy để tránh lộ tên bucket của các tenant khác. Giao diện Web đọc danh sách bucket từ PostgreSQL; user dùng SDK bên ngoài chỉ cần trỏ thẳng vào tên bucket được cấp.

---

## 3. Tech Stack & Cấu trúc Monorepo

### 3.1. Bộ công cụ lựa chọn

| Tầng hệ thống | Công cụ | Vai trò chính |
| :--- | :--- | :--- |
| **Frontend** | Next.js (App Router), React, TypeScript, Tailwind CSS, [TanStack Table](https://tanstack.com/table/latest), `@tanstack/react-virtual`, TanStack Query | Giao diện User Portal & Super Admin theo [Material Design 3](https://m3.material.io/), bảng file ảo hóa 60fps. |
| **Backend** | NestJS (chạy trên **Fastify adapter** `@nestjs/platform-fastify`), Drizzle ORM | Control Plane quản lý Auth, Quota, Buckets, Access Keys, Audit Logs, hiệu năng cao và ít tốn RAM. |
| **S3 & Admin SDK** | [`@aws-sdk/client-s3`](https://www.npmjs.com/package/@aws-sdk/client-s3), `@aws-sdk/s3-request-presigner`, [`aws4fetch`](https://github.com/mhart/aws4fetch) | `@aws-sdk/client-s3` (`forcePathStyle: true`) xử lý S3 & Presigned/Multipart; `aws4fetch` ký AWS SigV4 cho RustFS Admin API (`/rustfs/admin/v3`). |
| **Database & Cache** | PostgreSQL 16+ & Redis | PostgreSQL lưu bền vững toàn bộ dữ liệu & phiên đăng nhập; Redis thuần cache (`--save ""`) cho thống kê dung lượng, rate-limit, JWT blacklist và khóa chống bấm đúp. |
| **Mail Service** | Mailpit (Local Dev) / Resend hoặc Amazon SES (Production) | Gửi email xác thực tài khoản và đặt lại mật khẩu qua interface `MailProvider`. |
| **Hạ tầng** | `pnpm` workspaces, Turborepo, Docker Compose, Caddy | Local chạy `web` + `api` trực tiếp qua lệnh; Production đóng gói Docker kèm giới hạn RAM/CPU. |

### 3.2. Cấu trúc thư mục Monorepo

```text
rustfs-cloud/
├── apps/
│   ├── web/                             # Next.js (App Router) Frontend
│   │   ├── Dockerfile                   # Multi-stage (Next.js output: 'standalone')
│   │   └── src/
│   │       ├── app/
│   │       │   ├── (auth)/              # login, register, verify-email, forgot-password
│   │       │   ├── (portal)/            # overview, buckets/[bucketName], access-keys
│   │       │   └── (admin)/             # system, tenants, audit-logs
│   │       ├── features/                # buckets/, objects/, access-keys/, admin/
│   │       ├── components/              # M3 surfaces, dialogs, navigation rail, top bar, side sheet
│   │       └── lib/                     # api-client.ts (navigator.locks refresh), formatters.ts
│   └── api/                             # NestJS (Fastify) Backend
│       ├── Dockerfile                   # Multi-stage (turbo prune + node:22-alpine)
│       └── src/
│           ├── common/                  # guards/, decorators/, filters/, interceptors/
│           ├── config/                  # env validation (Zod)
│           ├── infrastructure/
│           │   ├── database/            # Drizzle client (pg.Pool max: 15), schema/, migrations/, seed.ts
│           │   ├── redis/               # Cache usage stats, rate limit, JWT blacklist, MPU state
│           │   ├── mail/                # MailProvider interface (Mailpit SMTP / Resend / SES)
│           │   └── rustfs/
│           │       ├── rustfs-s3.client.ts     # 2 Singleton S3Client (internal + public, forcePathStyle: true)
│           │       ├── rustfs-admin.client.ts  # aws4fetch SigV4 (IAM, Policy, Service Account, Quota)
│           │       ├── policy-builder.ts       # Pure functions sinh JSON IAM / Bucket Policy / Lifecycle / CORS
│           │       └── storage.errors.ts       # Chuẩn hóa StorageDomainError
│           └── modules/                 # auth/, users/, buckets/, objects/, access-keys/, audit-logs/, admin/
├── packages/
│   └── shared/                          # Zod schemas (bucket DNS regex), TS types (PaginatedResponse, ApiErrorResponse)
├── infra/
│   ├── docker-compose.dev.yml           # Local: postgres:16, redis, rustfs:1.0.4, mailpit
│   ├── docker-compose.prod.yml          # Deploy: full stack + mem_limit/cpus + internal network
│   └── caddy/Caddyfile                  # Reverse proxy tách 3 domain: app., api., s3. (streaming không buffer)
├── docs/
│   ├── rustfs_cloud_admin_master_spec.md                   # Tài liệu đặc tả hợp nhất này
│   └── rustfs_cloud_admin_material_design_3_preview.html   # Bản mẫu giao diện tương tác M3
├── package.json
├── pnpm-workspace.yaml
└── turbo.json
```

---

## 4. Thiết kế Cơ sở dữ liệu (PostgreSQL + Drizzle ORM)

Toàn bộ schema nằm trong `apps/api/src/infrastructure/database/schema/`, chia nhỏ theo từng file đơn trách nhiệm:
- Các cột dung lượng byte dùng `bigint(..., { mode: 'number' })` (an toàn tới ~8 PB và serialize thẳng ra JSON).
- Bảng `audit_logs` dùng `bigint(..., { mode: 'bigint' }).generatedAlwaysAsIdentity()` kết hợp **BRIN index** cho tốc độ ghi cao.
- Vì Redis chạy chế độ thuần cache (`--save ""`), toàn bộ phiên Refresh Token và token xác thực email/mật khẩu được lưu bền vững dạng hash SHA-256 trên PostgreSQL (`schema/auth.ts`).

### 4.1. `schema/enums.ts`

```ts
import { pgEnum } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['user', 'super_admin']);
export const userStatusEnum = pgEnum('user_status', ['pending', 'active', 'suspended']);
export const accessKeyScopeEnum = pgEnum('access_key_scope', [
  'read_only',
  'write_only',
  'read_write',
]);
export const accessKeyStatusEnum = pgEnum('access_key_status', [
  'active',
  'revoked',
  'expired',
]);
export const authTokenTypeEnum = pgEnum('auth_token_type', [
  'verify_email',
  'reset_password',
]);
```

### 4.2. `schema/plans.ts`

```ts
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  pgTable,
  smallint,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const plans = pgTable(
  'plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: varchar('code', { length: 32 }).notNull().unique(),
    name: varchar('name', { length: 64 }).notNull(),
    maxStorageBytes: bigint('max_storage_bytes', { mode: 'number' }).notNull(),
    maxBuckets: smallint('max_buckets').notNull(),
    maxAccessKeys: smallint('max_access_keys').notNull(),
    maxFileSizeBytes: bigint('max_file_size_bytes', { mode: 'number' }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('chk_plans_max_storage_pos', sql`${t.maxStorageBytes} > 0`),
    check('chk_plans_max_buckets_pos', sql`${t.maxBuckets} > 0`),
    check('chk_plans_max_keys_pos', sql`${t.maxAccessKeys} > 0`),
    check('chk_plans_max_file_pos', sql`${t.maxFileSizeBytes} > 0`),
  ],
);
```

### 4.3. `schema/users.ts`

```ts
import { desc, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { userRoleEnum, userStatusEnum } from './enums';
import { plans } from './plans';

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    fullName: varchar('full_name', { length: 120 }).notNull(),
    role: userRoleEnum('role').notNull().default('user'),
    status: userStatusEnum('status').notNull().default('pending'),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    customStorageBytes: bigint('custom_storage_bytes', { mode: 'number' }),
    isOverQuota: boolean('is_over_quota').notNull().default(false),
    rustfsIamUser: varchar('rustfs_iam_user', { length: 64 }).notNull().unique(),
    bucketPrefix: varchar('bucket_prefix', { length: 10 }).notNull().unique(), // Cố định u<8hex>- (10 ký tự)
    iamProvisionedAt: timestamp('iam_provisioned_at', { withTimezone: true }), // NULL khi chưa tạo xong IAM trên RustFS
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('chk_users_email_lower', sql`${t.email} = lower(${t.email})`),
    check(
      'chk_users_custom_storage_pos',
      sql`${t.customStorageBytes} IS NULL OR ${t.customStorageBytes} > 0`,
    ),
    index('idx_users_status_created').on(t.status, desc(t.createdAt)),
    index('idx_users_plan_id').on(t.planId),
  ],
);
```

### 4.4. `schema/auth.ts`

```ts
import { desc, isNull } from 'drizzle-orm';
import { index, inet, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { authTokenTypeEnum } from './enums';
import { users } from './users';

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    refreshTokenHash: varchar('refresh_token_hash', { length: 64 }).notNull().unique(),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_auth_sessions_user_active')
      .on(t.userId, desc(t.createdAt))
      .where(isNull(t.revokedAt)),
  ],
);

export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: authTokenTypeEnum('type').notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_auth_tokens_user_type')
      .on(t.userId, t.type)
      .where(isNull(t.usedAt)),
  ],
);
```

### 4.5. `schema/buckets.ts`

```ts
import { desc, isNull, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './users';

export const buckets = pgTable(
  'buckets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    displayName: varchar('display_name', { length: 40 }).notNull(),
    rustfsBucketName: varchar('rustfs_bucket_name', { length: 63 }).notNull(),
    quotaBytes: bigint('quota_bytes', { mode: 'number' }).notNull(),
    usedBytesCached: bigint('used_bytes_cached', { mode: 'number' }).notNull().default(0),
    objectCountCached: bigint('object_count_cached', { mode: 'number' }).notNull().default(0),
    usageSyncedAt: timestamp('usage_synced_at', { withTimezone: true }),
    isPublicRead: boolean('is_public_read').notNull().default(false),
    publicAccessBlock: boolean('public_access_block').notNull().default(true),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('chk_buckets_quota_pos', sql`${t.quotaBytes} > 0`),
    check('chk_buckets_used_non_neg', sql`${t.usedBytesCached} >= 0`),
    check('chk_buckets_count_non_neg', sql`${t.objectCountCached} >= 0`),
    uniqueIndex('uq_buckets_user_display_active')
      .on(t.userId, t.displayName)
      .where(isNull(t.deletedAt)),
    uniqueIndex('uq_buckets_rustfs_name_active')
      .on(t.rustfsBucketName)
      .where(isNull(t.deletedAt)),
    // Bổ sung INCLUDE (quota_bytes, used_bytes_cached) trong SQL migration để đạt Index-Only Scan
    index('idx_buckets_user_active')
      .on(t.userId, desc(t.createdAt))
      .where(isNull(t.deletedAt)),
  ],
);
```

### 4.6. `schema/access-keys.ts`

```ts
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { index, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { buckets } from './buckets';
import { accessKeyScopeEnum, accessKeyStatusEnum } from './enums';
import { users } from './users';

export const accessKeys = pgTable(
  'access_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Lưu ý: buckets dùng xóa mềm (deleted_at), nên khi xóa bucket phải chủ động revoke các khóa thuộc bucketId này
    bucketId: uuid('bucket_id').references(() => buckets.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 100 }).notNull(),
    accessKeyId: varchar('access_key_id', { length: 64 }).notNull().unique(),
    scope: accessKeyScopeEnum('scope').notNull().default('read_write'),
    status: accessKeyStatusEnum('status').notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_access_keys_user_created').on(t.userId, desc(t.createdAt)),
    index('idx_access_keys_expiring')
      .on(t.expiresAt)
      .where(and(eq(t.status, 'active'), isNotNull(t.expiresAt))),
  ],
);
```

### 4.7. `schema/audit-logs.ts`

```ts
import { desc } from 'drizzle-orm';
import {
  bigint,
  index,
  inet,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './users';

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    targetUserId: uuid('target_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 64 }).notNull(),
    resourceType: varchar('resource_type', { length: 32 }).notNull(),
    resourceId: varchar('resource_id', { length: 64 }),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_audit_logs_target_cursor').on(t.targetUserId, desc(t.id)),
    index('idx_audit_logs_actor_cursor').on(t.actorUserId, desc(t.id)),
    index('idx_audit_logs_action_time').on(t.action, desc(t.createdAt)),
    index('idx_audit_logs_created_brin').using('brin', t.createdAt),
  ],
);
```

---

## 5. Quy tắc Nghiệp vụ & Xử lý Edge Cases Cốt lõi

### 5.1. Chuẩn hóa tên Bucket theo DNS S3
- Validate chặt `display_name` trong `packages/shared` (dùng chung cho Next.js Form và NestJS DTO) bằng regex 3–40 ký tự:
  `^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$` kèm `.refine((v) => !v.includes('--'))` và chặn định dạng địa chỉ IP.
- Kết hợp với `bucket_prefix` cố định 10 ký tự (`u<8hex>-`), tên thật `rustfs_bucket_name` luôn nằm trong khoảng **13–50 ký tự** (thỏa chuẩn S3 từ 3–63 ký tự).

### 5.2. Xóa mềm Bucket, Empty Bucket & Thu hồi Khóa con cũ
- **Chặn xóa bucket còn dữ liệu (chuẩn AWS S3):** Nếu bucket còn object hoặc còn multipart upload dở dang, Backend trả `409 Conflict` (`BUCKET_NOT_EMPTY`).
- **Tách riêng thao tác "Làm rỗng bucket" (Empty Bucket):** Yêu cầu user gõ lại tên bucket xác nhận, sau đó thực hiện đủ 2 bước:
  1. Lặp `ListObjectsV2` và xóa theo lô `DeleteObjects` (tối đa 1.000 key/lần).
  2. Lặp `ListMultipartUploads` và gọi `AbortMultipartUpload` cho toàn bộ các phiên upload đang treo.
- **Thu hồi Service Account gắn với bucket bị xóa:** Vì `buckets` dùng xóa mềm (`deleted_at`), `ON DELETE SET NULL` trên `access_keys.bucket_id` không kích hoạt. Trước khi chốt xóa bucket, bắt buộc truy vấn mọi `access_keys` có `bucket_id = targetBucket.id AND status = 'active'`, gọi `delete-service-account` trên RustFS và cập nhật `status = 'revoked', revoked_at = now()` để tránh khóa cũ tự động truy cập được bucket mới khi user tạo lại bucket trùng tên.
- **Thứ tự xóa an toàn:** Chỉ cập nhật `deleted_at = now()` trong PostgreSQL **sau khi** lệnh `DeleteBucket` trên RustFS thành công.

### 5.3. Hạ hạn mức dung lượng, Đồng bộ Usage & Tự động gỡ cờ `is_over_quota`

| Kịch bản khi Super Admin hạ gói / giảm `custom_storage_bytes` | Hành vi của Hệ thống | Đồng bộ sang RustFS |
| :--- | :--- | :--- |
| **1. Hạn mức mới < Tổng `used_bytes` thực tế** | Không xóa file của user. Lưu hạn mức mới, đặt `users.is_over_quota = true`, khóa tạo bucket và upload mới, vẫn cho `GetObject` và `DeleteObject` kèm banner cảnh báo. | Hạ **Hard Bucket Quota** của các bucket đang dùng về sát mức `used_bytes` hiện tại để RustFS tự chặn `PutObject` mới ([RustFS Bucket Quota](https://docs.rustfs.com/zh/administration/data/bucket/quota)). |
| **2. Tổng `used_bytes` <= Hạn mức mới < Tổng `quota_bytes` đã cấp** | Mặc định **Soft Downgrade**: đặt `is_over_quota = false`, khóa tạo bucket mới và chặn nâng quota cho tới khi user tự giảm tổng `quota_bytes` về trong hạn mức mới. | Tùy chọn **Auto-rebalance** cho Super Admin: tự động thu hẹp phần dung lượng dư (`max(used_bytes * 1.05, 1 GB)`) rồi đồng bộ lại Hard Quota sang RustFS. |

- **Tự động đồng bộ & gỡ cờ `is_over_quota` an toàn:**
  - Chạy **Usage Sync Job** định kỳ (5–10 phút/lần) và cung cấp nút **"Đồng bộ dung lượng"** (rate-limit 1 lần/phút/user trên Redis) để cập nhật `used_bytes_cached`, `object_count_cached`, `usage_synced_at`.
  - Khi user xóa bớt file sao cho `SUM(used_bytes_cached) <= effective_plan_limit`: cập nhật `users.is_over_quota = false`.
  - **Chống hở lại trần gói cũ:** Nếu `SUM(buckets.quota_bytes) > effective_plan_limit` (ví dụ các bucket vẫn giữ tổng quota 100 GB của gói cũ khi gói mới chỉ còn 50 GB), **tuyệt đối không khôi phục thẳng `buckets.quota_bytes` cũ sang RustFS**. Phải co `buckets.quota_bytes` về sao cho `SUM(buckets.quota_bytes) <= effective_plan_limit` rồi mới đồng bộ Hard Bucket Quota sang RustFS.

### 5.4. Chặn lách `max_file_size_bytes`, Tính `Content-Length` Part cuối, CORS & Lifecycle
- **Khởi tạo Multipart (`POST /objects/multipart/init`):** Kiểm tra `declaredSize > 0` và `declaredSize <= plan.maxFileSizeBytes`, tính `partSize` (tối thiểu 5 MiB theo chuẩn S3, mặc định 8–16 MiB) và `maxParts = Math.ceil(declaredSize / partSize)`, lưu trạng thái tạm lên Redis (`mpu:<uploadId>`, TTL 24 giờ).
- **Ký từng Part (`POST /objects/multipart/sign-part`):** Kiểm tra `uploadId` thuộc đúng `userId` & `bucketId`, xác minh `1 <= partNumber <= maxParts`, và tính riêng `Content-Length` cho part cuối trước khi ký Presigned Part URL:
  ```ts
  const expectedContentLength =
    partNumber === maxParts ? declaredSize - partSize * (maxParts - 1) : partSize;
  ```
- **CORS bắt buộc khi tạo bucket:** Áp cấu hình `AllowedOrigins: [APP_URL]`, `AllowedMethods: ["GET", "PUT", "HEAD"]`, `AllowedHeaders: ["*"]`, và bắt buộc có `ExposeHeaders: ["ETag"]` để trình duyệt đọc được `ETag` hoàn tất `CompleteMultipartUpload`.
- **Dọn part treo:** Mọi bucket mới đều gắn mặc định Lifecycle Rule `AbortIncompleteMultipartUpload` sau **1 ngày**.

### 5.5. Chuẩn hóa thao tác Thư mục ảo (Virtual Folders) trên S3
- Tạo thư mục ảo `banners/`: ghi một marker object 0-byte có key kết thúc bằng `/` (`banners/`).
- Xóa thư mục ảo: xóa theo lô `DeleteObjects` (tối đa 1.000 key/lần) cho toàn bộ object mang prefix `banners/`.
- Chặn mọi object key bắt đầu bằng `/`, chứa `//`, chứa `../` hoặc ký tự điều khiển.

---

## 6. Bảo mật Đa lớp & Xác thực Nâng cao

### 6.1. Phiên đăng nhập, Chống CSRF khác Subdomain & Reuse Detection đa Tab
- **Token & Cookie:** Access Token JWT sống ngắn hạn (**15 phút**). Refresh Token lưu hash SHA-256 trong `auth_sessions` và gửi qua Cookie `HttpOnly; Secure; SameSite=Lax; Path=/api/auth` (**7–30 ngày**).
- **Chống CSRF giữa `app.` và `api.`:** Bật CORS `credentials: true` khớp chính xác `APP_URL` (cấm dùng `*`), và kiểm tra nghiêm ngặt header `Origin === APP_URL` trên `POST /api/auth/refresh` và `POST /api/auth/logout`.
- **Rate-limit gửi mail:** Dùng khóa Redis `auth:mail_rl:<email>` (TTL 60 giây) để chống spam gửi lại email xác thực hoặc quên mật khẩu.
- **Refresh Token Reuse Detection an toàn khi mở nhiều Tab:**
  - Mỗi lần gọi `POST /api/auth/refresh` hợp lệ, Backend rotate sang Refresh Token mới và đánh dấu `revoked_at = now()` cho bản ghi cũ.
  - **Frontend (`api-client.ts`):** Dùng `navigator.locks.request('auth-refresh', ...)` để đồng bộ giữa các tab trình duyệt, đảm bảo chỉ 1 tab gọi refresh tại một thời điểm.
  - **Backend (`auth.service.ts` — Ân hạn 5 giây):** Nếu một `refresh_token_hash` vừa bị `revoked_at` trong vòng **5 giây** (`revoked_at >= now() - interval '5 seconds'`) được gửi lên từ đúng `ip_address` và `user_agent`, Backend **chỉ trả về Access Token mới** (không rotate tiếp và không gửi `Set-Cookie` lần nữa để tránh ghi đè cookie mới của request đầu).
  - **Kích hoạt bảo vệ khi bị đánh cắp thật:** Nếu token đã `revoked_at` bị dùng lại ngoài khoảng 5 giây hoặc khác IP/User-Agent, lập tức revoke toàn bộ `auth_sessions` của `userId`, đưa `userId` vào Redis JWT blacklist (TTL 15 phút) và ghi `audit_logs` (`auth.token_reuse_detected`).

### 6.2. Khóa tài khoản Tenant (`suspended`) chặn tức thì cả 3 lớp
Khi Super Admin khóa tài khoản vi phạm:
1. **Lớp Web & API:** Revoke toàn bộ `auth_sessions` của user + đưa `userId` vào Redis blacklist (TTL 15 phút) để Auth Guard từ chối ngay lập tức mọi JWT còn hạn.
2. **Lớp S3 Authenticated (IAM & Service Accounts):** Vô hiệu hóa IAM User và gắn policy **Explicit Deny** cho `arn:aws:s3:::u<id>-*` (trong RustFS IAM, Explicit Deny luôn thắng mọi Allow của cả khóa cha lẫn Service Account con ([RustFS IAM](https://docs.rustfs.com/en/security-compliance/iam))).
3. **Lớp S3 Anonymous (Public Read Buckets):** Quét mọi bucket `is_public_read = true` của tenant → gọi `DeleteBucketPolicy`, bật lại `PublicAccessBlock` và cập nhật DB về `Private` để chặn khách ẩn danh tiếp tục tải file vi phạm. Khi mở khóa tài khoản trở lại, **giữ nguyên trạng thái Private** để đảm bảo an toàn.

### 6.3. Cách ly Domain, Chống IDOR, Ràng buộc Tải xuống & Ẩn Log nhạy cảm
- **Tách domain lưu trữ file (chống Stored XSS):** Endpoint S3 công khai chạy trên domain độc lập (`s3.yourdomain-storage.com`), tuyệt đối không dùng chung domain với Web Admin (`app.yourdomain.com`).
- **Kiểm tra sở hữu kép (chống IDOR):** Mọi API thao tác bucket/object phải xác minh đồng thời bản ghi thuộc `userId` hiện tại trong PostgreSQL và tên bucket bắt đầu đúng bằng `users.bucket_prefix`.
- **Ép tải xuống an toàn & Chống Header Injection:** Với Presigned GET URL phục vụ nút **Tải xuống**, luôn gắn `ResponseContentDisposition: attachment; filename="<sanitized>"` (loại bỏ `\r`, `\n`, `"`, `\`).
- **Không lưu Secret Key dạng rõ:** `SecretKey` từ `add-service-account` chỉ trả về trình duyệt đúng 1 lần khi tạo. Backend sử dụng tài khoản quản trị riêng có quyền tối thiểu (`admin:CreateUser`, `admin:CreateServiceAccount`, `admin:ListServiceAccounts`, `admin:SetBucketQuota`, ...) thay vì dùng khóa Root ([Credential Management](https://docs.rustfs.com/en/operations/credentials)).
- **Ẩn dữ liệu nhạy cảm khỏi Logger (Fastify / Pino):**

```ts
// apps/api/src/main.ts
const app = await NestFactory.create<NestFastifyApplication>(
  AppModule,
  new FastifyAdapter({
    logger: {
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        '*.password',
        '*.passwordHash',
        '*.secretKey',
        '*.refreshToken',
      ],
    },
  }),
);
```

---

## 7. Tiêu chuẩn Clean Code & Hợp đồng API

### 7.1. Cô lập lỗi SDK tại `infrastructure/rustfs/`
- Các module nghiệp vụ (`buckets`, `objects`, `access-keys`, `admin`) chỉ giao tiếp qua interface của adapter trong `infrastructure/rustfs/`.
- Mọi lỗi raw từ `@aws-sdk/client-s3` hoặc `aws4fetch` được chuyển đổi thành `StorageDomainError` (`BUCKET_NOT_EMPTY`, `QUOTA_EXCEEDED`, `STORAGE_UNAVAILABLE`, ...) để Global Exception Filter ánh xạ nhất quán sang HTTP `409`, `403`, `502`.

### 7.2. `Idempotency-Key` & Chống bấm đúp (không lộ `secretKey` trên Redis)
- **Với `POST /buckets` (không chứa bí mật):** Hỗ trợ header `Idempotency-Key`, cache response ngắn hạn trên Redis (`idem:bucket:<userId>:<key>`, TTL 5 phút) để retry mạng trả lại đúng bucket vừa tạo.
- **Với `POST /access-keys` (trả về `secretKey` 1 lần):** Tuyệt đối không cache response lên Redis. Dùng khóa chống bấm đúp `SET lock:key:<userId>:<idempotencyKey> processing NX EX 30` khi bắt đầu xử lý (trả `409 Conflict` nếu trùng); khi tạo thành công, đổi giá trị khóa sang `'done'` với TTL 60 giây (`SET lock:key:<userId>:<idempotencyKey> done EX 60`), và chỉ xóa khóa (`DEL`) nếu xảy ra lỗi hệ thống.

### 7.3. Chuẩn hóa Response & Error Contract trong `packages/shared`

```ts
// packages/shared/src/types/api.ts
export interface PaginatedResponse<T> {
  data: T[];
  nextCursor: string | null;
}

export interface ApiErrorResponse {
  error: {
    code: string;        // VD: 'BUCKET_NOT_EMPTY', 'QUOTA_EXCEEDED'
    message: string;     // Thông báo hiển thị cho người dùng
    details?: Record<string, unknown>;
  };
}
```

---

## 8. Phạm vi Sản phẩm (MVP Scope) & Chuẩn UI/UX Material Design 3

> Bản mẫu giao diện tương tác đầy đủ nằm tại `docs/rustfs_cloud_admin_material_design_3_preview.html`.

### 8.1. Khu vực Người dùng (User Portal — 5 màn hình cốt lõi)

| Màn hình | Tính năng MVP | Tích hợp Hệ thống / RustFS |
| :--- | :--- | :--- |
| **Đăng nhập / Đăng ký** | Đăng ký, xác thực email, đăng nhập, đổi/quên mật khẩu. | Tạo IAM User (`add-user`) + gắn policy prefix `u<8hex>-*` ngay sau khi verify email thành công. |
| **Dashboard tổng quan** | Dung lượng thực dùng / hạn mức gói, quota đã phân bổ, số bucket & key hoạt động, S3 Endpoint kèm nút Copy một chạm. | Đọc usage stats (cache Redis 30–60s) kết hợp hạn mức gói trong PostgreSQL, có nút đồng bộ nhanh. |
| **Quản lý Buckets** | Tạo bucket (tự gắn prefix), chỉnh Hard Quota, bật/tắt Public Read, Empty Bucket và xóa bucket rỗng. | Bật mặc định Public Access Block, Lifecycle 1 ngày, CORS `ETag`, áp Hard Bucket Quota và cập nhật Bucket Policy. |
| **Object Browser** | Breadcrumb thư mục ảo, kéo-thả upload kèm Upload Queue, tải xuống an toàn, xóa/xóa hàng loạt, xem trước ảnh/PDF, tạo link chia sẻ tạm. | Sinh Presigned GET/PUT URL (`forcePathStyle: true`) và Multipart Upload song song kiểm soát kích thước từng part. |
| **Access Keys** | Tạo cặp khóa (chỉ hiện Secret Key 1 lần), chọn quyền (`read_only` / `write_only` / `read_write`, toàn bộ hoặc 1 bucket), đặt hạn dùng, thu hồi khóa. | Gọi `add-service-account` dưới IAM User cha kèm session policy và ngày hết hạn. |

### 8.2. Khu vực Quản trị hệ thống (Super Admin — 3 màn hình)

| Màn hình | Tính năng MVP | Tích hợp Hệ thống / RustFS |
| :--- | :--- | :--- |
| **Tổng quan cụm** | Tổng dung lượng cấp phát vs thực dùng, số tenant/bucket hoạt động, trạng thái sức khỏe kết nối RustFS. | Kiểm tra sức khỏe cụm RustFS, tổng hợp số liệu từ PostgreSQL & Redis. |
| **Quản lý Tenants & Gói** | Danh sách user, nâng/hạ gói hoặc ghi đè `custom_storage_bytes` (hỗ trợ Soft Downgrade / Auto-rebalance), khóa/mở tài khoản. | Khóa tức thì cả 3 lớp (JWT blacklist, IAM Explicit Deny, gỡ Public Bucket Policy). |
| **Nhật ký thao tác** | Lọc lịch sử tạo/xóa bucket, đổi Public Access, tạo/thu hồi Access Key, cảnh báo token reuse, admin chỉnh quota (cursor pagination). | Truy vấn bảng `audit_logs` theo cursor index và BRIN index. |

### 8.3. Tính năng để lại Phase 2 (giữ MVP gọn nhẹ)
- **Lifecycle Rules tùy chỉnh & Versioning UI** cho người dùng cuối (ở MVP hệ thống tự gắn rule ngầm dọn part rác 1 ngày).
- **Custom Domain & CDN tự động** cho từng bucket.
- **Team / Organization RBAC** nhiều thành viên chung một workspace (MVP chạy mô hình 1 user = 1 tenant).
- **Tính phí tự động theo băng thông tải ra (Egress billing).**

### 8.4. Quy chuẩn Thiết kế & Trải nghiệm mượt mà (Material Design 3)
- **Hệ màu Tonal & Bề mặt phẳng:** Phân cấp chiều sâu qua `Surface` → `Surface Container Low` → `Surface Container High` (hỗ trợ Light/Dark mode), không đổ bóng nặng. Thanh Quota đổi màu theo ngưỡng: xanh lá (`< 70%`), vàng hổ phách (`70–90%`), đỏ (`>= 90%`).
- **Bố cục 3 vùng:** Navigation Rail cố định bên trái, Top Bar tích hợp thanh tìm kiếm M3, và **Side Sheet trượt bên phải** xem chi tiết/preview file mà không làm mất vị trí cuộn của bảng.
- **Typography:** Dùng font Monospace kèm nút Copy một chạm cho tên bucket, ARN, Object Key, Access Key ID và S3 Endpoint.
- **Upload Queue & Concurrency:** Nổi góc dưới phải kiểu Google Drive; giới hạn tối đa **3–4 part song song/file** và **2 file cùng lúc**; tự động retry 3 lần (exponential backoff) cho từng part lỗi; bấm **Hủy** gọi ngay `AbortMultipartUpload`.
- **Skeleton (`CLS = 0`) & Optimistic UI chọn lọc:** Skeleton khớp chiều cao dòng bảng (48px) và thẻ KPI; chỉ bật Optimistic UI cho thao tác nhẹ (tạo thư mục ảo, xóa object) kèm rollback khi lỗi, không áp dụng cho thao tác tạo bucket/quota.
- **Phím tắt (Keyboard-first):** `Ctrl/Cmd + K` mở tìm kiếm nhanh; `Esc` đóng Side Sheet hoặc Dialog; `Backspace` lùi về thư mục cha trong Object Browser.

---

## 9. Tối ưu Tài nguyên, Hạ tầng & Quy trình Vận hành

### 9.1. Lệnh thao tác chuẩn trong `package.json` gốc

```json
{
  "scripts": {
    "infra:up": "docker compose -f infra/docker-compose.dev.yml up -d",
    "infra:down": "docker compose -f infra/docker-compose.dev.yml down",
    "dev": "turbo run dev",
    "prod:up": "docker compose -f infra/docker-compose.prod.yml --env-file .env.prod up -d --build",
    "prod:down": "docker compose -f infra/docker-compose.prod.yml down"
  }
}
```

- **Local Dev:** Chạy `pnpm infra:up` (khởi chạy PostgreSQL 16, Redis, `rustfs/rustfs:1.0.4` và Mailpit bind vào `127.0.0.1`), sau đó chạy `pnpm dev` để bật Next.js và NestJS có Hot Reload.
- **Production Deploy:** Chạy `pnpm prod:up` để đóng gói trọn bộ `caddy`, `web`, `api`, `rustfs`, `postgres`, `redis` trong mạng Docker nội bộ cô lập, chỉ mở cổng `80/443`.

### 9.2. Tách 2 biến Endpoint cho RustFS (chống lỗi `SignatureDoesNotMatch`)

Cả hai instance `S3Client` đều phải bật `forcePathStyle: true` và HTTP Keep-Alive:

| Biến môi trường | Giá trị Local (`.env`) | Giá trị Production (`.env.prod`) | Mục đích |
| :--- | :--- | :--- | :--- |
| `RUSTFS_INTERNAL_ENDPOINT` | `http://localhost:9000` | `http://rustfs:9000` | Backend gọi Admin API (`/rustfs/admin/v3` ký SigV4) và thao tác S3 nội bộ trong mạng Docker. |
| `RUSTFS_PUBLIC_ENDPOINT` | `http://localhost:9000` | `https://s3.yourdomain-storage.com` | Khởi tạo `S3Client` chuyên sinh **Presigned GET/PUT URL** trả về trình duyệt mà không cần wildcard SSL. |

### 9.3. Quản lý Kết nối Database, Redis, Cron dọn dẹp & Graceful Shutdown
- **Giới hạn Connection Pool (`pg.Pool` + Drizzle):**

```ts
// apps/api/src/infrastructure/database/database.module.ts
const pool = new Pool({
  connectionString: config.DATABASE_URL,
  max: 15, // Giới hạn 10–15 kết nối cho mỗi instance API
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});
```

- **Redis thuần Cache:** Cấu hình `--maxmemory 128mb --maxmemory-policy allkeys-lru --save ""` kết hợp trần `mem_limit` / `cpus` cho toàn bộ container trong `docker-compose.prod.yml`.
- **Housekeeping Cron (03:00 hằng đêm):**
  - Xóa `auth_tokens` đã dùng hoặc hết hạn quá **7 ngày**.
  - Xóa `auth_sessions` đã revoke hoặc hết hạn quá **30 ngày**.
  - Dọn hoặc lưu trữ `audit_logs` cũ hơn **180 ngày** (chuyển sang partitioned table theo tháng nếu vượt 10 triệu dòng).
- **Graceful Shutdown (`SIGTERM`):** Bật `app.enableShutdownHooks()` trong NestJS và đóng sạch `pg.Pool` cùng Redis client trong `onModuleDestroy()` để khi chạy `pnpm prod:up` không làm đứt ngang giao dịch đang xử lý.
- **Quy hoạch ổ đĩa RustFS Production:** Ghim cứng tag image ổn định (ví dụ `rustfs/rustfs:1.0.4`, cấm dùng `:latest`). Không dùng chế độ 1 node – 1 ổ đĩa (SNSD) cho production vì không hỗ trợ mở rộng tại chỗ; khởi tạo ngay từ đầu bằng **multi-drive Pool** (từ 4 ổ đĩa trở lên với Reed-Solomon erasure coding), tắt request buffering trên Caddy cho domain `s3.` để stream file trực tiếp.

---

## 10. Lộ trình Triển khai Chi tiết

> **Chiến lược thực thi khuyến nghị:** Hoàn thành nền móng **Phase 0–1** (bao gồm Smoke Test với RustFS thật), sau đó triển khai theo **lát cắt dọc (Vertical Slices)** từ S1 → S4 để mỗi chặng đều chạy thông suốt từ giao diện Next.js xuống NestJS và RustFS, giúp kiểm chứng sớm Cookie, CORS `ETag` và Multipart Upload ngay trên trình duyệt.

### Phase 0: Khởi tạo Monorepo & Hạ tầng Local (2–3 ngày)
- [ ] Khởi tạo `pnpm` workspaces + Turborepo (`apps/web`, `apps/api`, `packages/shared`, `infra/`).
- [ ] Viết `infra/docker-compose.dev.yml` gồm PostgreSQL 16, Redis, `rustfs/rustfs:1.0.4` và Mailpit (`1025`/`8025`).
- [ ] Cấu hình TypeScript strict, ESLint, Prettier, Zod env validation và hợp đồng `PaginatedResponse` / `ApiErrorResponse` + regex tên bucket trong `packages/shared`.
- **Nghiệm thu:** `pnpm infra:up && pnpm dev` khởi chạy mượt Web + API và kết nối thông suốt tới cả 4 container hạ tầng.

### Phase 1: Database (Drizzle ORM) & Lớp tích hợp RustFS + Smoke Test (3–4 ngày)
- [ ] Tạo đầy đủ schema Drizzle (`enums`, `plans`, `users`, `auth`, `buckets`, `access-keys`, `audit-logs`), sinh migration (bổ sung `INCLUDE (quota_bytes, used_bytes_cached)` cho `idx_buckets_user_active`) và viết `seed.ts` tạo gói `free` / `pro` cùng tài khoản `super_admin` khởi tạo.
- [ ] Xây dựng `rustfs-s3.client.ts` (2 instance `S3Client` với `forcePathStyle: true`), `rustfs-admin.client.ts` (`aws4fetch` SigV4), `policy-builder.ts` và `StorageDomainError`.
- [ ] **Bắt buộc chạy Integration Smoke Test trên `rustfs/rustfs:1.0.4`:** Dùng tài khoản Backend Admin quyền tối thiểu kiểm chứng 100% chuỗi `add-user` → `set-user-or-group-policy` → `CreateBucket` + `PutBucketCors` + `Lifecycle` + `SetBucketQuota` → `add-service-account` (`targetUser` + session policy + `expiration`) → từ chối upload vượt quota → `delete-service-account`.

### Slice 1 (Phase 2A): Xác thực, Mailpit & Khởi tạo IAM User (3–4 ngày)
- [ ] Backend `auth` & `mail` module: Đăng ký (`pending`), gửi mail xác thực qua Mailpit/Resend, kích hoạt tài khoản kèm tạo IAM User idempotent (`iam_provisioned_at`), đăng nhập, quên mật khẩu, rotate Refresh Cookie (`Path=/api/auth`, kiểm tra `Origin`, ân hạn 5s + reuse detection).
- [ ] Frontend `(auth)` + App Shell Material Design 3: Màn hình Login, Register, Verify Email, Forgot Password, Navigation Rail, Top Bar, Light/Dark mode và `api-client.ts` đồng bộ refresh đa tab bằng `navigator.locks`.
- **Nghiệm thu:** Đăng ký trên trình duyệt → nhận mail trên Mailpit → bấm kích hoạt → tự động sinh IAM User trên RustFS → mở nhiều tab refresh không bị văng phiên.

### Slice 2 (Phase 2B): Quản lý Buckets, Phân bổ Quota & Dashboard (3–4 ngày)
- [ ] Backend `buckets` module: Tạo bucket (khóa `users FOR UPDATE`, `Idempotency-Key`, Compensating Rollback, bật Public Access Block + Hard Quota + Lifecycle 1d + CORS `ETag`), bật/tắt Public Read, Empty Bucket (xóa lô 1.000 key + abort multipart), xóa mềm bucket (thu hồi toàn bộ Service Account con trước khi xóa), Usage Sync Job & nút đồng bộ dung lượng.
- [ ] Frontend Dashboard tổng quan & màn hình Quản lý Buckets: Thẻ KPI, thanh Quota đổi màu theo ngưỡng, S3 Endpoint copy 1 chạm, modal tạo bucket xem trước prefix `u<8hex>-`, xác nhận gõ lại tên khi Empty Bucket.
- **Nghiệm thu:** Tạo/xóa rồi tạo lại bucket trùng tên không lỗi DB; Empty Bucket dọn sạch cả part treo; khóa `FOR UPDATE` chặn vượt tổng quota gói khi bắn request song song.

### Slice 3 (Phase 3): Object Browser, Virtual Folders & Multipart Upload (4–5 ngày)
- [ ] Backend `objects` module: `ListObjectsV2` (`ContinuationToken`), tạo/xóa thư mục ảo, Presigned GET (kèm `ResponseContentDisposition: attachment` cho nút tải về) & Presigned PUT, luồng Multipart Upload (`init` lưu Redis `mpu:<uploadId>`, `sign-part` tính chuẩn `Content-Length` part cuối, `complete`, `abort`).
- [ ] Frontend Object Browser: Breadcrumb, bảng ảo hóa `@tanstack/react-virtual`, kéo-thả file, Upload Queue nổi góc dưới phải (3–4 part song song/file, 2 file cùng lúc, retry 3 lần, nút Hủy), Side Sheet xem trước ảnh/PDF và tạo link chia sẻ tạm, phím tắt `Ctrl/Cmd+K`, `Esc`, `Backspace`.
- **Nghiệm thu:** Upload file lẻ dung lượng `> 50 MB` trực tiếp từ trình duyệt lên RustFS thành công (`ETag` đọc tốt qua CORS), duyệt thư mục `> 1.000` file mượt 60fps.

### Slice 4 (Phase 4 & 5): Access Keys, Super Admin Portal & Đóng gói Docker Production (4–5 ngày)
- [ ] Backend & Frontend `access-keys`: Tạo Service Account (khóa chống bấm đúp `'done'` TTL 60s không lưu `secretKey` trên Redis, modal hiển thị Secret Key đúng 1 lần), thu hồi khóa, cron đánh dấu khóa hết hạn.
- [ ] Backend & Frontend Super Admin (`system`, `tenants`, `audit-logs`): Giám sát sức khỏe cụm, nâng/hạ gói & `custom_storage_bytes` (Soft Downgrade / Auto-rebalance / tự gỡ `is_over_quota` không hở trần cũ), khóa tài khoản chặn tức thì cả 3 lớp, tra cứu `audit_logs` phân trang cursor, Housekeeping Cron 03:00.
- [ ] Production Docker & Caddy: Viết `apps/web/Dockerfile`, `apps/api/Dockerfile`, `infra/docker-compose.prod.yml` (`mem_limit`, `cpus`, `healthcheck`, Graceful Shutdown `SIGTERM`) và `infra/caddy/Caddyfile` tách 3 domain (`app.`, `api.`, `s3.`).
- **Nghiệm thu:** Dùng Access Key tạo từ Web chạy được với AWS CLI / S3 SDK; đạt 100% bảng Checklist Nghiệm thu Production dưới đây.

---

## 11. Bảng Kiểm soát Rủi ro & Checklist Nghiệm thu Production

### 11.1. Ma trận Rủi ro Kỹ thuật & Phòng ngừa

| Rủi ro | Nguyên nhân gốc | Biện pháp phòng ngừa đã khóa trong thiết kế |
| :--- | :--- | :--- |
| **`SignatureDoesNotMatch` trên Presigned URL** | Ký bằng hostname nội bộ rồi đổi chuỗi sang domain public, hoặc lệch virtual-hosted style. | Tách 2 biến `RUSTFS_INTERNAL_ENDPOINT` và `RUSTFS_PUBLIC_ENDPOINT` trên 2 `S3Client` riêng, bật `forcePathStyle: true`. |
| **Bị chặn ở bước `CompleteMultipartUpload` hoặc lỗi part cuối** | Thiếu `ExposeHeaders: ["ETag"]` trong CORS hoặc ký cứng `partSize` cho cả part cuối lẻ dung lượng. | Tự áp Bucket CORS có `ExposeHeaders: ["ETag"]` lúc tạo bucket; tính riêng `declaredSize - partSize * (maxParts - 1)` cho part cuối. |
| **Rò rỉ quyền hoặc lỗi DB khi xóa rồi tạo lại bucket cùng tên** | `rustfs_bucket_name` unique toàn bảng hoặc Service Account cũ vẫn còn sống trên RustFS. | Dùng Partial Unique Index `WHERE deleted_at IS NULL` và bắt buộc xóa/revoke mọi Service Account gắn với `bucket_id` trước khi xóa mềm bucket. |
| **Tenant bị khóa vẫn lộ file qua Public Bucket hoặc JWT cũ** | Explicit Deny trên IAM User không chặn khách ẩn danh đọc Bucket Policy `Principal: "*"`. | Khi suspend: blacklist JWT 15 phút trên Redis + Explicit Deny IAM + gỡ sạch Bucket Policy public và bật lại `PublicAccessBlock`. |
| **Lộ `secretKey` trong RAM hoặc log hệ thống** | Cache nhầm response `POST /access-keys` vào Redis hoặc Pino in body/header mặc định. | Chỉ lưu trạng thái `'done'` cho khóa chống bấm đúp của `POST /access-keys` và bật `redact` cho Pino Logger ngay tại `main.ts`. |
| **Không mở rộng được dung lượng cụm về sau** | Khởi tạo RustFS production ở chế độ 1 node – 1 ổ đĩa (SNSD). | Triển khai production bằng **multi-drive Pool** (`>= 4` ổ đĩa) ngay từ đầu. |

### 11.2. Checklist Nghiệm thu trước khi Golive

| Hạng mục kiểm tra | Tiêu chí đạt |
| :--- | :--- |
| **RustFS Smoke Test** | Đạt 100% chuỗi `add-user` → `policy` → `add-service-account` (`targetUser`) → `SetBucketQuota` trên image đã ghim (`rustfs/rustfs:1.0.4`). |
| **Cách ly Tenant & Public Bucket** | Suspend tenant lập tức chặn được cả Web (JWT blacklist), S3 SDK (Explicit Deny) và truy cập ẩn danh (gỡ Public Bucket Policy). |
| **Upload File lẻ dung lượng (> 50 MB)** | Multipart Upload chạy mượt qua `https://s3.yourdomain-storage.com` với `forcePathStyle: true`, CORS `ExposeHeaders: ["ETag"]` và `Content-Length` chính xác ở part cuối. |
| **Hạ gói & Đồng bộ Quota** | Hạ gói không mất file; khi user xóa bớt file dưới hạn mức mới, cờ `is_over_quota` tự gỡ và tổng Hard Quota được co đúng trần gói mới. |
| **Mạng Docker & Bảo mật Secrets** | Cổng PostgreSQL, Redis, RustFS Console (`9001`) đóng kín khỏi internet; không lưu `secretKey` trên Redis/DB; Pino logger không in thông tin nhạy cảm. |
| **Tài nguyên & Phiên ổn định** | Toàn bộ container có `mem_limit`/`cpus`, Redis chạy thuần cache (`--save ""`), mở nhiều tab refresh không khóa nhầm tài khoản, Graceful Shutdown đóng sạch kết nối khi restart. |
