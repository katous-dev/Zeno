# E2E Go trên Windows

Từ gốc repo, chạy `pwsh -NoProfile -File infra/ops/e2e.ps1`. Cần Docker Desktop, Go, Cargo, pnpm, Playwright Chromium, FFmpeg và FFprobe. Để trống cổng 3000, 4000, 18080, 15432, 16379, 19000, 11025 và 18025.

Script tạo Compose project riêng, migrate và seed zeno_go mới, chạy Go, gateway, worker CPU và Web cũ. Dữ liệu thử và credential thay mới mỗi lần chạy. Tài khoản DB thử gộp ba role runtime. Cần kiểm tra từng login riêng trước production. Playwright tắt trace và screenshot ở chế độ Go. Không chia sẻ log thô, test-results hoặc file môi trường.

| Suite Chromium | Kết quả |
|---|---|
| media-engine.spec.ts | Đạt, WebP, SVG, HMAC, video công khai và riêng tư, FFmpeg HLS, quota và xóa dẫn xuất |
| mvp-acceptance.spec.ts | Đạt, đăng ký, upload multipart, key S3 và khóa ba lớp |

Hai bài đạt trong 52 giây, một worker, không skip. So với lần đầu, Go từ chối token bị thu hồi bằng 401, bật CDN mặc định như Drizzle, cho phép key có quyền đọc job xem upload từ Web đã hoàn tất trong phạm vi bucket và workspace, chờ xóa dẫn xuất trước khi báo thành công. DB thử mới có pool logic 250 GiB. Đối chiếu giới hạn thật tại [storage.md](storage.md).

Chưa kiểm tra qua Caddy và TLS trên Mini PC. Script kiểm tra DB mới, không kiểm tra chuyển dữ liệu Drizzle đang hoạt động.

Lần chạy sau khi thêm ops reconcile và cấp IAM admin đạt 2/2 trong 1,1 phút. Role zeno_ops báo không có IAM, key hoặc media cần rà soát. Một bucket lệch usage khi đo trước cron 5 phút. Bài TestSuspend riêng xác nhận quét được dung lượng sau khóa và URL cũ vẫn trả 403. Chưa đo lại đúng bucket đó sau cron vì môi trường E2E đã được hủy.
