# Kiểm tra trước phát hành M1

**Hoãn chuyển đổi.** Bảng dẫn tới nhật ký kiểm thử, không thay thế biên bản nghiệm thu. Đọc cùng [ma trận bảo mật](../contracts/m1/security.md).

| Phạm vi | Checkpoint | Bằng chứng |
|---|---|---|
| SEC01 · Khởi động và chuỗi cung ứng | 045a3d8 | [Nhật ký](../../.agent/memory/archive/m1-01.txt) |
| SEC02 · Ranh giới dữ liệu | c1a979a | [Nhật ký](../../.agent/memory/archive/m1-02.txt) |
| SEC03 · HTTP và bí mật | d08d4de | [Nhật ký](../../.agent/memory/archive/m1-03.txt) |
| SEC04 · IAM và URL ký | 134fe14 | [Nhật ký](../../.agent/memory/archive/m1-04.txt) |
| SEC05 · Xác thực và phiên | 94e2889 | [Nhật ký](../../.agent/memory/archive/m1-05.txt) |
| SEC06 · Đối soát quyền | c276137 | [Nhật ký](../../.agent/memory/archive/m1-06.txt) |
| SEC07 · Bucket và giới hạn vật lý | eb7dcdb | [Nhật ký](../../.agent/memory/archive/m1-07.txt) |
| SEC08 · Object, quota và nội dung không tin cậy | d8d88be | [Nhật ký](../../.agent/memory/archive/m1-08.txt) |
| SEC09 · Vòng đời key | 58d41b9 | [Nhật ký](../../.agent/memory/archive/m1-09.txt) |
| SEC10 · Media và outbound | 22e6ece | [Nhật ký](../../.agent/memory/archive/m1-10.txt) |
| SEC11 · Suspend và audit | 9340c22 | [Nhật ký](../../.agent/memory/archive/m1-11.txt) |
| SEC12 · Điều kiện phát hành | Plan 12 | [Nhật ký](../../.agent/memory/archive/m1-12.txt) |

Danh sách [module Go](go-modules.txt) được tạo bằng go -C services/api list -m all. Đây là kiểm kê module, BuildKit đã tạo SBOM Syft cho image linux/amd64 zeno-core:m1, manifest list sha256:e206e2f14b6e766be07dbb2e9e3bbeff46d491d5e029da125dd90b7c7b8371b2. Chưa rà soát đầy đủ CVE và chữ ký bản phát hành.

## Điều kiện còn mở

- Checkpoint f7e1692 đã kiểm tra IAM, policy, service account và quota trên RustFS riêng. Chạy lại ops reconcile trên bản phục hồi. Không tự sửa sai khác chưa được duyệt.
- Vận hành cần thử restore đúng và sai khóa trên cluster cách ly, kiểm quyền sau khôi phục, đối chiếu S3 và diễn tập rollback theo [hướng dẫn lưu trữ](storage.md).
- Cần xác nhận TLS và từ chối callback, console, RustFS Admin từ Internet ở cả bốn tên miền. Kiểm tra cả URL mã hóa và URL ký. Validate cấu hình chưa chứng minh hành vi proxy thực tế.
- Chạy đủ chín phép đo trên Mini PC cùng dataset, gồm CPU và GPU. Dừng nếu còn thiếu bằng chứng hoặc lỗi chặn trong đặc tả bảo mật.
- Chỉ thay Caddy và Compose sau nghiệm thu. Giữ NestJS cùng snapshot cũ trong thời gian theo dõi.
