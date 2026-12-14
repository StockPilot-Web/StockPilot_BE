# Quy tắc Nghiệp vụ Hệ thống (Business Rules)

Các quy tắc trong tài liệu này được đối chiếu trực tiếp từ mã nguồn, bộ kiểm thử và thiết kế cơ sở dữ liệu hiện hành của StockPilot.

## Tồn kho (Inventory)

- **`INV-001`:** Số lượng tồn kho (`quantity`) tuyệt đối không được âm.
- **`INV-002`:** Số lượng giữ chỗ (`reservedQuantity`) phải luôn thỏa mãn `0 <= reservedQuantity <= quantity`.
- **`INV-003`:** Mọi biến động tồn kho thành công đều phải tạo bản ghi sổ cái `StockMovement`.
- **`INV-004`:** Thay đổi số dư `InventoryBalance` và ghi sổ `StockMovement` phải thực hiện đồng bộ trong cùng một transaction.
- **`INV-005`:** Các API CRUD sản phẩm không được sửa trực tiếp số lượng tồn kho.
- **`INV-006`:** `SHOP_OWNER` và `WAREHOUSE_STAFF` có thể thực hiện nhập kho (`inflow`), xuất kho (`outflow`) và điều chỉnh kiểm kê (`audit`) qua API tồn kho phạm vi cửa hàng; mọi thao tác phải kiểm tra số lượng không âm, ghi nhận `StockMovement`, lưu người thực hiện (`createdById`) và bảo đảm an toàn transaction.

## Kiểm kê Kho (StockTake)

- **`STK-001`:** Vòng đời phiếu kiểm kê: `DRAFT -> IN_PROGRESS -> COMPLETED`, hoặc hủy `DRAFT -> CANCELED`, `IN_PROGRESS -> CANCELED`. `COMPLETED` và `CANCELED` là trạng thái kết thúc.
- **`STK-002`:** Khi bắt đầu kiểm kê (`start`), hệ thống chụp số dư tồn hiện tại vào các dòng `StockTakeItem` với `countedQuantity` mặc định bằng `expectedQuantity`.
- **`STK-003`:** Bước nhập số đếm (`counts`) chỉ cập nhật `countedQuantity` và độ lệch `varianceQuantity`, chưa làm thay đổi tồn kho thực tế.
- **`STK-004`:** Độ lệch kiểm kê luôn do máy chủ tính theo công thức `countedQuantity - expectedQuantity`, không nhận từ client.
- **`STK-005`:** Hoàn tất kiểm kê (`complete`) mang tính nguyên tử: số dư tồn kho, bút toán `StockMovement`, liên kết điều chỉnh và trạng thái phiếu phải commit hoặc rollback cùng nhau.
- **`STK-006`:** Mọi dòng có độ lệch khác 0 khi hoàn tất đều tạo một bản ghi `StockMovement` loại `AUDIT_ADJUSTMENT` gắn vào `StockTakeItem.adjustmentMovementId`.
- **`STK-007`:** Chốt kiểm kê phải giữ nguyên bất biến tồn kho (`quantity >= 0` và `reservedQuantity <= quantity`).

## Cô lập Đa cửa hàng (Store Isolation)

- **`TEN-001`:** Mọi tài nguyên thuộc cửa hàng đều phải lọc theo `storeId`.
- **`TEN-002`:** Không bao giờ phân quyền hoặc sửa đổi tài nguyên cửa hàng chỉ dựa vào khóa chính `id`.
- **`TEN-003`:** `ADMIN` nền tảng không trực tiếp vận hành dữ liệu cửa hàng qua các API nghiệp vụ shop-scoped.
- **`TEN-004`:** `Store.code` là slug định danh cho subdomain `{storeCode}.stockpilot.vn`. Ngữ cảnh tenant từ hostname phải khớp với `storeId` của người dùng đã xác thực.
- **`TEN-005`:** `Store.code` mới đăng ký phải là slug DNS chữ thường hợp lệ (`a-z`, `0-9`, `-`, không có gạch nối đầu/cuối) và không trùng tên miền hệ thống (`www`, `api`, `admin`, `app`, `auth`, `static`). Các mã cũ có dấu gạch dưới (`_`) vẫn được hỗ trợ tra cứu tương thích ngược.
- **`TEN-006`:** Hostname không tồn tại hoặc cửa hàng bị khóa (`isActive = false`) phải bị từ chối an toàn.
- **`TEN-007`:** Lưu lượng Production đi qua `https://{storeCode}.stockpilot.vn/api/v1/*` kèm giữ nguyên `Host` qua reverse proxy; môi trường `localhost` dev/test được phép bỏ qua bước phân giải subdomain.

