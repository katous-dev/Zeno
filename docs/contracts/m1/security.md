# M1 · Security

Fixture Alice sở hữu WA, Bob sở hữu WB. Cùng tên object a.jpg, hai bucket khác nhau. Chỉ lưu status, mã lỗi, số hàng và correlation ID đã lọc. Các ca dưới đây là yêu cầu kiểm chứng.

SEC | Actor và tài sản | Lỗi và bằng chứng
---|---|---
01 | operator, runtime | mount sai hoặc placeholder, tiến trình dừng và log không có canary
02 | Alice, DB WB | đổi ID, FK từ chối, số hàng WB không đổi
03 | browser, secret | giả proxy hoặc Origin, status và log lọc
04 | SDK WA, object WB | cross bucket deny, status SigV4
05 | token cũ, session | replay ngoài grace, family bị thu hồi
06 | worker, IAM | retry generation cũ, quyền không hồi sinh
07 | owner, disk | vượt ngưỡng, 507 và không tạo bucket
08 | upload đồng thời, quota | vượt quota bị chặn, snapshot giữ nguyên khi scan lỗi
09 | key bị revoke, SDK | không truy cập, không có secret trong DB
10 | media client, mạng nội bộ | webhook private bị chặn, callback lặp không cộng quota
11 | admin, tenant | mất mạng khi suspend, 503 và outbox còn pending, JWT bị chặn
12 | operator, release | restore, benchmark và rollback có số đo máy đích

00.01–10 xem baseline, routes, dto, auth, storage, media, data, bảng trên, parity và review trong cùng thư mục.

SEC02 · [Bằng chứng](../../../.agent/memory/archive/m1-02.txt)

SEC03 · [Bằng chứng](../../../.agent/memory/archive/m1-03.txt)

SEC04 · [Bằng chứng](../../../.agent/memory/archive/m1-04.txt)

SEC05 · [Bằng chứng](../../../.agent/memory/archive/m1-05.txt)

SEC06 · [Bằng chứng](../../../.agent/memory/archive/m1-06.txt)

SEC07 · [Bằng chứng](../../../.agent/memory/archive/m1-07.txt)

SEC08 · [Bằng chứng](../../../.agent/memory/archive/m1-08.txt)

SEC09 · [Bằng chứng](../../../.agent/memory/archive/m1-09.txt)

SEC10 · [Bằng chứng](../../../.agent/memory/archive/m1-10.txt)

SEC11 · [Bằng chứng](../../../.agent/memory/archive/m1-11.txt)
SEC12 · [Bằng chứng Windows và điều kiện còn mở](../../operations/security.md)
