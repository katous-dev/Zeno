# M1 · Review

Giữ nguyên apps/web và API NestJS làm mốc. Dùng DB mới, không chuyển Drizzle tại chỗ. Suspend commit trạng thái và outbox trước khi gọi hạ tầng, 503 pending khi chưa khóa đủ. Trả 507 khi thiếu dung lượng vật lý. Đối soát chỉ nâng mốc sau scan thành công, committed giữ max(0, actual_net_bytes).

M2 mới đưa CAS theo workspace và Media V2. M3 dành cho SaaS thương mại. Không đưa mã EE vào Core. Không cutover khi E2E, phục hồi, CPU/GPU và đo Ubuntu còn thiếu.
