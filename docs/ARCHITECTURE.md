# Kiến trúc Hệ thống (Architecture)

## Triển khai Hiện tại

Backend StockPilot là một REST API theo kiến trúc **Modular Monolith**. Toàn bộ ứng dụng được lắp ráp tại `src/app.ts`, với các phân hệ nghiệp vụ nằm trong `src/modules/`.

Các tầng chính:

- **Routes:** Ánh xạ đường dẫn Express tới các controller và gắn middleware xác thực/phân quyền/validation.
- **Controllers:** Kiểm tra dữ liệu HTTP đầu vào và điều phối gọi service.
- **Services:** Thực thi quy tắc nghiệp vụ và quản lý ranh giới transaction.
- **Prisma & Database:** Truy cập dữ liệu MySQL thông qua Prisma ORM và các transaction nguyên tử.

Hiện tại Backend chạy trên một tiến trình Node.js duy nhất; chưa sử dụng message broker riêng, event sourcing, GraphQL, CQRS, Redis cache hay tách microservices.

## Thành phần Vận hành (Runtime Components)

- **Backend API:** Express và TypeScript (Node.js 24 LTS)
- **Cơ sở dữ liệu:** MySQL 8.0 (Docker Compose Production) / MySQL 8.4 (CI) / InnoDB
- **ORM:** Prisma 6 (38 models, 21 migrations)
- **Validation:** Zod schemas theo từng module
- **Xác thực:** JWT access token kết hợp refresh token băm lưu DB (tùy chọn 2FA TOTP cho `ADMIN`)
- **AI bên ngoài:** Các endpoint trợ lý giải thích kết quả xác định (deterministic) từ Decision Engine (Gemini / OpenAI / NVIDIA + Groq Whisper + kho vector SQLite cục bộ)

## Danh sách Phân hệ (Modules)

- `auth`: Đăng ký kèm OTP Email, đăng nhập, xoay vòng refresh token, đăng xuất, hồ sơ hiện tại, đổi/khôi phục mật khẩu
- `users`: Tạo, liệt kê và bật/tắt tài khoản nhân viên kho
- `categories`: CRUD danh mục theo cửa hàng
- `products`: Quản lý sản phẩm và biến thể tồn kho (`StockItem`)
- `inventory`: Nhập kho, xuất kho, điều chỉnh kiểm kê, tồn kho và sổ cái biến động (`StockMovement`)
- `orders`: Tạo, xác nhận, hoàn tất và hủy đơn hàng
- `pos`: Bán lẻ tại quầy tiền mặt, thanh toán PayOS VietQR (link/webhook/polling) và nền tảng ví MoMo
- `returns`: Tạo và liệt kê phiếu trả hàng/hoàn tiền
- `analytics`: Thống kê tổng quan tài chính & xu hướng bán hàng (tổng hợp SQL)
- `import-export`: Xem trước/nhập Excel sản phẩm và xuất CSV
- `historical-sales`: Xem trước/nhập và liệt kê dữ liệu bán hàng lịch sử
- `daily-sales-summary`: Tổng hợp doanh số ngày và hỗ trợ hạch toán
- `stock-takes`: Quy trình kiểm kê thực tế và chốt phiếu điều chỉnh tồn kho
- `notifications`: Trung tâm thông báo theo từng người dùng, trạng thái đã đọc và đề xuất nhập hàng tự hành
- `decision-engine`: Bộ máy phân tích tồn kho/giá theo công thức xác định
- `alerts`: Liệt kê và xử lý vòng đời cảnh báo (gồm `PRICE_ANOMALY` chỉ dành cho chủ shop)
- `pricing`: Danh sách đề xuất giá AI và lịch sử thay đổi giá
- `assistant`: Trợ lý giải thích chỉ đọc, lịch sử hội thoại, chuyển giọng nói (Whisper) và `AutonomousRestockService`
- `scanner`: Ghép nối máy quét mã vạch Mobile có xác thực và luồng SSE thời gian thực theo từng tài khoản
- `tax-support`: Theo dõi ngưỡng doanh thu hộ kinh doanh và xuất sổ doanh thu S1a-HKD (CSV)
- `store-data`: Xuất sao lưu dữ liệu cửa hàng (JSON/CSV)
- `support`: Hệ thống vé hỗ trợ 2 chiều (cô lập theo `createdById`) kèm ảnh đính kèm lưu DB
- `public`: Thống kê trang chủ, bảng giá, trạng thái nền tảng và tiếp nhận Lead tư vấn
- `audit-logs`: Tra cứu nhật ký kiểm toán bất biến
- `upload`: Tải ảnh lên Cloudinary (có fallback lưu đĩa cục bộ `/api/v1/upload/files/*`)
- `admin`: Quản trị nền tảng (người dùng, cửa hàng, leads, thống kê AI, sức khỏe & cấu hình hệ thống)
- `admin-ops`: Trung tâm bảo mật & vận hành (jobs, mở khóa đăng nhập, chặn IP/thiết bị, sức khỏe thanh toán, SLA hỗ trợ, purge/chuyển chủ cửa hàng, 2FA, thông báo toàn hệ thống)

