# Lưu trữ trên Mini PC

Cấu hình thử nằm ở infra/docker-compose.m1-prod.yml. Giữ hệ thống NestJS hiện tại đến khi nghiệm thu. Dùng LVM trên SSD 238 GiB, xác nhận dung lượng thực và trừ phân vùng boot cùng metadata trước khi cấp phát.

| Vùng | GiB | Dữ liệu |
|---|---:|---|
| Hệ điều hành | 70 | Docker, PostgreSQL và WAL, Redis |
| /srv/zeno/rustfs | 120 | Gốc và dẫn xuất |
| /srv/zeno/media | 35 | Cache 15, scratch 15, còn 5 dự phòng |
| VG chưa cấp | 13 | Mở rộng khẩn cấp |

Tạo năm thư mục riêng cho POSTGRES_DATA_DIR, REDIS_DATA_DIR, RUSTFS_DATA_DIR, MEDIA_CACHE_HOST_DIR và MEDIA_SCRATCH_HOST_DIR. Mỗi thư mục có một thư mục con rỗng .probe cho API đọc số liệu dung lượng. PG lưu ở db, RustFS ở objects. Kiểm tra UID và quyền ghi của từng container. Đặt RequiresMountsFor cho hai mount dữ liệu trong systemd. Trước khi khởi động, kiểm tra findmnt, mountpoint và df -h cho từng vùng. Dừng nếu nguồn khác UUID đã nghiệm thu hoặc trùng thiết bị với WAL. Không tạo .probe trên mount bị thiếu. Giới hạn cache và scratch bằng project quota.

Chạy thử ghi SDK đến giới hạn trên LV thử riêng. Ghi lại df -h /srv/zeno/rustfs, dung lượng WAL, khả năng commit PG và phục hồi sau dọn file. Chưa đo trên Ubuntu. Ngân sách tenant phải trừ dự phòng vật lý và chi phí RustFS. Admin Pro hiện giữ 100 GiB ngay khi seed. Cần chốt hạn mức admin trước triển khai. E2E dùng pool logic 250 GiB để kiểm tra hai tài khoản Pro.

## Phục hồi

Dùng PostgreSQL client 16 và kết nối bằng PGHOST, PGUSER, PGDATABASE, PGPASSFILE. Trên máy sao lưu đặt AGE_RECIPIENT, BACKUP_REMOTE, BACKUP_STATE là đường dẫn tuyệt đối tới file trạng thái và RPO_SECONDS=21600. Chạy infra/ops/backup.sh mỗi 6 giờ, kiểm tra --check mỗi 15 phút và báo động khi exit khác 0. Không xóa bản tốt cuối. Giữ khóa độc lập ngoài máy và kiểm tra sau mỗi lần đổi.

Trên cluster thử cô lập đặt RESTORE_HOST, AGE_IDENTITY là đường dẫn khóa age, EXPECTED_FINGERPRINT từ hồ sơ khóa đã xác minh và BACKUP_REMOTE. Chạy bash infra/ops/restore.sh với tên bản mã UTC. Chỉ dùng tài khoản có quyền tạo DB ở cluster thử. Kiểm tra phiên bản Goose, áp lại db/roles.sql, kiểm tra quyền từng role, tổng tenant, quota, IAM, bucket và hash mẫu. Ghi giờ snapshot, thời điểm sự cố và thời gian phục hồi metadata so với mục tiêu 30 phút. PG dump không chứa object. Cần snapshot S3 tương ứng và bản sao khóa trước diễn tập rollback.

Nếu rollback, ngừng ghi, giữ snapshot mới, dựng lại bộ NestJS và Rust cũ cùng DB Drizzle, S3, Redis rỗng và secret đúng phiên bản trên mạng riêng. Đối soát thay đổi phát sinh sau snapshot trước khi chuyển Caddy về. Chạy cả hai suite và xác minh quyền S3 trước khi mở ghi. Chưa diễn tập.

## Kiểm tra script trên Docker

Tạo image thử bằng postgres:16-alpine và cài age, zstd, rclone với apk. Đặt tên zeno-m1-recovery:test rồi chạy từ gốc repo trên PowerShell.

```powershell
docker run --rm --network none --user postgres -v "${PWD}/infra/ops:/ops:ro" -v "${PWD}/services/api/db:/db:ro" zeno-m1-recovery:test bash /ops/recovery-test.sh
```

Bài thử dùng SQL nền và một bảng phiên bản Goose mô phỏng, đích rclone cục bộ, không có dữ liệu người dùng. Đã qua restore, kiểm quyền, từ chối sai khóa age và fingerprint, cảnh báo quá hạn. Cần diễn tập với snapshot đủ dữ liệu trước cutover.