## Tài khoản & Nhân sự (Accounts)

- **`ACC-001`:** `PATCH /auth/me` chỉ cập nhật thông tin hồ sơ được phép; cấm tự đổi `role`, `storeId`, `isActive`, `email`, `passwordHash` hoặc các trường quản trị.
- **`ACC-002`:** Tạo/cập nhật/khóa nhân viên là quyền riêng của `SHOP_OWNER`, chỉ áp dụng cho `WAREHOUSE_STAFF` trong cùng cửa hàng.
- **`ACC-003`:** Tài khoản bị khóa (`isActive = false`) không thể đăng nhập hoặc làm mới token. Khóa nhân viên hoặc đặt lại/đổi mật khẩu sẽ tự động thu hồi toàn bộ `AuthSession` đang mở.
- **`ACC-004`:** Token đặt lại mật khẩu và OTP đăng ký chỉ lưu bản băm SHA-256, có hạn sử dụng và dùng 1 lần. API quên mật khẩu trả thông điệp chung để chống dò quét email.

## Sản phẩm (Products)

- **`PRD-001`:** Lưu trữ/ngừng kinh doanh sản phẩm dùng cờ `Product.isActive = false` (xóa mềm), không xóa cứng dữ liệu lịch sử.
- **`PRD-002`:** Danh sách danh mục mặc định chỉ trả về sản phẩm đang hoạt động trừ khi truyền bộ lọc `isActive`.
- **`PRD-003`:** Sản phẩm đã ngừng kinh doanh vẫn đọc được từ đơn hàng/lịch sử cũ nhưng không được phép tạo đơn bán mới hoặc tạo mã QR thanh toán mới.

## Đơn hàng & Bán lẻ POS (Orders)

- **`ORD-001`:** Hoàn tất đơn hàng và trừ tồn kho phải thực hiện nguyên tử trong cùng transaction.
- **`ORD-002`:** Một đơn hàng không thể bị trừ kho / hoàn tất hai lần.
- **`ORD-003`:** `OrderItem` chụp lại snapshot tại thời điểm bán (`skuSnapshot`, `nameSnapshot`, `unitPriceSnapshot`, `costPriceSnapshot`, `quantity`, `subtotal`, `refundableAmount`).
- **`ORD-004`:** Đơn `CONFIRMED` trừ tồn kho; đơn `DRAFT` chưa giữ chỗ tồn kho để tránh giữ ảo tồn kho khi khách bỏ giỏ hàng.
- **`ORD-005`:** Hủy đơn `CONFIRMED` tự động hoàn kho qua sổ cái (`ORDER_CANCEL_RESTOCK`). Đơn đã `FULFILLED` không được hủy mà phải đi qua luồng Trả hàng (`ReturnOrder`).
- **`ORD-006`:** Cả `SHOP_OWNER` và `WAREHOUSE_STAFF` được xem và hoàn tất giao đơn; tạo/xác nhận đơn chuẩn thuộc thẩm quyền `SHOP_OWNER`.
- **`ORD-007` & `ORD-008`:** Bán lẻ tại quầy POS (`/pos/sales`, `/pos/payos/*`) là luồng riêng cho `SHOP_OWNER` và `WAREHOUSE_STAFF`, không mở rộng quyền sang các API quản trị đơn hàng chung; riêng `WAREHOUSE_STAFF` bị khóa cứng giá bán theo DB trên server.
- **`ORD-009`:** Tạo đơn POS tiền mặt trong 1 transaction: tạo `Order` + `OrderItem` snapshot + `Payment (CASH, PAID)` + trừ tồn kho 1 lần qua `StockLedgerService` + chuyển `FULFILLED` + ghi `AuditLog`.

## Trả hàng & Hoàn tiền (Returns)