## Ranh giới Transaction

Các luồng ghi trọng yếu đều bọc trong transaction để bảo đảm đồng nhất giữa tồn kho, kế toán, idempotency và trạng thái nghiệp vụ: khởi tạo đăng ký cửa hàng, biến động sổ cái kho, xác nhận/hủy/hoàn tất đơn hàng, trả hàng, commit import, lưu idempotency và duyệt đề xuất giá.

## Cô lập Dữ liệu Cửa hàng (Store Isolation)

Các API phạm vi cửa hàng lấy `storeId` từ ngữ cảnh người dùng đã xác thực và middleware RBAC. Mọi tài nguyên thuộc cửa hàng bắt buộc truy vấn/cập nhật kèm điều kiện `storeId`, tuyệt đối không chỉ dựa vào khóa chính `id`.

Tên miền con `{storeCode}.stockpilot.vn` được phân giải trước khi vào route nghiệp vụ. Ở Production, request phạm vi cửa hàng phải khớp `storeId` của người dùng; `ADMIN` nền tảng không thao tác dữ liệu nghiệp vụ cửa hàng qua các route của chủ shop.

Thông tin kết nối cổng thanh toán của từng cửa hàng được mã hóa AES-256-GCM trong `store_payment_configs`. Tích hợp PayOS VietQR hỗ trợ tạo mã QR, xác thực webhook HMAC-SHA256, đối soát polling và trừ kho nguyên tử (`PosPayosService`).

## Decision Engine

Decision Engine là logic TypeScript xác định (deterministic), tính toán rủi ro tồn kho, cảnh báo, snapshot và đề xuất giá từ dữ liệu được phép của cửa hàng. AI tuyệt đối không thay thế công thức hay tự ý thay đổi dữ liệu quyết định.

Tách biệt luồng đọc và luồng ghi:
- **Đọc:** `GET /decision-engine/sku/:id` và `/overview` trả về `DecisionSnapshot` mới nhất kèm cờ độ tươi (`stale`, `snapshotAt`, `source`). Không ghi DB khi đọc; SKU chưa có snapshot sẽ được tính trong bộ nhớ (`source: LIVE`).
- **Ghi:** `DecisionEngineService.recomputeSku` khóa dòng `StockItem` theo cửa hàng, tính toán trong transaction và ghi nguyên tử cảnh báo, thông báo, đề xuất giá và snapshot.
- **Phân tách theo vai trò:** `decision-view.ts` dựng dữ liệu cho nhân viên kho từ allowlist (D9); `sensitiveFieldsMiddleware` đóng vai trò lớp bảo vệ thứ hai.

Các điểm kích hoạt:
- **Sau commit:** `BusinessSyncService` đưa SKU vào `DecisionRecomputeQueue` (gom nhóm theo cặp store-SKU trong tiến trình).
- **Chạy đêm:** `DecisionScheduler` (chạy mặc định ở Production tại `DECISION_NIGHTLY_HOUR` theo `APP_TIMEZONE`) gọi `DecisionJobsService.runNightly` để tổng hợp lại 3 ngày gần nhất, tính lại các SKU hoạt động, hết hạn đề xuất quá hạn và dọn snapshot quá 90 ngày.
- **Theo yêu cầu:** `POST /decision-engine/recalculate` (Chủ shop) xử lý phân trang theo con trỏ.
- **Khóa độc quyền:** `DbLeaseService` lưu lease có thời hạn trong `system_settings` để tránh chạy trùng giữa các instance.

## Trợ lý AI (AI Assistant)

Các endpoint trợ lý chỉ đọc và giải thích dữ liệu đã được phân quyền sẵn, không thay đổi tồn kho, đơn hàng, trả hàng, cảnh báo hay giá bán, và tối giản dữ liệu gửi ra nhà cung cấp AI bên ngoài.

## Cơ sở dữ liệu & Tác vụ nền

Schema thực thi nằm tại `prisma/schema.prisma` cùng lịch sử migration tại `prisma/migrations/`. Tiến trình API tự khởi động `DecisionScheduler` khi `DECISION_SCHEDULER_ENABLED=true` hoặc mặc định ở `NODE_ENV=production` và đóng an toàn khi nhận tín hiệu tắt server.

## Triển khai Mục tiêu

Hệ thống khởi chạy từ `dist/server.js` sau `npm run build`, yêu cầu khai báo đầy đủ biến bí mật và `CORS_ORIGIN` rõ ràng ở Production. Xem thêm kết quả kiểm chứng thực tế tại `docs/full_system_audit_report.md`.
