# Kế hoạch Mở rộng Quy mô StockPilot — Mục tiêu 1.000 Cửa hàng

## Mục tiêu

Hỗ trợ 1.000 cửa hàng hoạt động đồng thời với cô lập dữ liệu tuyệt đối, độ trễ đọc p95 dưới 500 ms, độ trễ ghi p95 dưới 800 ms, tỷ lệ lỗi HTTP 5xx dưới 1%, không cạn kiệt pool kết nối CSDL và độ trễ hàng đợi nền dưới 30 giây ở trạng thái ổn định.

## Kết quả Khảo sát Hiện trạng

- Frontend đã tích hợp TanStack Query, nhưng một số màn hình vẫn dùng Zustand fetch độc lập và polling định kỳ.
- Thông báo trên Mobile polling mỗi 8 giây; Web polling thông báo mỗi 12 giây, cảnh báo mỗi 8 giây, Sidebar mỗi 30 giây.
- Một số màn hình sản phẩm và tồn kho mặc định tải 500 dòng mỗi lần làm mới trang.
- Hàng đợi tính toán lại của Decision Engine vẫn nằm cục bộ trong tiến trình Node.js; cần chuyển ra worker bền vững nếu chạy nhiều bản sao (replicas) API.

## Các Giai đoạn Thực hiện

1. **Nền tảng & An toàn Tenant:** Áp dụng giới hạn pool kết nối DB, kiểm toán các truy vấn nặng, phân trang dạng cursor, bổ sung index theo `EXPLAIN`, đo đạc latency và viết test cô lập chéo tenant.
2. **Lớp Dữ liệu Dùng chung ở Frontend:** Chuyển toàn bộ dashboard, sản phẩm, tồn kho, cảnh báo, đơn hàng, định giá sang TanStack Query với query key theo tenant và loại bỏ polling trùng lặp.
3. **Bộ nhớ đệm & Hàng đợi Bền vững:** Tích hợp Redis và BullMQ (hoặc SQS) cho các tác vụ import, export, Decision Engine và gửi thông báo có cơ chế retry, backoff và dead-letter.
4. **Cơ sở dữ liệu & Hạ tầng:** MySQL Primary + Read Replicas cho các truy vấn báo cáo, backup tự động có PITR, nhiều API replica phi trạng thái sau Load Balancer và autoscaling.
5. **Giám sát & Kiểm thử Tải:** Tích hợp OpenTelemetry/metrics, dashboard giám sát API/DB/cache/queue và chạy kịch bản tải k6 (ramp-up, steady-state, spike, soak 2 giờ).

## Cập nhật Đã triển khai & Hạng mục Tồn đọng (2026-12)

- `backend/src/config/db.ts` đã áp dụng `DATABASE_POOL_SIZE` vào chuỗi kết nối Prisma MySQL (`connection_limit`).
- `analytics.service.ts` và `revenue-ledger.service.ts` đã chuyển sang tổng hợp doanh thu, giá vốn, hoàn trả và xu hướng trực tiếp trong MySQL bằng `$queryRaw` tham số hóa thay vì tải toàn bộ đơn hàng vào bộ nhớ Node.js.
- Các điểm nghẽn còn lại từ đợt kiểm toán `14/12/2026`: bổ sung composite index cho `stock_items(storeId, barcode)`, `orders(storeId, status, fulfilledAt)`, `return_orders(storeId, createdAt)`; tách `AutonomousRestockService` ra khỏi JSON `system_settings` thành bảng riêng; và giảm tần suất ghi DB của `NotificationService.syncRealNotifications` khi Mobile polling.

## Điều kiện Nghiệm thu (Definition of Done)

Hệ thống chỉ được tuyên bố sẵn sàng cho 1.000 cửa hàng khi bài kiểm thử tải trên môi trường staging cung cấp đầy đủ số liệu p50/p95/p99, tỷ lệ 5xx, mức bão hòa pool DB, độ trễ replica, tỷ lệ hit cache, độ trễ queue và bằng chứng cô lập chéo tenant.
