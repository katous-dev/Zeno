# M1 · 00 · Chốt hợp đồng và phạm vi bảo mật

[Mục lục](2026-12-31-go-control-plane-plan-index.md) · [Technical Spec mục 4, mục 12](../specs/2026-12-31-zeno-m1-technical-spec.md) · [SEC01–12](../specs/2026-12-31-zeno-m1-security-spec.md#3-kiểm-soát-và-bằng-chứng)

**Phụ thuộc ban đầu** · ADR-001 và hai đặc tả M1.

**Tham chiếu cho mọi task** · `apps/api/src/modules/`, `packages/shared/src/types/api.ts`, `packages/shared/src/types/media.ts`, `e2e/mvp-acceptance.spec.ts`, `e2e/media-engine.spec.ts`. Dùng đường dẫn từ gốc repo. Giữ bản đối chiếu theo SHA ở 00.01.

Mỗi task cần ghi bằng chứng đã lọc theo mã trong `docs/contracts/m1/security.md`. Lệnh kiểm tra là hướng dẫn khi triển khai. So sánh kết quả với tài liệu bằng tay.

- [x] **00.01 · Đóng băng SHA NestJS, Rust, Web và cấu hình**
  File `docs/contracts/m1/baseline.md`
  Phụ thuộc đầu vào của plan · Kiểm tra `git rev-parse HEAD`
  Đạt khi tra được từng file bằng SHA sau khi gỡ backend.

- [x] **00.02 · Ánh xạ method, path và guard từng controller**
  File `docs/contracts/m1/routes.md`
  Phụ thuộc 00.01 · Kiểm tra `rg -n '@(Controller|Get|Post|Patch|Delete)' apps/api/src`
  Đạt khi đủ các nhóm ở mục 4 kể cả health, internal và admin.

- [x] **00.03 · Chụp DTO, nullability, status và cursor**
  File `docs/contracts/m1/dto.md`
  Phụ thuộc 00.02 · Kiểm tra `pnpm --filter @rustfs-cloud/shared test`
  Đạt khi có mẫu thành công và lỗi đã lọc từng route.

- [x] **00.04 · Ghi cookie, TTL, rate limit và grace**
  File `docs/contracts/m1/auth.md`
  Phụ thuộc 00.03 · Kiểm tra `rg -n 'TTL|GRACE|Cookie' apps/api/src/modules/auth`
  Đạt khi phân biệt grace cũ 5 giây với M1 15 giây.

- [x] **00.05 · Liệt kê principal ký URL và quyền từng key**
  File `docs/contracts/m1/storage.md`
  Phụ thuộc 00.04 · Kiểm tra `rg -n 'getSignedUrl|credentials' apps/api/src/infrastructure/rustfs`
  Đạt khi phân biệt SDK, PUT, GET, part và public.

- [x] **00.06 · Chốt vector chữ ký, callback và webhook**
  File `docs/contracts/m1/media.md`
  Phụ thuộc 00.05 · Kiểm tra `cargo test --manifest-path services/media/Cargo.toml`
  Đạt khi có mẫu byte chính xác dùng secret giả.

- [x] **00.07 · Đối chiếu trường user với workspace mới**
  File `docs/contracts/m1/data.md`
  Phụ thuộc 00.06 · Kiểm tra `rg -n 'user_id|plan_id' services/media/src`
  Đạt khi mọi userId và plan_id đều có nguồn đích rõ ràng.

- [x] **00.08 · Lập ma trận SEC01–12 theo actor, tài sản và lỗi**
  File `docs/contracts/m1/security.md`
  Phụ thuộc 00.07 · Kiểm tra `rg -n 'SEC[0-9]' docs/superpowers/specs`
  Đạt khi có hai workspace mẫu và bằng chứng cần lưu cho từng nhóm.

- [x] **00.09 · Gán route vào plan và ca E2E hoặc integration**
  File `docs/contracts/m1/parity.md`
  Phụ thuộc 00.08 · Kiểm tra `pnpm test:e2e`
  Đạt khi không bỏ sót route chưa có E2E.

- [x] **00.10 · Rà sai khác có chủ đích và ranh giới M2/M3**
  File `docs/contracts/m1/review.md`
  Phụ thuộc 00.09 · Kiểm tra `git diff --check`
  Đạt khi ghi nhận 503 pending, 507, DB mới và giữ web cố định.
