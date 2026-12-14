# Các Giới hạn Hiện tại (Known Limitations)

Tài liệu này liệt kê các giới hạn đã được xác minh trong mã nguồn hiện tại của hệ thống.

## Khả năng Mở rộng của Xuất CSV (Export Scalability)

Các endpoint xuất CSV hiện đọc bản ghi phù hợp bằng Prisma `findMany` và dựng chuỗi CSV trong bộ nhớ. Cách này phù hợp cho quy mô cửa hàng vừa và nhỏ, chưa tối ưu cho danh mục cực lớn:
- `products`, `inventory`, `orders`, `sales`, `returns`, `decision-report`, `alerts`, `pricing-recommendations`.

## Khả năng Mở rộng của Tổng quan Decision Engine

`GET /decision-engine/overview` đọc snapshot mới nhất của tất cả SKU đang hoạt động trong cửa hàng rồi lọc và phân trang trong bộ nhớ; các SKU chưa có snapshot sẽ được tính trực tiếp (`LIVE`, chỉ đọc). Đã được cô lập theo `storeId` và không ghi lại DB mỗi lần gọi, nhưng chưa tối ưu cho danh mục hàng chục nghìn SKU.

## Cơ chế Kích hoạt Decision Engine

- Hàng đợi tính lại sau commit (`DecisionRecomputeQueue`) nằm trong bộ nhớ tiến trình theo cơ chế at-most-once: nếu tiến trình bị dừng đột ngột, các mục đang chờ sẽ được job chạy đêm đối soát bù (độ trễ tối đa khoảng 1 ngày).
- Cờ phát hiện dữ liệu cũ (`stale`) theo dõi biến động kho, cập nhật `StockItem` và cập nhật `EngineConfig`. Trả hàng không nhập lại kho và nhập lịch sử bán dựa vào trigger sau commit và giới hạn tuổi snapshot 26 giờ.
- Lease của job chạy đêm lưu trong bảng `system_settings` (`lease:*`, `job:decision-nightly:last-run`) bằng cú pháp `INSERT ... AS alias ON DUPLICATE KEY UPDATE` (yêu cầu MySQL `8.0.19` trở lên).

## Giả định Mô hình Decision Engine

- Số lượng gợi ý đặt hàng giả định không có đơn nhập hàng đang mở (do chưa mô hình hóa bảng Purchase Order).
- Tồn kho an toàn giả định nhu cầu ngày độc lập và thời gian giao hàng cố định (`SS = z · σ · √L`).
- Bảng `decision_snapshots` chỉ ghi thêm và tự động dọn dẹp các bản ghi quá 90 ngày.

## POS, Thanh toán & Tính năng Bổ trợ

- **PayOS VietQR:** Đã triển khai hoàn chỉnh đầu-cuối (mã hóa thông tin cấu hình từng cửa hàng, tạo link/QR thanh toán, webhook HMAC-SHA256, polling đối soát, gạch nợ trừ kho nguyên tử). Chưa hỗ trợ tên miền riêng cho từng cửa hàng (custom store domain).
- **Ví MoMo POS (`pos-momo.service.ts`):** Đang ở giai đoạn phát triển, chủ ý ẩn khỏi giao diện Web chính thức (`PosPage.jsx` / `SettingsPage.jsx`).
- **SMS OTP (`sms.service.ts`):** Đang ở giai đoạn phát triển (`simulation` mode); luồng Quên mật khẩu & Đăng ký hiện vận hành chính thức qua **Gmail SMTP OTP**.
- **Đề xuất Nhập kho Tự hành (`AutonomousRestockService`):** Chủ ý chỉ triển khai giao diện duyệt trên **App Mobile** (`RestockProposalsModal.tsx`), không triển khai trên Web. Các phiếu đề xuất `AI-PO-...` hiện lưu dạng mảng JSON trong `system_settings`.
- **Thao tác Kiểm kê kho trên Web:** Backend đã có đủ API (`POST/PUT /stock-takes/*`), nhưng giao diện Web hiện mới nối phần xem danh sách/chi tiết kiểm kê. Danh mục ngành hàng được thiết kế cố định, không mở thêm/sửa/xóa độc lập trên Web.
- **Kiểm thử tự động trên Frontend & Mobile:** Backend đã có 77 bộ test Jest (656+ unit/API tests và 14 bộ MySQL integration tests); Frontend Web và Mobile App Expo hiện chưa có bộ unit/E2E test tự động.

Các mã cửa hàng cũ (`Store.code`) có chứa dấu gạch dưới (`_`) vẫn được lớp tra cứu tenant hỗ trợ tương thích từ slug gạch nối chuẩn (`-`) mà không đổi dữ liệu cũ trong DB.

## Triển khai & Kiểm thử Thực tế

Stack Production chạy bằng Docker Compose (`mysql:8.0`, `backend`, `frontend` Nginx Alpine) qua `backend/deploy.sh` và GitHub Actions (`backend-ci.yml`, `deploy-vps.yml`). Xem chi tiết các điểm cần hoàn thiện vận hành (cổng CI chặn CD, thứ tự migrate/backup trong `deploy.sh`, CORS Production...) tại `docs/full_system_audit_report.md`.
