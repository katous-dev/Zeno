# M1 · 09 · S3 Access Keys

[Mục lục](2026-12-31-go-control-plane-plan-index.md) · [Technical Spec mục 6, mục 8](../specs/2026-12-31-zeno-m1-technical-spec.md) · [SEC09](../specs/2026-12-31-zeno-m1-security-spec.md#sec09--vòng-đời-key)

**Phụ thuộc ban đầu** · [04](2026-12-31-go-m1-04-rustfs.md), [05](2026-12-31-go-m1-05-auth.md), [06](2026-12-31-go-m1-06-outbox.md), [07](2026-12-31-go-m1-07-buckets.md).

**Tham chiếu cho mọi task** · `apps/api/src/modules/access-keys/access-keys.service.ts`, `apps/api/src/modules/access-keys/__tests__/access-keys.service.spec.ts`, `apps/api/src/infrastructure/rustfs/policy-builder.ts`. Dùng đường dẫn từ gốc repo. Giữ bản đối chiếu theo SHA ở 00.01.

Mỗi task cần ghi bằng chứng đã lọc theo mã trong `docs/contracts/m1/security.md`. Lệnh kiểm tra là hướng dẫn khi triển khai. Bổ sung ca kiểm tra hành vi và ca từ chối trong file test cùng package trước khi đánh dấu xong. Chạy với dependency thử nghiệm nếu cần. Kết quả không có ca kiểm tra không được tính là đạt.

- [x] **09.01 · Xác minh scope và bucket thuộc workspace**
  File `services/api/internal/modules/accesskeys/scope.go`
  Phụ thuộc đầu vào của plan · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không tạo key cho tenant khác.

- [x] **09.02 · Khóa khi kiểm tra số key theo gói**
  File `services/api/internal/modules/accesskeys/limits.go`
  Phụ thuộc 09.01 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không vượt trần khi tạo đồng thời.

- [x] **09.03 · Tạo service account đúng targetUser**
  File `services/api/internal/modules/accesskeys/create.go`
  Phụ thuộc 09.02 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi hiển thị secret một lần, không lưu plaintext.

- [x] **09.04 · Xử lý retry cấp key**
  File `services/api/internal/modules/accesskeys/idempotency.go`
  Phụ thuộc 09.03 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không tạo hai key hoặc replay secret.

- [x] **09.05 · Trả danh sách và trạng thái**
  File `services/api/internal/modules/accesskeys/list.go`
  Phụ thuộc 09.04 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không rò key khác hay thông tin bí mật.

- [x] **09.06 · Thu hồi trực tiếp và đối soát khi lỗi**
  File `services/api/internal/modules/accesskeys/revoke.go`
  Phụ thuộc 09.05 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không báo thành công nếu SDK còn truy cập được.

- [x] **09.07 · Thu hồi key hết hạn và key scoped khi xóa bucket**
  File `services/api/internal/modules/accesskeys/expire.go`
  Phụ thuộc 09.06 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi không ảnh hưởng key hợp lệ ngoài scope.

- [x] **09.08 · Phát hiện tạo từ xa thành công nhưng DB lỗi**
  File `services/api/internal/modules/accesskeys/orphan.go`
  Phụ thuộc 09.07 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi thu hồi orphan đúng định danh, lưu audit.

- [x] **09.09 · Ghép route và kiểm quyền SDK**
  File `services/api/internal/modules/accesskeys/routes.go`
  Phụ thuộc 09.08 · Kiểm tra `go -C services/api test -race -count=1 ./...`
  Đạt khi cả ba scope đúng với GET, PUT, DELETE và multipart.