- **`RET-001`:** Số lượng trả lũy kế (`returnedQuantity + qty`) không được vượt quá số lượng đã mua (`quantity`).
- **`RET-002`:** Tiền hoàn trả tính dựa trên `refundableAmount` đã chụp (đã phân bổ chiết khấu/thuế theo tỷ lệ từng dòng), không dùng giá niêm yết hiện tại; tổng tiền hoàn không vượt trần `refundableAmount - refundedAmount`.
- **`RET-003`:** Hàng trả lại còn bán được (`isRestockable = true`) tạo bút toán `RETURN_RESTOCK` cộng lại vào kho.
- **`RET-004`:** Hàng trả hỏng không nhập lại kho (`isRestockable = false`) không tự động đảo ngược giá vốn COGS trong sổ kho.
- **`RET-005`:** Cả `SHOP_OWNER` và `WAREHOUSE_STAFF` có thể xem và thao tác hoàn trả theo cấu hình phân quyền POS/Đơn hàng; mọi giao dịch trả hàng đều khóa dòng `order_items` bằng `FOR UPDATE` và trừ vào doanh thu thuần của nhân viên lẫn cửa hàng.

## Tiền tệ, Kế toán & Thanh toán (Money & Payments)

- **`MON-001`:** Toàn bộ trường tiền tệ trong CSDL dùng kiểu `DECIMAL(15,2)` (không dùng `Float`).
- **`MON-002`:** Doanh thu đơn hoàn tất và phân bổ hoàn tiền dựa trên `OrderItem.refundableAmount`.
- **`MON-003`:** `ReturnItem.refundPrice` là tổng số tiền hoàn cho dòng sản phẩm trả.
- **`MON-004`:** Dữ liệu bán hàng lịch sử thiếu giá vốn (`costPriceSnapshot = null`) không tự suy diễn lấy giá vốn hiện tại của SKU.
- **`MON-005`:** Mọi thống kê ngày kinh doanh và sổ doanh thu thuế sử dụng múi giờ `APP_TIMEZONE=Asia/Ho_Chi_Minh` (`+07:00`) theo khoảng nửa mở `[start, end)`.
- **`PAY-001` & `PAY-002`:** Khóa kết nối cổng thanh toán của cửa hàng lưu trong `StorePaymentConfig`, mã hóa AES-256-GCM và chỉ `SHOP_OWNER` được đọc trạng thái/cấu hình; `WAREHOUSE_STAFF` tuyệt đối không được xem hay sửa thông tin cấu hình PayOS.
- **`PAY-003` – `PAY-005`:** Bản ghi `Payment` tách biệt với `Order` nhưng liên kết chặt chẽ theo `storeId` và `orderId`. Giao dịch PayOS VietQR chỉ được gạch nợ (`PENDING -> PAID`) và trừ kho sau khi xác thực chữ ký HMAC-SHA256 từ Webhook hoặc đối soát trực tiếp qua API PayOS, tuyệt đối không tin tín hiệu redirect từ trình duyệt.

## Nhập liệu & Idempotency (Import & Idempotency)

- **`IMP-001` & `IMP-002`:** Nhập Excel gồm 2 pha: `preview` kiểm tra và lưu job tạm không làm biến đổi dữ liệu kinh doanh; `commit` thực thi từ `ImportJob` hợp lệ còn hạn và tự lấp khoảng trống mã `SP1..SPn`.
- **`IDE-001`:** Các endpoint ghi trọng yếu hỗ trợ header `Idempotency-Key` để phát lại kết quả cũ nếu gửi trùng và trả `409 Conflict` nếu tái sử dụng key với payload khác.

## Định giá & Cảnh báo Giá (Pricing & Price Anomaly)

- **`PRI-001` & `PRI-002`:** Đề xuất giá AI chỉ mang tính tham khảo cho đến khi `SHOP_OWNER` chấp nhận, sửa hoặc từ chối; thao tác duyệt được tuần tự hóa bằng khóa dòng và kiểm tra chống giá cũ.
- **`PRI-003` & `PRI-004`:** Nhân viên kho (`WAREHOUSE_STAFF`) không được nhận dữ liệu giá vốn, giá sàn hay biên lợi nhuận từ API hoặc file CSV xuất ra.
- **`PRI-005`:** Đề xuất giá, lịch sử giá và cảnh báo `PRICE_ANOMALY` (cảnh báo khi giá bán vượt quá ngưỡng `maxCostMarkupPct` so với giá vốn) chỉ hiển thị cho `SHOP_OWNER`. `PRICE_ANOMALY` là tín hiệu rà soát, không tự động sửa giá bán.
- **`PRI-006`:** Mỗi SKU chỉ có tối đa 1 đề xuất `PENDING` tại một thời điểm; tự động chuyển `EXPIRED` khi đổi giá bán/giá vốn thủ công, qua import hoặc quá hạn `expiresAt` trong job chạy đêm.
- **`PRI-007`:** Khi duyệt đề xuất, hệ thống kiểm tra lại giá bán & giá vốn hiện tại phải khớp với lúc tính đề xuất và giá mới không thấp hơn sàn biên lợi nhuận tối thiểu; nếu sai lệch trả `409`.
- **`PRI-008`:** Mọi thay đổi giá bán (duyệt/sửa đề xuất, cập nhật sản phẩm thủ công `MANUAL_UPDATE`, nhập liệu `IMPORT`) đều ghi vào `PriceHistory` trong cùng transaction.
- **`PRI-009`:** Giá sàn tính theo biên lợi nhuận gộp trên giá bán: `minimumPrice = ceil1000(cost / (1 - minimumMarginPct))`.

