# Bảo mật Hệ thống (Security)

## Xác thực (Authentication)

- Access token sử dụng chuẩn JWT.
- Payload JWT chứa `userId`, `email`, `role` và `storeId`.
- Mọi request cần xác thực đều kiểm tra lại trực tiếp trong CSDL xem tài khoản `User` (và `Store` gắn kèm) còn `isActive = true` hay không.

## Refresh Token & Quản lý Phiên

- Refresh token không bao giờ lưu dạng văn bản thuần (chỉ lưu mã băm SHA-256 `refreshTokenHash` trong `auth_sessions`).
- Áp dụng cơ chế xoay vòng token nguyên tử (**Refresh Token Rotation**).
- Nếu phát hiện dùng lại refresh token đã thu hồi (**Replay Detection**), hệ thống tự động thu hồi toàn bộ phiên đang hoạt động của người dùng đó.
- Đổi mật khẩu, đặt lại mật khẩu hoặc khóa tài khoản nhân viên đều tự động thu hồi mọi refresh session đang mở.

## Mật khẩu & Khôi phục Tài khoản

- Mật khẩu được băm bằng Bcrypt trước khi lưu; không bao giờ ghi log hoặc trả ra API.
- Mã OTP đặt lại mật khẩu được sinh bằng `crypto.randomInt()` an toàn mật mã, băm SHA-256 trước khi lưu vào `password_reset_tokens`, có thời hạn ngắn và chỉ dùng 1 lần.
- Phản hồi API quên mật khẩu dùng thông điệp chung để chống dò quét email (email enumeration); môi trường Production tuyệt đối không trả về raw reset token trong response.

## Phân quyền theo Vai trò (RBAC)

Hệ thống gồm 3 vai trò: `SHOP_OWNER`, `WAREHOUSE_STAFF` và `ADMIN`.

- `ADMIN` chỉ vận hành quản trị nền tảng (`/admin/*`, `/admin/ops/*`), không thao tác dữ liệu bán hàng/kho qua các API phạm vi cửa hàng.
- **Đơn hàng (`/orders`):** `WAREHOUSE_STAFF` được xem và hoàn tất giao hàng; chỉ `SHOP_OWNER` được tạo, xác nhận hoặc hủy đơn.
- **Kho (`/inventory`):** Cả `SHOP_OWNER` và `WAREHOUSE_STAFF` được xem tồn/biến động và thực hiện nhập, xuất, điều chỉnh kiểm kê.
- **POS (`/pos`):** Cả `SHOP_OWNER` và `WAREHOUSE_STAFF` được bán hàng tại quầy; riêng nhân viên kho bị khóa cứng giá bán theo danh mục DB trên máy chủ.
- **Trả hàng (`/returns`):** Hỗ trợ kiểm soát chặt số lượng trả và trần hoàn tiền `refundableAmount`.
- **Decision Engine & Định giá (`/decision-engine`, `/pricing`):** Cả hai vai trò xem được phân tích SKU/tổng quan (đã lọc theo allowlist); chỉ `SHOP_OWNER` được đổi cấu hình, bấm tính lại toàn cửa hàng và duyệt/sửa/từ chối đề xuất giá (D9).
- **Cảnh báo (`/alerts`):** Nhân viên kho được xem và bấm Xác nhận (`acknowledge`, đồng thời gửi thông báo cho Chủ shop); cảnh báo `PRICE_ANOMALY` ẩn hoàn toàn khỏi `WAREHOUSE_STAFF`; chỉ `SHOP_OWNER` được đóng (`resolve`) cảnh báo.
- **Xuất dữ liệu (`/export`):** Nhân viên kho chỉ xuất được sản phẩm/tồn kho/cảnh báo (đã loại bỏ cột Giá vốn và dòng `PRICE_ANOMALY`); các báo cáo doanh thu/đơn hàng/giá/quyết định chỉ dành cho `SHOP_OWNER`.
- **Cấu hình thanh toán (`/store/payment-config/payos`):** Chỉ `SHOP_OWNER` được xem trạng thái và cập nhật khóa PayOS; `WAREHOUSE_STAFF` không được đọc hay cấu hình khóa.

## Cô lập Đa cửa hàng (Store Isolation)

- Mọi tài nguyên thuộc cửa hàng bắt buộc kiểm tra `storeId`, nghiêm cấm truy vấn hoặc sửa đổi chỉ bằng khóa chính `id`.
- Tên miền con `{storeCode}.stockpilot.vn` phân giải ngữ cảnh tenant và đối chiếu với `storeId` trong tài khoản đăng nhập. Các tên miền hệ thống (`www`, `api`, `admin`, `app`, `auth`, `static`) bị chặn không cho đăng ký làm mã cửa hàng.

## Kiểm tra Đầu vào & Giới hạn Tần suất (Validation & Rate Limiting)

