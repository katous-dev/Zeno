# Thiết kế Ngắn: Dropdown Material Design 3 & Tối ưu Chuyển trang Tức thì

- **Ngày:** 2026-11-22
- **Quy mô:** Thay đổi nhỏ gọn (`Small change` — chỉ tác động tầng giao diện `apps/web`, không thay đổi API/Database)

## 1. Mục tiêu & Lý do (Intent & Why)
- Thay thế toàn bộ 11 thẻ `<select>` mặc định của hệ điều hành bằng component `<M3Select />` đồng bộ giao diện Material Design 3 Sáng/Tối của **Zeno**, đồng thời loại bỏ độ trễ khi bấm chuyển mục trên menu trái hoặc chuyển trang bảng dữ liệu.

## 2. Goals, Non-goals & Anti-goals
- **Goals:** (1) `<M3Select />` hoạt động mượt cả trên mặt trang lẫn bên trong `<dialog>` top-layer, hỗ trợ phím tắt `↑/↓/Enter/Esc` và tìm kiếm nhanh khi danh sách dài (`searchable` hoặc `> 6` mục); (2) chuyển qua lại giữa các trang User Portal và Super Admin giữ nguyên khung `AppShell` không remount; (3) prefetch trước dữ liệu API khi rê chuột lên menu và prefetch sẵn trang kế tiếp (`page + 1`) ở bảng phân trang con trỏ.
- **Non-goals:** Không thay đổi bất kỳ endpoint hay schema nào của `@rustfs-cloud/api` và `@rustfs-cloud/shared`.
- **Anti-goals:** Không cài thêm thư viện UI nặng bên ngoài; không để menu dropdown bị cắt khuất bởi `overflow` hoặc nằm chìm dưới hộp thoại `<dialog>`; không làm hỏng các bài test Vitest & Playwright E2E hiện có.

## 3. Ràng buộc kỹ thuật (Constraints)
- Các hộp thoại trong Zeno dùng `<dialog>` HTML5 (`showModal()` ở `top-layer`), nên danh sách xổ xuống của `<M3Select />` khi đặt trong `<dialog>` phải kết xuất trực tiếp bên trong cây DOM của component đó với `position: fixed` tính theo `getBoundingClientRect()` (thay vì `createPortal(document.body)` vốn bị chìm sau backdrop của `<dialog>`).
- Tuân thủ đầy đủ ARIA (`aria-haspopup="listbox"`, `aria-expanded`, `role="listbox"`, `role="option"`, `aria-selected`) và kích thước vùng chạm tối thiểu `36px–44px`.

## 4. Các phương án đã cân nhắc (Approaches)
1. **Phương án 1 (Đã chọn):** Tự xây `<M3Select />` nội bộ zero-dependency (`position: fixed` theo toạ độ nút bấm + ô lọc nhanh tuỳ chọn) kết hợp gộp `(portal)` & `(admin)` vào chung 1 Layout xác thực + prefetch route/query khi hover menu & prefetch ngầm trang con trỏ kế tiếp. *Lý do chọn:* Nhẹ, không xung đột `top-layer` của `<dialog>`, có sẵn tìm kiếm nhanh cho danh sách Bucket/Audit Logs.
2. **Phương án 2 (Loại bỏ):** Dùng `@radix-ui/react-select` + gộp Layout. *Lý do loại:* Tăng dependency, thiếu ô tìm kiếm nội bộ và Portal `document.body` xung đột với `<dialog>.showModal()`.

## 5. Quyết định thiết kế đã chốt
- **Thay thế đủ 11 vị trí `<select>`:** `table-pagination.tsx` (số dòng), `audit-logs-screen.tsx` (bộ lọc hành động — bật tìm kiếm nhanh), `guide-screen.tsx` (chọn Bucket mẫu), `object-table.tsx` (chuyển nhanh Bucket), `create-key-modal.tsx` (quyền, phạm vi Bucket, thời hạn), `create-bucket-modal.tsx` (đơn vị `MB/GB`), `bucket-quota-modal.tsx` (`MB/GB`), `tenant-quota-modal.tsx` (chọn gói dịch vụ & `MB/GB`).
- **Hợp nhất Layout & Tốc độ chuyển trang:** Dùng chung 1 cây `AppShell` xuyên suốt giữa các route `/overview`, `/buckets`, `/browser`, `/access-keys`, `/guide`, `/system`, `/tenants`, `/audit-logs` (kiểm tra quyền `super_admin` ngay theo pathname cho `/system`, `/tenants`, `/audit-logs`), tích hợp prefetch dữ liệu TanStack Query khi `onMouseEnter` / `onFocus` trên từng mục menu, thêm `loading.tsx` nhẹ để chuyển route không khựng, và tự gọi ngầm `fetchNextPage()` trước 1 trang cho `/tenants` & `/audit-logs`.

## 6. Phần giao cho bước thực thi (Left to Builder)
- Chi tiết tính toán tự động lật menu lên trên (`flip upward`) khi sát mép dưới màn hình, tự đóng khi click ra ngoài hoặc cuộn khung cha, và cập nhật đồng bộ các bài kiểm thử đơn vị + Playwright E2E.
