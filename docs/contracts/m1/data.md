# M1 · Data

DB mới. users.id giữ danh tính đăng nhập, session, xác minh email, reset và actor audit. Từ userId của API admin tìm personal workspace qua membership owner. Tạo user, workspace và owner atomically. JWT context kiểm membership trước khi dùng workspace.

| Nguồn cũ | Đích |
|---|---|
| users.plan_id và hạn mức tenant | workspaces.plan_id → plans.id, quota theo workspace |
| buckets.user_id, access_keys.user_id | workspace_id, khóa gắn cùng workspace với bucket |
| media keys, assets, jobs, upload và quota theo userId | workspace_id xuyên suốt, không nhận owner từ body |
| Rust metadata.rs b.user_id → users | b.workspace_id → workspaces, kiểm tra trạng thái workspace |
| Rust worker.rs j.user_id, c.user_id, u.plan_id | claim trả workspace_id, join workspaces rồi plans, đổi cả try_get và kiểu Rust |
| Audit và tác vụ nền | tách actor user và workspace tài nguyên, worker không giả danh owner |
