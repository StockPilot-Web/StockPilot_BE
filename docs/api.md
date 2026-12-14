# Đặc tả Hợp đồng API Backend StockPilot

- **Phiên bản hệ thống:** `v1.0.0` (Cập nhật `14/12/2026`)
- **Base URL:** `/api/v1`
- **Múi giờ nghiệp vụ:** `Asia/Ho_Chi_Minh` (`+07:00`)

Mọi endpoint đều yêu cầu header `Authorization: Bearer <accessToken>` trừ các endpoint được đánh dấu **Công khai (Public)**. Các API phạm vi cửa hàng tự động suy xuất quyền truy cập cửa hàng từ ngữ cảnh JWT đã xác thực và middleware RBAC.

## Cấu trúc Phản hồi Chuẩn (Response Envelope)

**Thành công:**
```json
{
  "success": true,
  "data": {}
}
```

**Thất bại:**
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Thông báo lỗi dễ hiểu cho người dùng",
    "details": {},
    "requestId": "request-id"
  }
}
```

Các mã lỗi phổ biến: `VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMIT_EXCEEDED`, `IP_BLOCKED`, `DEVICE_BLOCKED` và các mã lỗi nghiệp vụ chuyên biệt.

## Chống Trùng lặp Giao dịch (`Idempotency-Key`)

Các endpoint ghi trọng yếu hỗ trợ header `Idempotency-Key`:
- Cùng key + cùng payload → trả lại đúng kết quả đã hoàn tất trước đó, không ghi trùng.
- Cùng key + khác payload → trả về `409 Conflict`.

## Danh mục Endpoints Chính

| Phương thức | Đường dẫn | Xác thực | Vai trò được phép | Phạm vi Store | Mô tả & Ghi chú | Idempotency |
|---|---|---|---|---|---|---|
| `GET` | `/health`, `/health/live`, `/health/ready` | Public | Mọi người | Không | Kiểm tra tiến trình sống & kết nối MySQL (`SELECT 1`) | Không |
| `POST` | `/public/leads` | Public | Mọi người | Không | Gửi yêu cầu tư vấn từ Landing Page (gộp trùng theo SĐT) | Không |
| `GET` | `/public/stats`, `/public/pricing`, `/public/platform-status` | Public | Mọi người | Không | Thống kê nền tảng, bảng giá và trạng thái bảo trì | Không |
| `POST` | `/auth/send-register-otp` | Public | Mọi người | Không | Gửi mã OTP 6 số về Email đăng ký (kiểm tra Turnstile & allowlist/blocklist domain) | Không |
| `POST` | `/auth/register` | Public | Mọi người | Không | Tạo đồng thời Store + Kho mặc định + `SHOP_OWNER` + Session | Không |
| `POST` | `/auth/login` | Public | Mọi người | Không | Đăng nhập (có `LoginGuard` chống dò mật khẩu & 2FA cho Admin) | Không |
| `POST` | `/auth/refresh` | Public | Mọi người | Không | Xoay vòng refresh token (có phát hiện dùng lại token) | Không |
| `POST` | `/auth/forgot-password`, `/verify-otp`, `/reset-password` | Public | Mọi người | Không | Khôi phục mật khẩu qua OTP gửi về Gmail đăng ký của tài khoản | Không |
| `POST` | `/auth/logout` | Bearer | Đã đăng nhập | Phiên user | Thu hồi refresh session | Không |
| `GET/PATCH` | `/auth/me`, `PATCH /auth/me/store`, `POST /auth/change-password` | Bearer | Đã đăng nhập / `SHOP_OWNER` | Phiên user | Xem/cập nhật hồ sơ cá nhân, thông tin cửa hàng, đổi mật khẩu | Không |
| `GET/POST/PATCH/DELETE` | `/users`, `/users/:id` | Bearer | `SHOP_OWNER` | Có | Quản lý danh sách, tạo, khóa/mở và xóa tài khoản `WAREHOUSE_STAFF` | Không |
| `GET/POST/PUT/DELETE` | `/categories`, `/categories/:id` | Bearer | Store user / `SHOP_OWNER` sửa-xóa | Có | Quản lý danh mục sản phẩm | Không |
| `GET/POST/PUT/DELETE` | `/products`, `/products/:id` | Bearer | Store user / `SHOP_OWNER` tạo-xóa | Có | Quản lý sản phẩm & SKU (`WAREHOUSE_STAFF` bị chặn sửa các trường giá) | Không |
| `GET/POST` | `/inventory/balances`, `/movements`, `/inflow`, `/outflow`, `/audit` | Bearer | `SHOP_OWNER`, `WAREHOUSE_STAFF` | Có | Sổ cái tồn kho nguyên tử (khóa `FOR UPDATE`) | Có (`POST`) |
| `GET/POST/PUT` | `/stock-takes`, `/:id/start`, `/:id/counts`, `/:id/complete`, `/:id/cancel` | Bearer | `SHOP_OWNER`, `WAREHOUSE_STAFF` | Có | Quy trình kiểm kê thực tế và chốt phiếu điều chỉnh | Có (ghi) |
| `POST` | `/pos/sales` | Bearer | `SHOP_OWNER`, `WAREHOUSE_STAFF` | Có | Bán hàng POS tiền mặt (khóa giá theo DB nếu là nhân viên) | Có |
| `POST/GET` | `/pos/payos/create-link`, `/pos/payos/status/:orderCode`, `/pos/payos/webhook` | Bearer / Webhook | Store user / PayOS HMAC | Có | Tạo mã VietQR PayOS, polling đối soát và nhận webhook gạch nợ | Có |
| `POST/GET` | `/pos/momo/*` | Bearer / IPN | Store user / MoMo IPN | Có | Endpoint ví MoMo (đang ẩn trên Web UI) | Có |
| `GET/POST` | `/orders`, `/orders/:id`, `/:id/confirm`, `/:id/fulfill`, `/:id/cancel` | Bearer | Store user / `SHOP_OWNER` tạo-confirm | Có | Quản lý vòng đời đơn hàng chuẩn | Có |
| `GET/POST` | `/returns` | Bearer | `SHOP_OWNER`, `WAREHOUSE_STAFF` | Có | Liệt kê và tạo phiếu trả hàng hoàn tiền (có trần `refundableAmount`) | Có |
| `GET` | `/analytics/dashboard` | Bearer | `SHOP_OWNER` | Có | Báo cáo doanh thu thuần, lợi nhuận gộp, COGS và xu hướng | Không |
| `GET` | `/tax-support/revenue-threshold`, `/revenue-book/preview`, `/revenue-book` | Bearer | `SHOP_OWNER` | Có | Theo dõi ngưỡng thuế HKD và tải sổ doanh thu S1a-HKD (CSV) | Không |
| `POST` | `/import/preview`, `/import/commit` | Bearer | `SHOP_OWNER` | Có | Nhập danh mục & tồn kho từ Excel/CSV theo 2 pha | Có (`commit`) |
| `GET/POST` | `/historical-sales`, `/historical-sales/preview`, `/commit` *(alias `/import/historical-sales`)* | Bearer | `SHOP_OWNER` | Có | Nhập dữ liệu bán hàng lịch sử từ Excel (khử trùng `sourceRowHash`) | Có (`commit`) |
| `GET` | `/export/*` (`products`, `inventory`, `orders`, `sales`, `returns`, `decision-report`, `alerts`, `recommendations`) | Bearer | Theo vai trò | Có | Xuất CSV (`WAREHOUSE_STAFF` chỉ xuất 3 loại vận hành, ẩn giá vốn & `PRICE_ANOMALY`) | Không |
| `GET` | `/store-data/export` | Bearer | `SHOP_OWNER` | Có | Xuất sao lưu toàn bộ dữ liệu cửa hàng | Không |
| `GET/POST/PUT` | `/decision-engine/sku/:stockItemId`, `/overview`, `/recalculate`, `/config` | Bearer | Store user / `SHOP_OWNER` ghi | Có | Phân tích rủi ro SKU, tổng quan, cấu hình & chạy tính lại | Không |
| `GET/POST` | `/alerts`, `/alerts/stats`, `/:id/acknowledge`, `/:id/resolve` | Bearer | Store user / `SHOP_OWNER` đóng | Có | Cảnh báo kho & giá (`PRICE_ANOMALY` ẩn hoàn toàn với Staff) | Không |
| `GET/POST/PATCH` | `/pricing` *(alias `/recommendations`)*, `/history`, `/:id/accept|reject|modify` | Bearer | `SHOP_OWNER` | Có | Đề xuất giá bán AI và lịch sử đổi giá | Không |
| `GET/POST/DELETE` | `/assistant/overview`, `/sku/:id`, `/suggestions`, `/chat`, `/history`, `/conversations/:id`, `/transcribe` | Bearer | `SHOP_OWNER` | Có | Trợ lý Pilot AI giải thích dữ liệu, hỏi đáp, lưu lịch sử & chuyển giọng nói | Không |
| `GET/POST` | `/notifications`, `/:id/read`, `/read-all`, `/push-token`, `/test-push`, `/settings`, `/restock-proposals*` | Bearer | Store user / `SHOP_OWNER` | Có | Hộp thư thông báo, đăng ký Expo Push & duyệt đề xuất nhập kho AI | Không |
| `GET/PUT/POST` | `/store/payment-config/payos` *(alias `/store-payment-config/payos`)* | Bearer | `SHOP_OWNER` | Có | Cấu hình, kiểm tra kết nối, bật/tắt khóa PayOS mã hóa AES-256-GCM | Không |
| `GET/POST` | `/upload/image`, `/upload/files/:filename` | Bearer / Public read | Đã đăng nhập | Không | Upload ảnh (Cloudinary hoặc fallback local disk) | Không |
| `GET/POST/DELETE` | `/scanner/expo-url` (Public), `/scanner/pair`, `/scanner/sessions*` | Bearer (trừ `/expo-url`) | `SHOP_OWNER`, `WAREHOUSE_STAFF` | Có | Ghép nối & truyền mã vạch SSE theo đúng `userId` sở hữu (đã vá `SEC-01`) | Không |
| `GET/POST` | `/support/tickets*`, `/support/unread-count`, `/support/attachments/:attachmentId` | Bearer | `SHOP_OWNER`, `WAREHOUSE_STAFF` | Có | Hệ thống vé hỗ trợ cô lập riêng theo `createdById` | Không |
| `GET/POST/PATCH` | `/admin/*` & `/admin/support/*` & `/audit-logs` | Bearer | `ADMIN` | Không | Quản trị người dùng, cửa hàng, leads, AI usage, audit logs, vé hỗ trợ, cấu hình | Không |
| `GET/POST/PUT/DELETE` | `/admin/ops/*` | Bearer | `ADMIN` | Không | Quản lý Jobs, mở khóa đăng nhập, chặn IP/Thiết bị, Payment Health, Support SLA, Purge Store, 2FA, Broadcast | Không |

## Quy tắc Bảo vệ Hợp đồng API

1. Không tạo endpoint chỉ để phản chiếu máy móc từng bảng CSDL.
2. Không làm gãy cấu trúc request/response đang chạy của Frontend Web và Mobile App khi không có task chuyển đổi rõ ràng.
3. Mọi thay đổi về đường dẫn, trường dữ liệu, phân quyền hoặc idempotency phải được cập nhật đồng bộ vào tài liệu này và `docs/FRONTEND_HANDOVER.md`.