## Thông báo & Cảnh báo (Notifications & Alerts)

- **`NOT-001` – `NOT-004`:** Hộp thư thông báo cô lập theo `(storeId, userId)`; đánh dấu đã đọc chỉ tác động tới thông báo của chính người dùng đó; thông báo cảnh báo cửa hàng chỉ gửi tới `SHOP_OWNER` và `WAREHOUSE_STAFF` của cửa hàng, không gửi cho `ADMIN`.
- **`ALR-001`:** `WAREHOUSE_STAFF` được xem và bấm Xác nhận (`acknowledge`, kèm ghi chú tùy chọn) để báo cáo lên chủ shop; chỉ `SHOP_OWNER` được Đóng (`resolve`) cảnh báo thủ công.
- **`ALR-002`:** Chuyển trạng thái hợp lệ: `OPEN -> ACKNOWLEDGED -> RESOLVED` và `OPEN -> RESOLVED`. Xác nhận cảnh báo đã đóng trả `409`.
- **`ALR-003`:** Cảnh báo hoạt động theo cơ chế kích hoạt cạnh (edge-triggered): tự động đóng khi điều kiện rủi ro hết và mở lại nếu tái phát; cảnh báo do chủ shop tự đóng (`resolvedBy = USER`) sẽ không tự mở lại khi điều kiện cũ vẫn đang tồn tại.

## Bộ máy Ra quyết định (Decision Engine)

- **`DEC-001` & `DEC-002`:** Toàn bộ công thức phân tích tồn kho/giá là logic TypeScript xác định; AI không thay thế công thức hay ngưỡng tính toán.
- **`DEC-003`:** Phân loại 7 loại cảnh báo hiện hành: `LOW_STOCK`, `STOCKOUT`, `OVERSTOCK`, `SLOW_MOVING`, `DEAD_STOCK`, `UNUSUAL_DEMAND` và `PRICE_ANOMALY`.
- **`DEC-004`:** Endpoint `GET` chỉ đọc snapshot (hoặc tính nháp `LIVE` trong RAM khi chưa có snapshot); chỉ ghi DB ở luồng bất đồng bộ sau commit, job chạy đêm hoặc `POST /decision-engine/recalculate`.
- **`DEC-005` – `DEC-009`:** Ước lượng nhu cầu dùng các ngày trọn vẹn trước ngày đánh giá với độ dài lịch sử tối đa 90 ngày; tồn kho an toàn `SS = z · σ · √L`, điểm đặt hàng lại `ROP = max(minStockLevel, ceil(μ · L + SS))`. Khi lịch sử `< minimumHistoryDays`, trạng thái là `INSUFFICIENT_DATA` (giữ nguyên giá `MAINTAIN`, không dự báo cầu, nhưng vẫn áp dụng các kiểm tra thực tế như hết hàng, tồn cao, bán lỗ vốn hoặc hàng chết theo tuổi).
- **`DEC-010` & `DEC-011`:** Màn hình tổng quan và đồng bộ cảnh báo dùng chung chuẩn phân loại rủi ro (`risk-classification.ts`); cấu hình phải thỏa mãn `lowRiskThreshold < highRiskThreshold < criticalRiskThreshold` và `slowMovingDays < deadStockDays`.

## Trợ lý AI (AI Assistant)

- **`AI-001` – `AI-003`:** AI chỉ đọc và giải thích dữ liệu đã được phân quyền sẵn, tuyệt đối không tự ý thay đổi tồn kho, đơn hàng, giá bán hay cảnh báo; không gửi mật khẩu, JWT, thông tin thẻ hay PII không cần thiết sang nhà cung cấp AI.