- Mọi HTTP input đều được kiểm tra bằng Zod schemas trước khi vào tầng Service.
- Bật `express-rate-limit` ở Production: API chung (`300` req / 15 phút), đăng nhập/refresh/khôi phục mật khẩu & `/scanner/pair` (`10` req / phút, riêng refresh nhân hệ số cao hơn), đăng ký tài khoản & gửi Lead có limiter riêng.

## Bảo vệ Đột biến Tài khoản, CORS & HTTP Hardening

- `PATCH /auth/me` chỉ cho sửa tên/SĐT hợp lệ (chủ shop), chặn tự đổi `role`, `storeId`, `isActive`, `email`.
- `PATCH /users/:id` chỉ cho `SHOP_OWNER` tác động lên `WAREHOUSE_STAFF` cùng cửa hàng.
- Dùng `helmet()` bảo vệ HTTP headers, giới hạn kích thước JSON `1mb`, gắn `requestId` truy vết cho mọi request.
- Ở Production bắt buộc khai báo `CORS_ORIGIN` tường minh (cấm `*`). *(Lưu ý từ báo cáo kiểm toán: cần gỡ thêm wildcard thử nghiệm `.vercel.app` và `localhost` trong `app.ts`).*

## Ẩn Trường Nhạy cảm (Sensitive Fields & OWASP API3)

- `sensitiveFieldsMiddleware` lọc đệ quy hơn 30 trường nhạy cảm (`costPrice`, `costPriceSnapshot`, `profitMargin`, `minimumPrice`, `minimumMarginPct`, `maxCostMarkupPct`, `deadStockCostValue`, `pricingRecommendation`...) khỏi phản hồi JSON khi vai trò không phải `SHOP_OWNER`/`ADMIN`.
- Kết hợp tầng allowlist `decision-view.ts`, lọc trực tiếp từ câu truy vấn Prisma (`alert.service.ts`) và lọc cột khi xuất CSV (`import-export.service.ts`).

## Quản lý Bí mật & Thanh toán (Secrets & Hardening)

- Không commit secret vào Git; không ghi OTP, mật khẩu, JWT hay API key vào log ứng dụng.
- Khóa PayOS của từng cửa hàng được mã hóa bằng **AES-256-GCM** thông qua `PAYMENT_CONFIG_ENCRYPTION_KEY` (32 byte base64 hoặc 64 ký tự hex), không bao giờ trả khóa thô hoặc chuỗi mã hóa ra API.
- Thanh toán PayOS và MoMo IPN đều kiểm tra chữ ký **HMAC-SHA256** bằng `crypto.timingSafeEqual` và đối soát chặt chẽ số tiền với đơn hàng trên server; endpoint MoMo khóa cứng về `https://payment.momo.vn` chống SSRF.

## Ghép nối Máy quét Mã vạch & Cô lập SSE (Cập nhật `14/12/2026`)

- Chỉ có `GET /api/v1/scanner/expo-url` là endpoint công khai (chỉ trả URL mở Expo Go).
- `POST /api/v1/scanner/pair` và toàn bộ `/api/v1/scanner/sessions*` bắt buộc đi qua `authMiddleware`, `requireStoreScope` và `requireRole('SHOP_OWNER', 'WAREHOUSE_STAFF')`.
- `/scanner/pair` không còn cấp mới hay hoán đổi JWT; hệ thống kiểm tra bắt buộc `session.storeId === caller.storeId`, `session.userId === caller.userId` và trạng thái `isActive` của cả user lẫn cửa hàng trước khi xác nhận ghép nối (chặn triệt để leo thang đặc quyền `WAREHOUSE_STAFF` → `SHOP_OWNER`).
- Mã ghép nối 6 ký tự được sinh bằng `crypto.randomInt()` và endpoint `/scanner/pair` được bảo vệ bởi `authLimiter` ở Production.

## Bảo mật Hỗ trợ Kỹ thuật & Vận hành Nền tảng

- Vé hỗ trợ (`/api/v1/support/*`) được cô lập theo `createdById` để Chủ shop và từng Nhân viên không xem lẫn hội thoại hay tệp đính kèm của nhau; ảnh đính kèm phục vụ qua endpoint có kiểm tra quyền thay vì URL công khai.
- Phân hệ `ADMIN` (`/api/v1/admin/ops/*`) hỗ trợ 2FA TOTP, mở khóa đăng nhập, chặn IP/thiết bị (`ipBlockMiddleware`), kiểm soát tên miền email đăng ký, xóa cửa hàng rác có khóa `FOR UPDATE` và khôi phục cấu hình có kiểm toán.
- Dữ liệu đưa cho AI Assistant được lọc tối giản theo vai trò, không gửi mật khẩu, token hay PII khách hàng sang nhà cung cấp LLM.
