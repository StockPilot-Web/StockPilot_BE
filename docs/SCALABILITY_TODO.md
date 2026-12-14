# Danh sách Công việc Mở rộng Quy mô (Scalability TODO)

- [x] Áp dụng `DATABASE_POOL_SIZE` vào Prisma (`connection_limit`).
- [x] Tổng hợp Báo cáo Phân tích & Sổ doanh thu Thuế trực tiếp bằng SQL (`analytics.service.ts`, `revenue-ledger.service.ts`).
- [ ] Bổ sung composite indexes (`stock_items(storeId, barcode)`, `orders(storeId, status, fulfilledAt)`, `return_orders(storeId, createdAt)`).
- [ ] Chuyển phiếu đề xuất `AutonomousRestockService` từ JSON `system_settings` sang bảng riêng và tối ưu tần suất `syncRealNotifications`.
- [ ] Rà soát và phân trang chặt các endpoint sản phẩm/tồn kho/đơn hàng/cảnh báo lớn.
- [ ] Thiết lập bộ kiểm thử tải (load-test baseline) và ngưỡng chuẩn.
- [ ] Chuyển toàn bộ luồng đọc dùng chung trên Frontend sang TanStack Query.
- [ ] Lựa chọn và phê duyệt nhà cung cấp Redis / Queue.
- [ ] Tách tác vụ nền cục bộ sang worker bền vững.
- [ ] Triển khai nhiều bản sao API phi trạng thái sau Load Balancer.
- [ ] Chạy kiểm thử tải 1.000 cửa hàng (ramp-up, spike, soak test).
