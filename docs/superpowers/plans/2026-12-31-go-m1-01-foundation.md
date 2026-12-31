# M1 · 01 · Nền Go và Open-Core

[Mục lục](2026-12-31-go-control-plane-plan-index.md) · [Technical Spec mục 1–2](../specs/2026-12-31-zeno-m1-technical-spec.md) · [SEC01](../specs/2026-12-31-zeno-m1-security-spec.md#sec01--khởi-động-và-chuỗi-cung-ứng)

**Phụ thuộc ban đầu** · [00](2026-12-31-go-m1-00-contracts.md).

**Tham chiếu cho mọi task** · `apps/api/src/main.ts`, `apps/api/src/config/env.ts`, `apps/api/src/common/filters/global-exception.filter.ts`. Dùng đường dẫn từ gốc repo. Giữ bản đối chiếu theo SHA ở 00.01.

Mỗi task cần ghi bằng chứng đã lọc theo mã trong `docs/contracts/m1/security.md`. Lệnh kiểm tra là hướng dẫn khi triển khai. Bổ sung ca kiểm tra hành vi và ca từ chối trong file test cùng package trước khi đánh dấu xong. Chạy với dependency thử nghiệm nếu cần. Kết quả không có ca kiểm tra không được tính là đạt.

- [x] **01.01 · Khởi tạo module và khóa phiên bản Gin, pgx, sqlc, Goose**
  File `services/api/go.mod`
  Phụ thuộc đầu vào của plan · Kiểm tra `go -C services/api mod verify`
  Đạt khi build sạch từ go.mod và go.sum.

- [x] **01.02 · Đọc biến môi trường và kiểm tra secret**
  File `services/api/internal/config/env.go`
  Phụ thuộc 01.01 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi production từ chối placeholder và mount sai.

- [x] **01.03 · Lọc log, lỗi và trace**
  File `services/api/internal/platform/log.go`
  Phụ thuộc 01.02 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không tìm thấy canary bí mật trong output.

- [x] **01.04 · Ánh xạ lỗi theo DTO chung**
  File `services/api/internal/http/errors.go`
  Phụ thuộc 01.03 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi giữ code, status, details và che stack.

- [x] **01.05 · Áp deadline, giới hạn body và trusted proxy**
  File `services/api/internal/http/server.go`
  Phụ thuộc 01.04 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi request quá cỡ bị chặn và IP giả không được tin.

- [x] **01.06 · Khai báo Hooks tối thiểu**
  File `services/api/pkg/edition/hooks.go`
  Phụ thuộc 01.05 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không cho hook bỏ qua auth và quota.

- [x] **01.07 · Cài CommunityHooks với build tag !ee**
  File `services/api/pkg/edition/community.go`
  Phụ thuộc 01.06 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi core biên dịch độc lập không cần EE.

- [x] **01.08 · Ghép dependency và quản lý shutdown**
  File `services/api/pkg/bootstrap/bootstrap.go`
  Phụ thuộc 01.07 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi ngừng nhận request trước khi đóng pool.

- [x] **01.09 · Cài health và readiness riêng**
  File `services/api/cmd/api/main.go`
  Phụ thuộc 01.08 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi giữ health cũ, readiness phản ánh dependency.

- [x] **01.10 · Đóng gói Apache-2.0 và kiểm kê thành phần**
  File `LICENSE` · `../../NOTICE`
  Phụ thuộc 01.09 · Kiểm tra `git diff --check`
  Đạt khi bản Core có notice và không chứa nguồn đóng.
