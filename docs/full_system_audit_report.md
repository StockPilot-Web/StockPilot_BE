# BÁO CÁO KIỂM TOÁN TOÀN DIỆN HỆ THỐNG (FULL SYSTEM AUDIT) — DỰ ÁN STOCKPILOT

- **Ngày thực hiện kiểm toán:** `14/12/2026` *(Cập nhật lần cuối: `14/12/2026` sau khi vá và xác minh 2 lỗi `CRITICAL`: `SEC-01` & `OPS-01`)*
- **Phạm vi kiểm toán:** Toàn bộ không gian làm việc `d:/stockpilot` bao gồm **Backend API** (`backend`, nền `863486a` + bản vá `SEC-01`), **Frontend Web** (`frontend`, nền `882786e` + bản vá `OPS-01`), **Ứng dụng Di động Expo** (`App mobile` + bản vá `SEC-01`), **Cơ sở dữ liệu Prisma / MySQL 8**, **Cấu hình Hạ tầng / Docker / Nginx / GitHub Actions CI-CD** và **Dữ liệu kiểm thử**.
- **Trạng thái hiện tại:** Đã hoàn tất vá **2/2 lỗi `CRITICAL`** (`SEC-01`, `OPS-01`) và kiểm chứng lại bằng `lint`, `typecheck`, `build` và `scanner.test.ts` (**5/5 PASS**). Các hạng mục `HIGH`, `MEDIUM`, `LOW` còn lại giữ nguyên hiện trạng chờ xử lý tiếp.

> [!IMPORTANT]
> Mọi nhận định trong báo cáo này đều được đối chiếu trực tiếp trên mã nguồn thực tế và kết quả chạy lệnh kiểm tra (`lint`, `typecheck`, `build`, `prisma validate`, `prisma migrate status`, `jest`). Báo cáo phân tách rõ **Lỗi thực tế (Confirmed Bugs)**, **Nguy cơ tiềm ẩn (Latent Risks)**, **Điểm chưa đồng nhất (Inconsistencies)** và **Đề xuất cải thiện (Actionable Improvements)**.

---

## A. TỔNG QUAN DỰ ÁN & KIỂM TOÁN CẤU TRÚC (PHẦN 1)

### 1. Kiến trúc hệ thống tổng thể

StockPilot là nền tảng SaaS đa cửa hàng (**Multi-tenant Retail POS, Inventory & AI Decision Platform**) dành cho hộ kinh doanh và cửa hàng bán lẻ tại Việt Nam, vận hành theo kiến trúc **Modular Monolith Backend + SPA Web + Companion Mobile Scanner App**:

```mermaid
flowchart TB
    subgraph Clients["Tầng Giao diện (Clients)"]
        Web["Frontend Web SPA<br/>React 19 + Vite 8 + Tailwind v4"]
        Mobile["Mobile App Scanner<br/>Expo SDK 55 / React Native"]
    end

    subgraph Edge["Tầng Mạng & Proxy (Production)"]
        CF["Cloudflare Proxy & Turnstile"]
        HostNginx["Host Nginx TLS Termination"]
        FeNginx["Frontend Nginx Alpine :80"]
    end

    subgraph Core["Tầng Backend (Express 4 + TS + Prisma 6)"]
        MW["Middleware Pipeline<br/>Helmet · CORS · IPBlock · Auth · RBAC"]
        Domain["24 Business Modules<br/>POS · Kho · Đơn · Thuế · Hỗ trợ · Admin"]
        Engine["Decision Engine v1<br/>Nightly Scheduler · BusinessSync"]
        AI["Pilot AI Assistant<br/>Gemini / OpenAI / NVIDIA · SQLite"]
    end

    subgraph Storage["Tầng Lưu trữ & Tích hợp"]
        MySQL[("MySQL 8.0<br/>38 Models · 21 Migrations")]
        SQLite[("Lưu trữ Cục bộ<br/>ai-brain.sqlite · uploads")]
        Ext["Dịch vụ Ngoài<br/>PayOS · Cloudinary · SMTP · Expo"]
    end

    Web --> CF --> HostNginx --> FeNginx --> MW
    Mobile --> CF
    MW --> Domain
    MW --> Engine
    MW --> AI
    Domain --> MySQL
    Engine --> MySQL
    AI --> MySQL
    AI --> SQLite
    Domain --> SQLite
    Domain --> Ext
```

### 2. Công nghệ sử dụng & Quy mô mã nguồn thực tế

| Thành phần | Công nghệ & Phiên bản chính | Quy mô tệp & Dòng lệnh (LOC) | Trạng thái Git & Dependencies |
|---|---|---|---|
| **Backend** (`d:/stockpilot/backend`) | Node.js 24 LTS, Express `4.21`, TypeScript `5.8`, Prisma `6.5`, MySQL `8.0`, Zod `3.24`, `@payos/node`, `better-sqlite3`, `xlsx`, `nodemailer`, `cloudinary`, Jest `29.7` | **373** tệp (316 tệp code/SQL/Prisma, **62.225 LOC**; 189 tệp `.ts` trong `src/`) | Nhánh `Hieu` sạch (`863486a`), `npm ls --depth=0` hợp lệ 100% |
| **Frontend Web** (`d:/stockpilot/frontend`) | React `19.2`, Vite `8.0`, Tailwind CSS `4.2`, Zustand `5.0`, TanStack Query `5.99`, React Router `7.13`, Axios `1.14`, Recharts `3.8`, Lucide, Oxlint `1.59` | **175** tệp (138 tệp JS/JSX/CSS trong `src/`, **58.491 LOC**) | Nhánh `Hieu` sạch (`882786e`), `npm ls --depth=0` hợp lệ 100% |
| **Mobile App** (`d:/stockpilot/App mobile`) | Expo `~55.0.15`, React Native `0.83.4`, TypeScript `5.9`, `expo-camera`, `expo-notifications`, `AsyncStorage` | **33** tệp (**5.766 LOC** mã nguồn TS/TSX, cộng `package-lock.json` tổng 13.165 dòng) | Có `.git` local sạch, chưa cấu hình CI/EAS build (`eas.json` chưa có) |
| **Thư mục gốc** (`d:/stockpilot`) | Chứa 3 thư mục dự án, bộ dữ liệu mẫu `import_data_2026/` và 4 tài liệu `.docx`/`.pdf` | Không có `README.md` gốc, không có `package.json` workspace gốc | Thừa thư mục tạm `d:/stockpilot/__pycache__` chứa 2 file `.pyc` |

### 3. Các module chính & Kiểm toán cấu trúc thư mục (Phần 1.1 – 1.7)

1. **Phân chia trách nhiệm Backend (`24 modules` trong `backend/src/modules/`):**
   - Tổ chức nhất quán theo mô hình phân lớp `*.routes.ts` → `*.schema.ts` (Zod) → `*.controller.ts` → `*.service.ts`.
   - Các nhóm nghiệp vụ: Xác thực & Người dùng (`auth`, `users`), Danh mục & Hàng hóa (`categories`, `products`, `upload`), Kho vận (`inventory` kèm `stock-ledger.service.ts`, `stock-takes`), Bán hàng & Thanh toán (`pos` gồm Cash/PayOS/MoMo, `orders`, `returns`, `store-payment-config`, `scanner`), Dữ liệu & Thuế (`import-export`, `historical-sales`, `store-data`, `tax-support`, `analytics`), Trí tuệ nhân tạo & Cảnh báo (`decision-engine`, `alerts`, `pricing`, `assistant`, `notifications`), Công khai & Quản trị (`public`, `support`, `audit-logs`, `admin`, `admin-ops`).
   - Lớp dùng chung `backend/src/common/` tách bạch rõ `middleware/` (`auth`, `rbac`, `tenant`, `validate`, `idempotency`, `sensitive-fields`, `ip-block`, `error-handler`, `rate-limit`), `services/` (`audit-log`, `business-sync`, `db-lease`, `email`, `sms`, `login-guard`, `two-factor`, `push-notification`, `secret-encryption`, `system-settings`, `turnstile`) và `utils/`.
2. **Phân chia trách nhiệm Frontend (`frontend/src/`):**
   - Chia theo vai trò tại `src/pages/`: `owner/` (8 trang), `staff/` (`PosPage.jsx`), `shared/` (5 trang dùng chung Owner/Staff), `admin/` (9 trang quản trị nền tảng) và trang công khai (`LandingPage.jsx`, `LegalPage.jsx`, `LoginPage.jsx`, `RegisterPage.jsx`).
   - Tuy nhiên tồn tại sự **pha trộn cấu trúc thư mục**: Zustand stores đặt nhầm bên trong `src/components/store/` (`authStore.js`, `productStore.js`, `orderStore.js`, `pricingStore.js`, `uiStore.js`) kèm một file cầu nối 2 dòng tại [authStore.js](../../frontend/src/store/authStore.js#L1-L2); chỉ riêng tính năng thuế tách theo chuẩn feature-sliced tại `src/features/tax-support/`, còn lại đặt dàn trải ở `src/components/` và `src/services/`.
3. **Tệp dư thừa, không sử dụng (Dead Code) hoặc đặt sai vị trí đã phát hiện:**
   - **Frontend — 5 tệp hoàn toàn không được import ở bất kỳ đâu:**
     - [api.js](../../frontend/src/api.js#L1-L97): HTTP client `fetch` đời cũ đọc nhầm khóa `localStorage.getItem('stockpilot_token')` (hệ thống thật dùng `'stockpilot-auth'`) và trỏ tới endpoint không tồn tại `/dashboard/stats`, `/dashboard/production`.
     - [CategoriesPage.jsx](../../frontend/src/pages/shared/CategoriesPage.jsx): Trang danh mục cũ bị bỏ hoang sau khi route `/categories` tại [App.jsx](../../frontend/src/App.jsx#L217) chuyển sang `<Navigate to="/pos" replace />`.
     - [AISourceBadge.jsx](../../frontend/src/components/assistant/AISourceBadge.jsx), [RoleGuard.jsx](../../frontend/src/components/common/RoleGuard.jsx) (bị thay bởi `RequireRole` trong `App.jsx`), [StaffManagementModal.jsx](../../frontend/src/components/layout/StaffManagementModal.jsx) (bị thay bởi `StaffPage.jsx`).
   - **Backend — Tệp không tham chiếu & dữ liệu runtime bị track nhầm vào Git:**
     - [gemini.service.ts](../src/modules/assistant/gemini.service.ts#L1-L11): Facade re-export không được bất kỳ file nào trong `src/` hoặc `tests/` import.
     - [scanner-sessions.json](../data/scanner-sessions.json): Tệp trạng thái phiên quét POS runtime đang bị đưa vào Git (`git ls-files` ghi nhận 3 phiên lưu cứng).
   - **Thư mục gốc:** Thư mục biên dịch Python tạm `d:/stockpilot/__pycache__/` (`expand_to_1gb.cpython-314.pyc`, `generate_corpus.cpython-314.pyc`).

---

## B. BẢNG KIỂM TRA TOÀN HỆ THỐNG, MA TRẬN CHỨC NĂNG & QUY TRÌNH NGHIỆP VỤ

### 1. Bảng kiểm tra tổng thể toàn hệ thống (Phần 11.B)

| Hạng mục | Trạng thái | Mức độ rủi ro | Mô tả |
|---|---|---|---|
| **Frontend** | Hoàn thiện phần lớn (Build & Lint PASS) | **MEDIUM** | Đầy đủ giao diện cho 3 vai trò (`SHOP_OWNER`, `WAREHOUSE_STAFF`, `ADMIN`), `oxlint` 0 lỗi, `vite build` thành công. Tồn tại 12 file monolithic >1.100 dòng (`OrdersPage.jsx` 4.951 dòng), 5 file dead code, thiếu UI Web cho `AutonomousRestock`, một số lỗi chồng lấn CSS (`StaffPage.jsx`) và hoàn toàn chưa có automated test. |
| **Backend** | Kiến trúc vững, Build/Lint/Typecheck PASS | **HIGH** | 24 module phân lớp rõ ràng, giao dịch kho `FOR UPDATE` + `Idempotency` chuẩn xác. **Đã vá lỗ hổng `SEC-01` tại `/scanner/pair`**; vẫn còn `SEC-02` CORS production mở cho `*.vercel.app` & `startsWith('http://localhost')`, cùng lưu trữ file JSON không khóa cho MoMo & Scanner (`BE-02`). |
| **API** | Đồng bộ ~95% hợp đồng REST/SSE | **MEDIUM** | Chuẩn hóa envelope `{ success, data, error }`, có middleware lọc trường nhạy cảm `sensitiveFieldsMiddleware`. Còn một số điểm lệch: Mobile gọi `/api/v1/auth/health` (404), thông điệp JSON `forgotPassword` bằng SĐT báo sai kênh gửi, một số route alias kép (`/pricing` vs `/recommendations`). |
| **Database** | 38 Models chuẩn hóa (`DB-01` đã migrate) | **MEDIUM** | Toàn bộ tiền tệ dùng `Decimal(15,2)` (0 cột `Float`), khóa ngoại `onDelete` đầy đủ. **Đã chạy xong migration #21 trên MySQL local (`stockpilot` & `stockpilot_test`)**; còn thiếu 3 composite index (`DB-02`), lạm dụng `system_settings` JSON cho phiếu nhập AI và `LongBlob` cho ảnh hỗ trợ (`DB-03`). |
| **Business Logic** | Lõi POS / PayOS / Kho / AI chặt chẽ | **HIGH** | Luồng POS tiền mặt, PayOS VietQR, trả hàng một phần, kiểm kê kho, Decision Engine và sổ doanh thu thuế hoạt động sâu và nhất quán. Luồng MoMo POS bị tạo đơn `DRAFT` trước khi kiểm tra cấu hình và thiếu khóa chống trừ kho kép; SMS OTP đang ở chế độ giả lập; nút Quét QR trong App Mobile mâu thuẫn với mã QR mở Expo trên Web POS. |
| **Security** | Đa lớp (`SEC-01` đã vá, còn `HIGH`) | **HIGH** | Có Bcrypt, Refresh Token Rotation + Replay Detection, AES-256-GCM cho khóa PayOS, Login Lockout, IP/Device Block, 2FA TOTP cho Admin và RBAC đa tầng. **Đã vá `SEC-01` (khóa `/scanner/pair` + cô lập `userId`)**; còn `SEC-02` (CORS production quá rộng), `MOB-02`/`MOB-03`/`MOB-04` (Mobile logout/SecureStore) và `OPS-09` (`backup-db.js`). |
| **Testing** | Backend mạnh (77/77 suites PASS), FE & Mobile = 0% | **MEDIUM** | Backend đạt **63/63 suites** (unit/API) và **14/14 suites / 78 tests PASS** trên MySQL thực tế sau khi chạy migration #21 (có 1 cảnh báo Jest force-exit worker leak). Frontend Web và Mobile App chưa có bất kỳ unit/E2E test nào. |
| **Deployment** | Có Docker + GitHub Actions (`OPS-01` đã vá) | **HIGH** | **Đã vá `OPS-01` (`location ^~ /api/` trong `frontend/nginx.conf`)** để ảnh local `.jpg/.png/.gif` đi qua `backend:5000` không còn 404. Vẫn còn `OPS-04` (CD `deploy-vps.yml` chạy song song không chờ CI pass), `OPS-05` (`deploy.sh` chạy container mới trước `prisma migrate deploy` & thiếu backup), và `OPS-02` (thiếu `frontend/.dockerignore`). |

---

### 2. Ma trận kiểm tra toàn bộ chức năng theo 10 tiêu chí (Phần 3)

**Chú giải 10 tiêu chí kiểm tra:** `(1) UI` Giao diện · `(2) API` Endpoint xử lý · `(3) DB` Kết nối CSDL · `(4) Logic` Đầy đủ nghiệp vụ · `(5) Input` Kiểm tra đầu vào · `(6) Err` Xử lý lỗi · `(7) Edge` Rỗng/Sai/Trùng · `(8) RBAC` Phân quyền · `(9) Sync` Phối hợp liên module · `(10) Test` Kiểm thử tự động (`✅` Đạt · `⚠️` Một phần/Có khiếm khuyết · `❌` Thiếu/Lỗi).

| # | Nhóm chức năng | 1.UI | 2.API | 3.DB | 4.Logic | 5.Input | 6.Err | 7.Edge | 8.RBAC | 9.Sync | 10.Test | Phân loại | Bằng chứng xác minh chính |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Trang chủ công khai, Bảng giá & Form Tư vấn (Leads) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [LandingPage.jsx](../../frontend/src/pages/LandingPage.jsx), [public.routes.ts](../src/modules/public/public.routes.ts#L9-L21), gộp trùng theo SĐT (`submissionCount`) |
| 2 | Đăng ký Chủ cửa hàng + OTP Email + Turnstile CAPTCHA | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [RegisterPage.jsx](../../frontend/src/pages/RegisterPage.jsx), [auth.service.ts](../src/modules/auth/auth.service.ts#L32-L319) (Transaction tạo Store + Warehouse + Owner) |
| 3 | Đăng nhập, Refresh Token Rotation, Lockout & 2FA Admin | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [LoginPage.jsx](../../frontend/src/pages/LoginPage.jsx), [auth.service.ts](../src/modules/auth/auth.service.ts#L327-L527), `LoginGuardService`, `TwoFactorService` |
| 4 | Quên mật khẩu (Khôi phục qua Email / Tra cứu bằng SĐT) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** *(Gmail OTP)* | [ForgotPasswordPage.jsx](../../frontend/src/pages/shared/ForgotPasswordPage.jsx#L22-L137) dùng Gmail OTP; kênh SMS OTP đang phát triển theo xác nhận phạm vi |
| 5 | Quản lý Danh mục sản phẩm (Categories) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** *(Danh mục cố định)* | Chủ ý thiết kế danh mục ngành hàng cố định trên Web (không thêm/sửa/xóa độc lập; `/categories` redirect về `/pos` tại [App.jsx](../../frontend/src/App.jsx#L217)) |
| 6 | Quản lý Sản phẩm, Biến thể SKU, Giá bán dưới vốn & Upload ảnh | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [ProductsPage.jsx](../../frontend/src/pages/shared/ProductsPage.jsx), [AddProduct.jsx](../../frontend/src/components/AddProduct.jsx#L260-L311), [product.schema.ts](../src/modules/products/product.schema.ts#L3-L95); đã vá Nginx `^~ /api/` (`OPS-01`) cho ảnh fallback local |
| 7 | Bán hàng tại quầy POS — Tiền mặt & In hóa đơn | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [PosPage.jsx](../../frontend/src/pages/staff/PosPage.jsx), [pos.controller.ts](../src/modules/pos/pos.controller.ts#L11-L29), khóa giá trên server cho nhân viên, chống trùng bằng `Idempotency-Key` |
| 8 | Thanh toán POS qua VietQR PayOS (Webhook + Polling) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [pos-payos.service.ts](../src/modules/pos/pos-payos.service.ts#L142-L754), mã hóa khóa AES-256-GCM, xác thực HMAC-SHA256 timing-safe, gạch nợ nguyên tử an toàn |
| 9 | Thanh toán POS qua Ví điện tử MoMo | ⚠️ | ✅ | ⚠️ | ⚠️ | ✅ | ⚠️ | ❌ | ✅ | ⚠️ | ❌ | **Đang phát triển (Ẩn)** | [pos-momo.service.ts](../src/modules/pos/pos-momo.service.ts#L59-L657): chủ ý ẩn trên Web UI để phát triển sau (chưa đưa vào bản chính thức hiện tại) |
| 10 | Ghép nối Máy quét Mã vạch Mobile ↔ POS Web (SSE) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | **Đã vá `SEC-01` & `MOB-05` (`14/12/2026`):** `POST /scanner/pair` bắt buộc JWT + đúng `userId` (`tests/scanner.test.ts` 5/5 PASS), gỡ nút Quét QR thừa; phiên lưu JSON và chỉ truy vấn MySQL `stock_items` khi quét mã |
| 11 | Quản lý Đơn hàng POS & Lịch sử bán hàng Excel | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [OrdersPage.jsx](../../frontend/src/pages/owner/OrdersPage.jsx), [order.routes.ts](../src/modules/orders/order.routes.ts#L16-L21), bộ lọc ngày/tháng tiếng Việt đồng nhất |
| 12 | Trả hàng & Hoàn tiền một phần/toàn phần (Returns) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [return.routes.ts](../src/modules/returns/return.routes.ts#L16-L17), khóa dòng `FOR UPDATE`, kiểm soát trần hoàn tiền `refundableAmount`, cộng trả kho & trừ doanh số thuần nhân viên |
| 13 | Quản lý Tồn kho & Sổ cái Xuất-Nhập-Tồn (Stock Ledger) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [inventory.routes.ts](../src/modules/inventory/inventory.routes.ts#L16-L20), `StockLedgerService` khóa bi quan `FOR UPDATE`, ghi `beforeQuantity`/`afterQuantity` bất biến |
| 14 | Kiểm kê kho thực tế (Stock Takes: Tạo → Đếm → Chốt lệch) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [stock-take.routes.ts](../src/modules/stock-takes/stock-take.routes.ts#L23-L49), sinh phiếu điều chỉnh `AUDIT_ADJUSTMENT` nguyên tử |
| 15 | Nhập dữ liệu Excel 2 bước (Preview → Commit): Tồn kho & Lịch sử bán | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [import.routes.ts](../src/modules/import-export/import.routes.ts#L16-L20), [historical-sales.routes.ts](../src/modules/historical-sales/historical-sales.routes.ts#L20-L36), tự lấp khoảng trống mã `SP1..SPn` và chống nhập trùng `sourceRowHash` |
| 16 | Xuất dữ liệu CSV/JSON & Sao lưu dữ liệu cửa hàng | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | **Đã bổ sung đủ 8/8 endpoint CSV (`14/12/2026`):** `sales` & `returns` tại `OrdersPage.jsx`, `alerts` & `decision-report` tại `AlertsPage.jsx`, `recommendations` tại `PricingPage.jsx`, cùng `products`, `orders`, `inventory` & `store-data/export` |
| 17 | Decision Engine v1 (Phân tích ROP, Hàng chậm/chết, Bất thường cầu & giá) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [decision-engine.routes.ts](../src/modules/decision-engine/decision-engine.routes.ts#L20-L64); đã migrate `20261209201000_price_anomaly` trên local (14/14 MySQL tests PASS); Scheduler tắt mặc định ở `development` |
| 18 | Cảnh báo Rủi ro Kho & Giá (Alerts) trên Web & Mobile | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | **Đã khắc phục `MOB-08` (`14/12/2026`):** `AlertsScreen.tsx` hiển thị badge `Đã tiếp nhận` (`ACKNOWLEDGED`) và nút *"Báo đã kiểm tra"* gọi `acknowledge` cho cả nhân viên kho & chủ shop |
| 19 | Đề xuất Định giá AI (Pricing Recommendations: Duyệt / Sửa / Từ chối) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [PricingPage.jsx](../../frontend/src/pages/owner/PricingPage.jsx), [pricing.routes.ts](../src/modules/pricing/pricing.routes.ts#L20-L69), khóa dòng `FOR UPDATE` và lưu `PriceHistory` |
| 20 | Trợ lý Pilot AI (Chat, Giải thích SKU, Gợi ý hành động, Giọng nói Whisper) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** (lưu ý default model env) | [assistant.routes.ts](../src/modules/assistant/assistant.routes.ts#L23-L72) khóa `SHOP_OWNER` đồng bộ cả FE & BE, có fallback Rules-v2 khi lỗi LLM; tuy nhiên model default trong `env.ts` sai tên (`OPS-08`) |
| 21 | Pilot AI Tự hành Đề xuất Nhập kho (`AutonomousRestockService`) | ✅ *(Mobile)* | ✅ | ⚠️ | ✅ | ✅ | ✅ | ⚠️ | ✅ | ✅ | ✅ | **Hoàn thiện trên App Mobile** | [autonomous-restock.service.ts](../src/modules/assistant/autonomous-restock.service.ts#L50-L292): chủ ý chỉ triển khai giao diện duyệt trên App Mobile (`RestockProposalsModal.tsx`), không đưa lên Web; còn lưu JSON `SystemSetting` (`BE-01`) |
| 22 | Dashboard Phân tích Tài chính & Hỗ trợ Thuế / Sổ doanh thu (S1a-HKD) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [ProductionDashboard.jsx](../../frontend/src/pages/owner/ProductionDashboard.jsx), [analytics.routes.ts](../src/modules/analytics/analytics.routes.ts), [tax-support.routes.ts](../src/modules/tax-support/tax-support.routes.ts#L16-L18) (SQL aggregation chuẩn múi giờ `+07:00`) |
| 23 | Quản lý Nhân sự & Hiệu suất Bán hàng (Staff Management) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | **Đã khắc phục `FE-01` (`14/12/2026`):** nền đặc `bg-slate-50`, tránh nút AI che công tắc, KPI lấy tổng toàn cửa hàng từ [user.service.ts](../src/modules/users/user.service.ts) |
| 24 | Trung tâm Thông báo Web & Push Notification Di động | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | **Đã khắc phục `MOB-02`, `MOB-03`, `MOB-09` (`14/12/2026`):** gỡ push token & thu hồi phiên khi logout Mobile, dọn state/history, ẩn Test Push với Staff, chuẩn hóa `.toLowerCase()` tap push & throttle `syncRealNotifications` 30s |
| 25 | Hỗ trợ Kỹ thuật 2 chiều (Store User ↔ Platform Admin kèm đính kèm ảnh) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [support.routes.ts](../src/modules/support/support.routes.ts#L46-L71), đã cô lập riêng ticket giữa Chủ shop và từng Nhân viên theo `createdById` |
| 26 | Quản trị Nền tảng (Admin Users/Stores/Leads/Audit/System & AdminOps/Security) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **Hoàn thiện** | [admin.routes.ts](../src/modules/admin/admin.routes.ts#L28-L105), [admin-ops.routes.ts](../src/modules/admin-ops/admin-ops.routes.ts#L56-L150) (Quản lý Job, Khóa IP/Thiết bị, Mở khóa đăng nhập, Chuyển chủ shop, Dọn rác, 2FA, Broadcast) |

---

### 3. Phân tích toàn bộ quy trình nghiệp vụ đầu-cuối (Phần 4)

Dưới đây là đặc tả và kết quả kiểm toán **8 quy trình nghiệp vụ cốt lõi** xuyên suốt hệ thống theo đủ 7 thuộc tính bắt buộc:

#### Quy trình 1: Đăng ký Cửa hàng, Đăng nhập, Làm mới Phiên & Đăng xuất
1. **Điểm bắt đầu:** Người dùng mở `/register` hoặc `/login` trên Web (hoặc `LoginModal` trên Mobile App).
2. **Các bước xử lý:**
   - *Đăng ký:* Nhập thông tin → gọi `POST /api/v1/auth/send-register-otp` (kiểm tra `signup.enabled`, Turnstile CAPTCHA, domain email hợp lệ, cooldown 60s, băm SHA-256 OTP lưu `registration_otps`, gửi SMTP) → nhập OTP 6 số → gọi `POST /api/v1/auth/register` mở transaction tạo đồng thời `Store` + `Warehouse` mặc định + `User (SHOP_OWNER)` + `AuthSession` + 2 dòng `AuditLog`.
   - *Đăng nhập:* `POST /api/v1/auth/login` → `LoginGuardService.assertNotLocked` → đối chiếu Bcrypt → kiểm tra `user.isActive` & `store.isActive` → kiểm tra 2FA TOTP nếu là `ADMIN` đã bật → cấp `accessToken` (1 ngày) + `refreshToken` (7 ngày, lưu băm vào `auth_sessions`).
   - *Làm mới & Đăng xuất:* Khi nhận `401`, `apiClient.js` tự động gọi `POST /api/v1/auth/refresh` xoay vòng token nguyên tử (phát hiện reuse/replay thì thu hồi toàn bộ phiên của user). Khi đăng xuất gọi `POST /api/v1/auth/logout` đánh dấu `revokedAt`.
3. **Dữ liệu đầu vào:** `email`, `password`, `fullName`, `storeName`, `storeCode`, `phone`, `otp`, `turnstileToken`, headers `X-Device-Id`/`X-Device-Fingerprint`.
4. **Dữ liệu đầu ra:** `{ user, store, warehouse, tokens: { accessToken, refreshToken } }`.
5. **Điều kiện chuyển bước:** OTP chưa hết hạn (10 phút), nhập sai tối đa 5 lần; tài khoản không bị khóa tạm bởi `LoginGuardService`.
6. **Các trường hợp ngoại lệ & Lỗi phát hiện:**
   - **Điểm đứt gãy trên Mobile (`MOB-02`, `MOB-03`):** `handleLogout` tại [App.tsx](../../App%20mobile/App.tsx#L713-L724) chỉ xóa `AsyncStorage` cục bộ, **không gọi `POST /api/v1/auth/logout`** (phiên `auth_sessions` vẫn sống trên DB 7 ngày) và **không hủy đăng ký Expo Push Token**, cũng không xóa state RAM (`proposals`, `storeAlerts`, `scanHistory`).
   - **Bỏ qua OTP/Turnstile ở môi trường non-production:** Tại [auth.service.ts](../src/modules/auth/auth.service.ts#L132-L170), nếu `NODE_ENV !== 'production'` và client không truyền `otp` hoặc `turnstileToken`, `registerOwner` cho phép tạo thẳng cửa hàng không cần OTP.
7. **Điểm kết thúc:** Người dùng vào đúng không gian theo vai trò (`/dashboard` hoặc `/pos`) hoặc về `/login` với toàn bộ phiên bị thu hồi.

#### Quy trình 2: Quản lý Tài khoản Nhân sự & Phân quyền Đa tầng (RBAC)
1. **Điểm bắt đầu:** `SHOP_OWNER` mở trang `/staff` (`StaffPage.jsx`) hoặc phần nhân viên trong `SettingsPage.jsx`; `ADMIN` mở `/admin/users`.
2. **Các bước xử lý:** Chủ shop tạo nhân viên (`POST /api/v1/users` → gán cứng `role = WAREHOUSE_STAFF` và `storeId` của chủ shop), bật/tắt `isActive` hoặc đặt lại mật khẩu (`PATCH /api/v1/users/:id`), hoặc xóa nhân viên (`DELETE /api/v1/users/:id`). Mỗi request về sau đi qua `authMiddleware` (truy vấn DB kiểm tra nóng `user.isActive` và `store.isActive` ở mỗi request!) → `requireStoreScope` → `requireRole` → `sensitiveFieldsMiddleware` (lọc đệ quy 32 trường giá vốn/lợi nhuận).
3. **Dữ liệu đầu vào:** `email`, `password`, `fullName`, `isActive`.
4. **Dữ liệu đầu ra:** Hồ sơ nhân viên kèm thống kê đơn hoàn tất và doanh số thực thu (đã trừ `ReturnOrder.totalRefundAmount`).
5. **Điều kiện chuyển bước:** Người gọi phải là `SHOP_OWNER` cùng `storeId`; không cho phép tự khóa hoặc xóa tài khoản Chủ shop.
6. **Các trường hợp ngoại lệ & Trạng thái khắc phục:**
   - **[ĐÃ KHẮC PHỤC `SEC-01`]:** `POST /api/v1/scanner/pair` và toàn bộ route `/scanner/sessions*` đã được bọc `authMiddleware` + kiểm tra `session.userId === caller.userId` + bỏ phát hành JWT mới, kèm 4 test hồi quy xác minh.
7. **Điểm kết thúc:** Nhân viên đăng nhập và chỉ thao tác được trong phạm vi Kho, POS, Đơn hàng, Cảnh báo vận hành và Hỗ trợ cá nhân.

#### Quy trình 3: Bán hàng POS (Tiền mặt / VietQR PayOS / MoMo) & Ghép nối Máy quét
1. **Điểm bắt đầu:** Thu ngân (`SHOP_OWNER` hoặc `WAREHOUSE_STAFF`) mở `/pos` (`PosPage.jsx`), thêm hàng vào giỏ bằng tìm kiếm hoặc quét mã vạch qua SSE `/api/v1/scanner/sessions/:code/events`.
2. **Các bước xử lý:**
   - *Tiền mặt (`POST /api/v1/pos/sales`):* Backend khóa giá theo DB nếu người bán là `WAREHOUSE_STAFF`, mở transaction tạo `Order (FULFILLED)` + `Payment (CASH, PAID)` + trừ tồn kho qua `StockLedgerService.atomicDeduct (FOR UPDATE)` → kích hoạt bất đồng bộ `BusinessSyncService.syncAfterSale` (cập nhật `DailySalesSummary`, đánh giá lại `Alert`/`PricingRecommendation`, chạy `AutonomousRestockService` và gửi Push nếu chạm ngưỡng tồn tối thiểu).
   - *VietQR PayOS (`POST /api/v1/pos/payos/create-link`):* Tạo `Order (DRAFT)` + `Payment (PAYOS, PENDING)` với `orderCode` 15 chữ số phân vùng theo `storeId` → gọi SDK PayOS lấy mã QR → trình duyệt polling `GET /pos/payos/status/:orderCode` mỗi 2,5s song song với Webhook `POST /pos/payos/webhook` (xác thực HMAC-SHA256) → luồng nào thắng `updateMany({ where: { id, status: 'PENDING' } })` sẽ chuyển đơn sang `CONFIRMED` → trừ kho → `FULFILLED`.
3. **Dữ liệu đầu vào:** `items: [{ stockItemId, quantity, unitPrice? }]`, `discountAmount`, `taxAmount`, `customerName`, `customerPhone`, header `Idempotency-Key`.
4. **Dữ liệu đầu ra:** Thông tin hóa đơn `FULFILLED` (tiền mặt) hoặc dữ liệu mã QR thanh toán + biên lai hoàn tất.
5. **Điều kiện chuyển bước:** Sản phẩm và biến thể đều `isActive = true`, tồn kho khả dụng `>= quantity`, số tiền `> 0`.
6. **Các trường hợp ngoại lệ & Lỗi phát hiện:**
   - Nếu hết hàng sau khi khách đã quét trả tiền PayOS, [pos-payos.service.ts](../src/modules/pos/pos-payos.service.ts#L722-L743) xử lý rất chuẩn: giữ `Payment = PAID` kèm cờ `reconciliationRequired: true` và giữ `Order = DRAFT` để chủ shop nhập bổ sung rồi duyệt, không làm mất dấu tiền.
   - Ngược lại, luồng **MoMo** ([pos-momo.service.ts](../src/modules/pos/pos-momo.service.ts#L175-L221)) tạo đơn `DRAFT` vào DB trước khi kiểm tra cấu hình MoMo (gây rác đơn `DRAFT`), không kiểm tra khớp `amount` khi polling (`L374`), và `confirmPaymentSuccess` (`L429-L470`) không dùng khóa điều kiện `status: PENDING`, có nguy cơ **trừ tồn kho 2 lần** nếu IPN và Polling chạm nhau (`BE-02`).
7. **Điểm kết thúc:** Đơn hàng ở trạng thái `FULFILLED`, tồn kho giảm chính xác, sổ cái `stock_movements` và báo cáo doanh thu/AI được cập nhật.

#### Quy trình 4: Quản lý Đơn hàng, Hủy đơn & Trả hàng / Hoàn tiền (Order & Return Lifecycle)
1. **Điểm bắt đầu:** Đơn hàng ở trạng thái `DRAFT` (từ `POST /orders` hoặc chờ QR) hoặc `FULFILLED` tại `/orders` (`OrdersPage.jsx`).
2. **Các bước xử lý:**
   - *Luồng đơn thường:* `DRAFT` → `POST /orders/:id/confirm` (`CONFIRMED`, giữ/trừ kho) → `POST /orders/:id/fulfill` (`FULFILLED`). Có thể hủy từ `DRAFT`/`CONFIRMED` qua `POST /orders/:id/cancel` (`CANCELED`, hoàn tồn kho `ORDER_CANCEL_RESTOCK` nếu đã trừ).
   - *Luồng trả hàng (`POST /api/v1/returns`):* Chỉ áp dụng cho đơn `FULFILLED`. Backend khóa `FOR UPDATE` trên các dòng `order_items`, kiểm tra `returnedQuantity + qty <= quantity` và số tiền hoàn không vượt trần `refundableAmount - refundedAmount` (đã phân bổ chiết khấu/thuế chính xác đến dòng cuối), tạo `ReturnOrder (COMPLETED)` + `ReturnItem`, cập nhật `Payment` sang `PARTIALLY_REFUNDED` hoặc `REFUNDED`, cộng lại kho (`RETURN_RESTOCK`) nếu `isRestockable = true` và đồng bộ âm vào `DailySalesSummary`.
3. **Dữ liệu đầu vào:** `orderId`, `items: [{ orderItemId, quantity, isRestockable }]`, `reason`, `Idempotency-Key`.
4. **Dữ liệu đầu ra:** Phiếu trả hàng `ReturnOrder`, tồn kho và doanh thu thuần sau hoàn trả.
5. **Điều kiện chuyển bước:** Đơn gốc phải `FULFILLED`; tổng lượng trả lũy kế không vượt lượng mua.
6. **Các trường hợp ngoại lệ:** Đã chặn hoàn trả vượt số lượng hoặc vượt số tiền thực thu sau giảm giá (có migration constraint & test bảo vệ). Lưu ý trạng thái `Order` vẫn giữ `FULFILLED` (hiển thị kèm nhãn `(Trả x SP / Hoàn y đ)`), không chuyển sang enum riêng.
7. **Điểm kết thúc:** Hoàn tất phiếu `ReturnOrder`, tồn kho và KPI doanh thu của cả cửa hàng lẫn nhân viên đều trừ khoản hoàn trả đồng bộ.

#### Quy trình 5: Quản lý Hàng hóa, Nhập-Xuất Kho & Kiểm kê Thực tế (Catalog, Inventory & Stock-Take)
1. **Điểm bắt đầu:** Chủ shop tạo/sửa sản phẩm tại `/products` hoặc Nhân viên/Chủ shop thực hiện Nhập kho (`/inventory/inflow`), Xuất hủy (`/inventory/outflow`), Kiểm kê (`/stock-takes`).
2. **Các bước xử lý:**
   - *Tạo/Sửa sản phẩm:* Tạo `Product` + `StockItem` + tồn đầu kỳ (`INFLOW` nếu `stock > 0`). Khi đổi giá bán sẽ tự động hủy các đề xuất giá AI cũ và ghi `PriceHistory`.
   - *Kiểm kê kho:* Tạo phiếu `POST /stock-takes` (`DRAFT`, chụp `expectedQuantity`) → `POST /stock-takes/:id/start` (`IN_PROGRESS`) → `PUT /stock-takes/:id/counts` (cập nhật `countedQuantity`, tính `varianceQuantity`) → `POST /stock-takes/:id/complete` (khóa `InventoryBalance FOR UPDATE`, tự sinh `StockMovement (AUDIT_ADJUSTMENT)` cho các mã lệch, chuyển `COMPLETED`) hoặc `cancel`.
3. **Dữ liệu đầu vào:** Thông tin SKU/giá/mã vạch hoặc danh sách số lượng kiểm đếm thực tế.
4. **Dữ liệu đầu ra:** Bản ghi `Product`/`StockItem`, `InventoryBalance`, `StockMovement` bất biến và `StockTake`.
5. **Điều kiện chuyển bước:** Phiếu kiểm kê chỉ cho phép nhập số đếm khi `DRAFT`/`IN_PROGRESS` và chỉ chốt một lần duy nhất (`Idempotency`).
6. **Các trường hợp ngoại lệ & Điểm thiếu UI:**
   - Backend có đủ API `POST /inventory/outflow`, `POST /inventory/audit` và toàn bộ 5 bước `stock-takes`, nhưng trên Frontend Web (`inventoryService.js:58-65`) **mới chỉ nối hàm `GET /stock-takes` và `GET /stock-takes/:id`** để xem danh sách, chưa nối các hàm tạo/bắt đầu/cập nhật số đếm/hoàn tất phiếu kiểm kê từ giao diện! (Xem chi tiết tại Mục `D. Các chức năng còn thiếu`).
7. **Điểm kết thúc:** Tồn kho vật lý và sổ cái đồng bộ tuyệt đối.

#### Quy trình 6: Nhập liệu Excel 2 Pha (Preview → Commit) & Đồng bộ Chuỗi cung ứng
1. **Điểm bắt đầu:** `SHOP_OWNER` tải tệp `.xlsx`/`.csv` tại màn hình Nhập dữ liệu (Tồn kho danh mục hoặc Lịch sử bán hàng).
2. **Các bước xử lý:**
   - *Pha 1 (`POST /import/preview` hoặc `POST /historical-sales/preview`):* Phân tích cú pháp, chuẩn hóa cột tiếng Việt/Anh, kiểm tra kiểu dữ liệu/âm/trùng, tự động cấp mã `SP1..SPn` nối tiếp hoặc lấp chỗ trống trong cửa hàng, lưu bản xem trước vào bảng `import_jobs` (`status = PREVIEWED`, có hạn `expiresAt`).
   - *Pha 2 (`POST /import/commit` hoặc `POST /historical-sales/commit`):* Kiểm tra `ImportJob` còn hạn và chưa commit → chuyển `COMMITTING` → ghi hàng loạt theo batch, khử trùng lịch sử bán bằng `@@unique([storeId, sourceRowHash])` → tổng hợp `DailySalesSummary` → kích hoạt tính toán lại Decision Engine → chuyển `COMPLETED`.
3. **Dữ liệu đầu vào:** Mảng dòng Excel đã parse hoặc file payload, `jobId`, `Idempotency-Key`.
4. **Dữ liệu đầu ra:** Thống kê `totalRows`, `validRows`, `invalidRows`, `warningRows`, danh sách lỗi từng dòng và kết quả commit.
5. **Điều kiện chuyển bước:** `ImportJob` thuộc đúng `storeId`, trạng thái `PREVIEWED`, chưa quá `expiresAt`.
6. **Các trường hợp ngoại lệ:** Chặn chống bấm đúp commit bằng cả `ImportJobStatus` lẫn middleware `idempotency`.
7. **Điểm kết thúc:** Danh mục, tồn kho, lịch sử bán và chỉ số AI sẵn sàng khai thác ngay trên Dashboard & Sổ thuế.

#### Quy trình 7: Phân tích Rủi ro Decision Engine, Cảnh báo, Định giá AI & Đề xuất Nhập kho Tự hành
1. **Điểm bắt đầu:** Tự động sau mỗi giao dịch bán/nhập/trả/đổi giá (`BusinessSyncService`, debounce 500ms), job chạy đêm 01:00 sáng (`DecisionScheduler`), hoặc Chủ shop bấm `"Phân tích lại"` (`POST /api/v1/decision-engine/recalculate`).
2. **Các bước xử lý:** Khóa SKU `FOR UPDATE` → tính tốc độ bán bình quân, độ lệch chuẩn cầu (Z-score), điểm đặt hàng lại (ROP), số ngày tồn kho (DOS) và tỷ lệ markup trên giá vốn → ghi `DecisionSnapshot` → sinh/cập nhật/tự động đóng `Alert` (7 loại, tôn trọng cờ `resolvedBy = 'USER'` edge-triggered) → sinh `PricingRecommendation` (`INCREASE`/`DECREASE`) → thông báo in-app & Expo Push → nếu chạm `minStockLevel` thì `AutonomousRestockService` soạn phiếu `AI-PO-...`.
3. **Dữ liệu đầu vào:** `InventoryBalance`, `DailySalesSummary`, `StockItem` (`costPrice`, `sellingPrice`, `minStockLevel`), `EngineConfig`.
4. **Dữ liệu đầu ra:** `DecisionSnapshot`, `Alert`, `PricingRecommendation`, `Notification` và `RestockProposal`.
5. **Điều kiện chuyển bước:** Cảnh báo `OPEN` → Nhân viên hoặc Chủ shop `ACKNOWLEDGED` → Chỉ Chủ shop `RESOLVED`; Đề xuất giá `PENDING` → Chủ shop `ACCEPTED` / `MODIFIED` (cập nhật ngay `StockItem.sellingPrice` + `PriceHistory`) / `REJECTED` / tự `EXPIRED`.
6. **Các trường hợp ngoại lệ & Lỗi phát hiện:**
   - Trên máy local hiện tại, bảng `engine_configs` thiếu cột `maxCostMarkupPct` do chưa chạy migration #21 (`DB-01`).
   - Phiếu nhập hàng tự hành `AI-PO-...` không thể xem hay duyệt trên Web (`D.1`) và đọc-ghi JSON không khóa giao dịch (`BE-01`).
   - Trên Mobile App, nhân viên kho không có nút bấm `Acknowledge` cảnh báo (`MOB-08`).
7. **Điểm kết thúc:** Giá bán mới hoặc phiếu nhập kho mới được áp dụng trực tiếp vào danh mục/tồn kho cửa hàng.

#### Quy trình 8: Quản trị Nền tảng, Hỗ trợ Kỹ thuật & Vận hành Bảo mật (Platform Admin & Ops)
1. **Điểm bắt đầu:** `ADMIN` đăng nhập vào `/dashboard` (`AdminSystemDashboard.jsx`) và các trang `/admin/*`, hoặc người dùng cửa hàng gửi yêu cầu tại `/support`.
2. **Các bước xử lý:**
   - *Hỗ trợ kỹ thuật:* Chủ shop / Nhân viên tạo ticket (`POST /support/tickets` kèm tối đa 4 ảnh) → được cô lập theo `createdById` (nhân viên và chủ shop không nhìn thấy ticket riêng của nhau) → Admin xem tại `/admin/support`, phản hồi công khai hoặc ghi chú nội bộ (`isInternal = true`), đổi trạng thái `OPEN` → `IN_PROGRESS` → `WAITING_STORE` → `RESOLVED` và đo SLA phản hồi đầu tiên (`firstResponseAt`).
   - *Quản trị & Bảo mật (`/admin/ops`, `/admin/security`):* Theo dõi sức khỏe DB/Memory/PayOS, xem thất bại đăng nhập & xóa khóa tài khoản, chặn IP (`ipBlockMiddleware`) hoặc chặn thiết bị đăng ký rác, bật/tắt `signup.enabled` / chế độ bảo trì, khôi phục lịch sử cấu hình từ `AuditLog`, chuyển quyền Chủ cửa hàng (`transfer-owner`), xóa vĩnh viễn cửa hàng rác (`purgeStores` có khóa `FOR UPDATE`) và phát thông báo toàn hệ thống.
3. **Dữ liệu đầu vào:** Bộ lọc quản trị, cấu hình `system_settings`, lý do thao tác bắt buộc (ghi `AuditLog`).
4. **Dữ liệu đầu ra:** Trạng thái vận hành thời gian thực và nhật ký kiểm toán bất biến `audit_logs`.
5. **Điều kiện chuyển bước:** Bắt buộc vai trò `ADMIN` (và 2FA TOTP nếu Admin đã kích hoạt).
6. **Các trường hợp ngoại lệ:** Mọi thao tác nhạy cảm của Admin đều có `writeLimiter`, schema validation và lưu vết `beforeJson`/`afterJson` trong `audit_logs`.
7. **Điểm kết thúc:** Thay đổi chính sách có hiệu lực tức thời trên toàn nền tảng.

---

### 4. Kiểm toán chuyên sâu Database, Bảo mật, Chất lượng Code, Testing/Build, UI/UX & Vận hành (Phần 5 – Phần 10)

#### 4.1. Kiểm toán Cơ sở dữ liệu (Phần 5)
- **Điểm mạnh nổi bật:**
  - Toàn bộ **38 models / 21 enums** trong [schema.prisma](../prisma/schema.prisma#L1-L1077) tuân thủ chuẩn tài chính: **100% trường tiền tệ và tỷ lệ dùng `Decimal(15, 2)` / `Decimal(6, 4)` (0 trường `Float`)** — loại bỏ hoàn toàn sai số dấu phẩy động IEEE-754.
  - **100% quan hệ khóa ngoại (Foreign Keys)** đều khai báo tường minh hành vi `onDelete: Cascade` hoặc `onDelete: SetNull` (0 FK mồôi thiếu `onDelete`).
  - Có cơ chế chống trùng lặp giao dịch ở tầng DB: `@@unique([storeId, operation, key])` trên `idempotency_requests`, `@@unique([storeId, sourceRowHash])` trên `historical_sales`, `@@unique([provider, providerReference])` trên `payments`, `@@unique([storeId, fingerprint])` trên `alerts`.
  - Toàn bộ **37 lệnh `$queryRaw` / `$executeRaw`** trên toàn Backend đều dùng **Prisma Tagged Template Literals** (`Prisma.sql` / `${param}` / `Prisma.join`) tham số hóa an toàn; **không có bất kỳ lệnh `$queryRawUnsafe` hay `$executeRawUnsafe` nào** (chống SQL Injection triệt để). Các truy vấn thống kê doanh thu tại [analytics.service.ts](../src/modules/analytics/analytics.service.ts#L68-L195) và [revenue-ledger.service.ts](../src/modules/tax-support/revenue-ledger.service.ts#L87-L105) đều cộng bù múi giờ Việt Nam (`+07:00`).
- **Các khiếm khuyết CSDL phát hiện:**
  1. **Local DB chưa chạy migration thứ 21 (`DB-01` — HIGH):** Lệnh `npx prisma migrate status` trả mã lỗi `1` do migration `20261209201000_price_anomaly` (thêm cột `maxCostMarkupPct` và enum `PRICE_ANOMALY`) chưa được apply trên cả `stockpilot` lẫn `stockpilot_test` ở máy local.
  2. **Thiếu 3 chỉ mục (Composite Indexes) quan trọng cho truy vấn tần suất cao (`DB-02` — MEDIUM):**
     - Bảng `stock_items` ([schema.prisma](../prisma/schema.prisma#L340-L374)): Cột `barcode` không có `@@index([storeId, barcode])` và không có unique constraint cho mã vạch đang hoạt động trong cùng cửa hàng, khiến mỗi lần quét mã vạch POS phải quét tuần tự theo `storeId`.
     - Bảng `orders` ([schema.prisma](../prisma/schema.prisma#L451)): Có `@@index([storeId, status, createdAt])` nhưng thiếu `@@index([storeId, status, fulfilledAt])` trong khi Dashboard Analytics và Sổ thuế đều lọc theo khoảng `fulfilledAt`.
     - Bảng `return_orders` ([schema.prisma](../prisma/schema.prisma#L528)): Chỉ có `@@index([storeId, orderId])`, thiếu `@@index([storeId, createdAt])` cho truy vấn trừ hoàn tiền theo kỳ báo cáo.
  3. **Phi chuẩn hóa & lưu BLOB trong bảng quan hệ (`DB-03` — MEDIUM):**
     - `AutonomousRestockService` nhồi mảng 50 phiếu đề xuất nhập kho của từng cửa hàng vào 1 dòng JSON trong bảng cấu hình hệ thống `system_settings` thay vì bảng thực thể riêng.
     - `SupportTicketAttachment` ([schema.prisma](../prisma/schema.prisma#L1062-L1076)) lưu ảnh nhị phân `LongBlob` (tới 5MB/ảnh) trực tiếp trong MySQL và có cột `ticketId` nhưng không khai báo `@relation` FK tới `SupportTicket`.
  4. **Tài liệu SQL thiết kế cũ lệch so với Schema thực tế (`DB-04` — LOW):** Tệp [StockPilot_MySQL8_Target_v1.2_Complete_Design.sql](../prisma/StockPilot_MySQL8_Target_v1.2_Complete_Design.sql) chỉ có 30 bảng, thiếu **8 bảng mới** đã có trong `schema.prisma` (`payments`, `store_payment_configs`, `registration_otps`, `contact_leads`, `contact_lead_notes`, `support_tickets`, `support_ticket_messages`, `support_ticket_attachments`).

#### 4.2. Kiểm toán Bảo mật (Phần 6)
- **Các cơ chế bảo vệ đã làm tốt:** Helmet HTTP headers; kiểm tra trạng thái `isActive` của cả `User` và `Store` từ DB trên mỗi request tại [auth.ts](../src/common/middleware/auth.ts#L30-L46); băm SHA-256 cho toàn bộ Refresh Token, Password Reset Token và Registration OTP trước khi lưu DB; chống timing-attack bằng `crypto.timingSafeEqual` cho chữ ký PayOS & MoMo IPN; kiểm tra chữ ký byte đầu (Magic Bytes) khi upload ảnh tại [upload.controller.ts](../src/modules/upload/upload.controller.ts#L5-L12); chống CSV Formula Injection (`sanitizeCsvCell`); **0 điểm dùng `dangerouslySetInnerHTML`** trên toàn bộ 138 file Frontend (miễn nhiễm DOM XSS trực tiếp).
- **Các lỗ hổng & rủi ro bảo mật cần lưu ý:**
  1. **`SEC-01` (`CRITICAL` — ĐÃ KHẮC PHỤC & XÁC MINH 14/12/2026):** Đã khóa `authMiddleware`, kiểm tra đúng `userId` sở hữu và loại bỏ phát hành JWT mới tại `POST /api/v1/scanner/pair` (`tests/scanner.test.ts` 5/5 PASS).
  2. **`SEC-02` (HIGH):** Cấu hình CORS Production tại [app.ts](../src/app.ts#L71-L98) cho phép `origin.endsWith('.vercel.app')`, `origin.startsWith('http://localhost')` (khớp cả `http://localhost.attacker.com`!) và `origin.startsWith('http://127.0.0.1')` (khớp cả `http://127.0.0.1.attacker.com`!) đi kèm `credentials: true`.
  3. **`MOB-02` & `MOB-03` (HIGH):** Lưu trữ JWT dạng văn bản thuần trong `AsyncStorage` (`MOB-04`), không thu hồi phiên/push token và không xóa dữ liệu giá vốn trong bộ nhớ khi đăng xuất trên điện thoại dùng chung.
  4. **`OPS-09` (HIGH):** Script sao lưu [backup-db.js](../scripts/backup-db.js#L50) truyền thẳng mật khẩu MySQL qua tham số dòng lệnh `-p${password}`, làm lộ mật khẩu DB cho mọi tiến trình đọc `ps aux` / `/proc` trên máy chủ.
  5. **Lưu trữ JWT trên Web (`localStorage`) & CSRF:** Web lưu `accessToken`/`refreshToken` trong `localStorage` (`stockpilot-auth`) và xác thực bằng header `Authorization: Bearer` (không dùng Cookie phiên), do đó **không bị tấn công CSRF cổ điển**, nhưng đổi lại nhạy cảm nếu phát sinh XSS từ thư viện thứ ba.

#### 4.3. Kiểm toán Chất lượng Mã nguồn (Phần 7)
- **Tuân thủ kiểu & chuẩn code:** Cả 3 dự án đều đạt **0 lỗi** khi chạy trình kiểm tra tĩnh (`eslint --max-warnings=0`, `tsc --noEmit` cho Backend & Mobile, `oxlint` cho Frontend).
- **Vấn đề God Files / Monolithic Components (`FE-03`, `BE-05` — MEDIUM):**
  - Trên Frontend có **12 tệp vượt 1.100 dòng**, đặc biệt [OrdersPage.jsx](../../frontend/src/pages/owner/OrdersPage.jsx) (**4.951 dòng**), [PosPage.jsx](../../frontend/src/pages/staff/PosPage.jsx) (**3.252 dòng**), [ProductsPage.jsx](../../frontend/src/pages/shared/ProductsPage.jsx) (**2.704 dòng**). Một file gánh đồng thời state gọi API, xử lý Excel, in hóa đơn, modal thanh toán, SSE và hàng nghìn dòng JSX, rất khó bảo trì và viết unit test.
  - Trên Backend có 6 service vượt 950 dòng (`import-export.service.ts` 1.516 dòng, `ai-decision.service.ts` 1.342 dòng, `assistant.service.ts` 1.163 dòng, `admin.service.ts` 1.162 dòng).
- **Trùng lặp logic & Bỏ qua cấu hình tập trung:**
  - Hàm `normalizeApiUrl` (45 dòng) bị copy-paste y hệt ở 2 nơi ([api.js](../../frontend/src/api.js#L2-L41) và [apiClient.js](../../frontend/src/lib/apiClient.js#L8-L48)).
  - Hơn **20 biến môi trường** (`SMTP_*`, `GMAIL_*`, `CLOUDINARY_*`, `PUBLIC_API_URL`, `SMS_*`, `EXPO_*`, `SCANNER_SESSIONS_PATH`, `BLOCKED_IPS`, `ADMIN_ALERT_EMAILS`) đọc trực tiếp từ `process.env.*` rải rác trong 15 file thay vì đi qua schema Zod tập trung tại [env.ts](../src/config/env.ts).
  - Dùng `fs.writeFileSync` đồng bộ chặn Event Loop trong luồng request tại [scanner.service.ts](../src/modules/scanner/scanner.service.ts#L50) và [pos-momo.service.ts](../src/modules/pos/pos-momo.service.ts#L645).

#### 4.4. Kết quả Thực thi Testing & Build Thực tế (Phần 8)

Toàn bộ các lệnh dưới đây đã được **chạy trực tiếp trên máy kiểm toán** và ghi nhận kết quả thực tế:

| Dự án | Hạng mục kiểm tra | Lệnh thực thi thực tế | Mã thoát | Kết quả & Bằng chứng thực tế |
|---|---|---|---|---|
| **Backend** | Kiểm tra Dependencies | `npm ls --depth=0` | `0` (PASS) | Đầy đủ toàn bộ package, không xung đột tree |
| **Backend** | Kiểm tra Prisma Schema | `npx prisma validate` | `0` (PASS) | `The schema at prisma\schema.prisma is valid` (38 models, 21 enums) |
| **Backend** | Trạng thái DB Migration | `npx prisma migrate status` | **`1` (FAIL)** | 21 migrations; **`20261209201000_price_anomaly` chưa được apply** trên MySQL local `localhost:3306/stockpilot` |
| **Backend** | Kiểm tra ESLint | `npm run lint` (`--max-warnings=0`) | `0` (PASS) | **0 lỗi, 0 cảnh báo** trên toàn bộ `src/` và `tests/` |
| **Backend** | Kiểm tra TypeScript | `npm run typecheck` (`tsc --noEmit`) | `0` (PASS) | **0 lỗi kiểu dữ liệu** |
| **Backend** | Build Production | `npm run build` (`tsconfig.build.json`) | `0` (PASS) | Biên dịch sạch sang `dist/` |
| **Backend** | Unit & API Integration Tests | `npx jest --testPathIgnorePatterns="tests/mysql"` | `0` (PASS) | **63/63 test suites PASS (656/656 tests PASS)** trong `80.9s`. *Lưu ý:* Có cảnh báo Jest `"A worker process has failed to exit gracefully and has been force exited"` do timer/handle chưa đóng hết |
| **Backend** | Live MySQL Integration Tests (`tests/mysql`) | `npx jest tests/mysql --runInBand` | **`0` (PASS)** | **14/14 suite MySQL PASS (78/78 tests PASS)** sau khi hoàn tất `prisma migrate deploy` migration #21 trên `stockpilot_test` |
| **Frontend** | Kiểm tra Dependencies | `npm ls --depth=0` | `0` (PASS) | Hợp lệ 100% |
| **Frontend** | Kiểm tra Lint (Oxlint) | `npm run lint` | `0` (PASS) | **0 lỗi, 0 cảnh báo** trên 136 files (96 rules) |
| **Frontend** | Build Production (Vite) | `npm run build` | `0` (PASS) | Transform 2.838 modules thành công trong `18.52s` |
| **Frontend** | Unit / Integration / E2E Test | *(Kiểm tra `package.json`)* | **Không có** | **Chưa cấu hình bất kỳ framework kiểm thử nào** (0 test files) |
| **Mobile** | Kiểm tra TypeScript | `npx tsc --noEmit` | `0` (PASS) | **0 lỗi kiểu dữ liệu** trên toàn bộ TS/TSX |
| **Mobile** | Lint & Automated Tests | *(Kiểm tra `package.json`)* | **Không có** | Chỉ có `start`, `android`, `ios`, `web`; chưa có script `lint` hay `test` |

#### 4.5. Kiểm toán Giao diện & Trải nghiệm Người dùng — UI/UX (Phần 9)
- **Điểm tốt:** Ngôn ngữ thiết kế đồng bộ, hỗ trợ song ngữ Việt/Anh (`useTranslation`), có `ErrorBoundary` bọc từng trang tại `App.jsx`, có `Toast` thông báo, skeleton loading, empty states rõ ràng, responsive tốt với `Sidebar` (desktop) + `MobileBottomNav` (di động) và bộ chọn ngày/tháng tiếng Việt `VietnameseDatePickers.jsx` trên trang Đơn hàng & Thuế.
- **Các lỗi UI/UX thực tế phát hiện:**
  1. **Xuyên thấu chữ và che khuất nút ở `StaffPage.jsx` (`FE-01` — MEDIUM):** Thanh tiêu đề `"Hồ sơ & Chỉnh sửa"` dùng nền bán trong suốt `bg-slate-50/50 sticky top-0 z-10` ([StaffPage.jsx](../../frontend/src/pages/owner/StaffPage.jsx#L985)) khiến các huy hiệu `NV-xxx`, `Chủ shop`, `Hoạt động` bị nhòe xuyên qua khi cuộn; đồng thời khung phải cao `calc(100vh-8rem)` bị nút nổi `"Hỏi Trợ lý AI"` (`fixed bottom-5 right-5 z-40`) đè lên công tắc `"Cho phép đăng nhập"`.
  2. **Chưa đồng bộ bộ chọn ngày tiếng Việt trên 3 màn hình (`FE-02` — LOW):** Vẫn còn 5 thẻ `<input type="date">` mặc định của trình duyệt (hiển thị `mm/dd/yyyy` tiếng Anh theo OS) tại [AddProduct.jsx](../../frontend/src/components/AddProduct.jsx#L922), [AdminAuditPage.jsx](../../frontend/src/pages/admin/AdminAuditPage.jsx#L486-L495) và [AdminSystemPage.jsx](../../frontend/src/pages/admin/AdminSystemPage.jsx#L511-L523).
  3. **Tương phản màu trắng-trên-trắng và cắt khoảng trắng mật khẩu trên Mobile App (`MOB-10` — LOW/MEDIUM):** `LoginModal.tsx:130` tự ý xóa khoảng trắng trong ô mật khẩu; `RecentScansSheet.tsx` và `RestockProposalsModal.tsx` có một số style chữ sáng `#F8FAFC`/`#E2E8F0` đặt trên nền thẻ trắng `#FFFFFF`; `Header.tsx` không gắn nút bật đèn Flash (Torch) dù `App.tsx` đã khai báo state `torch`.

#### 4.6. Kiểm toán Tính hoàn chỉnh & Khả năng Vận hành (Phần 10)
- **Khởi chạy từ đầu theo `README` & `.env.example`:** **KHÔNG THỂ chạy ngay nếu làm đúng hướng dẫn mẫu (`OPS-07` — HIGH):**
  - [frontend/README.md](../../frontend/README.md) hoàn toàn **trống rỗng (0 bytes)**.
  - Sao chép [backend/.env.example](../.env.example#L9-L69) sang `.env` sẽ làm server **sập ngay lập tức (`process.exit(1)`)** vì `PAYMENT_CONFIG_ENCRYPTION_KEY="<32-byte-base64-or-64-character-hex-key>"` bị `isValidAes256Key()` từ chối; `CORS_ORIGIN="http://localhost:3000"` lệch cổng Vite dev (`5173`); và `TURNSTILE_SECRET_KEY=0x4AAAAAA...` khác rỗng làm hỏng API gửi OTP đăng ký.
- **Khác biệt môi trường Dev / CI / Production:**
  - GitHub CI chạy **MySQL `8.4`** ([backend-ci.yml](../.github/workflows/backend-ci.yml#L16)) trong khi Docker Compose Production chạy **MySQL `8.0`** ([docker-compose.yml](../docker-compose.yml#L17)).
  - Container Backend dùng **Node `24-bookworm-slim`**, còn container Frontend build bằng **Node `22-alpine`** ([frontend/Dockerfile](../../frontend/Dockerfile#L2)).
  - Named volume `ai_vault_data:/app/data` trong [docker-compose.yml](../docker-compose.yml#L64) che khuất (shadow) tệp `/app/data/ai-knowledge.json` mới trong image ở các lần deploy sau (dù Dockerfile đã copy bản dự phòng vào `./data-seed/ai-knowledge.json`), và kết nối `better-sqlite3` (`ai-brain.sqlite`) chưa được đóng tường minh khi nhận tín hiệu `SIGTERM`.
- **Logging, Monitoring & Backup:**
  - Có structured JSON logger kèm `requestId`, mask dữ liệu nhạy cảm, healthcheck `/health/live` & `/health/ready`, và bảng điều khiển Admin Health/Ops rất chi tiết.
  - Tuy nhiên **quy trình Backup/Restore chưa sẵn sàng vận hành thực tế (`OPS-09`):** `backup-db.js` lộ password qua CLI, bên trong container `stockpilot-backend` không cài `mysqldump`/`mysql`, chưa có cron backup tự động trước khi `deploy.sh` chạy migration, chưa backup các Docker volumes (`uploads_data`, `ai_vault_data`) và thư mục `backups/` chưa được thêm vào `backend/.gitignore`.

---

## C. DANH SÁCH LỖI PHÁT HIỆN CHI TIẾT (PHẦN 11.C)

Tổng cộng ban đầu phát hiện **26 lỗi và vấn đề kỹ thuật**, sau khi hoàn tất vá **2 lỗi `CRITICAL`** (`SEC-01`, `OPS-01`), hiện trạng còn lại: **0 CRITICAL (2 đã khắc phục)**, **10 HIGH**, **9 MEDIUM** và **5 LOW**.

---

### Nhóm 1 — Mức độ CRITICAL (Đã khắc phục & Xác minh ngày 14/12/2026)

#### `SEC-01` — [ĐÃ KHẮC PHỤC] Cấp Full JWT không cần xác thực & Leo thang đặc quyền qua `/api/v1/scanner/pair`
- **Tên file & Đường dẫn:** [scanner.routes.ts](../src/modules/scanner/scanner.routes.ts#L14-L23), [scanner.controller.ts](../src/modules/scanner/scanner.controller.ts#L81-L139), [scanner.service.ts](../src/modules/scanner/scanner.service.ts#L91-L98), [app.ts](../src/app.ts#L191), [App.tsx](../../App%20mobile/App.tsx#L611-L672), [api.ts](../../App%20mobile/src/services/api.ts#L119-L143)
- **Trạng thái xác minh:** **ĐÃ KHẮC PHỤC** — `POST /api/v1/scanner/pair` đã đặt sau `authMiddleware` + `requireStoreScope` + `requireRole` + `authLimiter`; loại bỏ `generateAccessToken`; ép kiểm tra `session.storeId === caller.storeId`, `session.userId === caller.userId` và `isActive`; đổi `Math.random()` sang `crypto.randomInt()`. Mobile gửi Bearer token khi pair và không ghi đè `token`/`user`/`store`. Đã có bộ test hồi quy `SEC-01 Regression` tại [scanner.test.ts](../tests/scanner.test.ts#L77-L199) chạy đạt **5/5 PASS**.

#### `OPS-01` — [ĐÃ KHẮC PHỤC] Regex cache file tĩnh trong Nginx Production nuốt ảnh lưu cục bộ `/api/v1/upload/files/*.jpg|png|gif`
- **Tên file & Đường dẫn:** [nginx.conf](../../frontend/nginx.conf#L18-L20)
- **Trạng thái xác minh:** **ĐÃ KHẮC PHỤC** — Đã đổi `location /api/` thành `location ^~ /api/` để Nginx ưu tiên chuyển tiếp toàn bộ đường dẫn `/api/v1/upload/files/*` sang `backend:5000` thay vì rơi vào regex static `~* \.(js|css|png|jpg|jpeg|gif|...)`. Đã chạy `vite build` & `oxlint` xác nhận sạch.

---

### Nhóm 2 — Mức độ HIGH (Ảnh hưởng lớn đến bảo mật, toàn vẹn dữ liệu và quy trình vận hành)

#### `SEC-02` — Chính sách CORS Production chấp nhận mọi tên miền `*.vercel.app` và khớp tiền tố lỏng `startsWith('http://localhost')` kèm `credentials: true`
- **Tên file & Đường dẫn:** [app.ts](../src/app.ts#L68-L99)
- **Dòng code liên quan:** `app.ts:L75-L97`
- **Mô tả vấn đề:** Khi `NODE_ENV === 'production'`, hàm kiểm tra `origin` cho phép `origin.endsWith('.vercel.app')`, `origin.startsWith('http://localhost')` và `origin.startsWith('http://127.0.0.1')` cùng `credentials: true`.
- **Nguyên nhân:** Dùng `startsWith`/`endsWith` trên chuỗi URL thô và giữ nguyên whitelist thử nghiệm Vercel trong code Production.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Kẻ tấn công có thể dựng trang bất kỳ trên `https://evil.vercel.app` hoặc đăng ký tên miền `http://localhost.attacker.com` / `http://127.0.0.1.attacker.com` (đều thỏa `startsWith`) và được Backend cấp quyền đọc phản hồi cross-origin với `Access-Control-Allow-Credentials: true`. Ngoài ra đoạn chuyển wildcard `*` thành `new RegExp` tại dòng 86 không escape các ký tự regex đặc biệt ngoài dấu chấm.
- **Hướng khắc phục cụ thể:** Xóa cứng `.vercel.app`, `localhost`, `127.0.0.1` khỏi nhánh `NODE_ENV === 'production'`; phân tích `new URL(origin)` để so khớp chính xác `protocol` và `hostname` chỉ với `CORS_ORIGIN` và `TENANT_ROOT_DOMAIN`.

#### `DB-01` — [ĐÃ KHẮC PHỤC] Cơ sở dữ liệu MySQL Local chưa chạy Migration thứ 21 (`20261209201000_price_anomaly`)
- **Tên file & Đường dẫn:** [schema.prisma](../prisma/schema.prisma#L60-L68), [migration.sql](../prisma/migrations/20261209201000_price_anomaly/migration.sql)
- **Trạng thái xác minh:** **ĐÃ KHẮC PHỤC (`14/12/2026`)** — Đã chạy `npx prisma migrate deploy` trên cả `stockpilot` (21/21 migrations) và `stockpilot_test` (21/21 migrations). Chạy lại toàn bộ `npx jest tests/mysql --runInBand` đạt **14/14 suites (78/78 tests) PASS**.

#### `BE-01` — Điều kiện tranh chấp (Race Condition) làm mất dữ liệu / nhập kho trùng trong `AutonomousRestockService`
- **Tên file & Đường dẫn:** [autonomous-restock.service.ts](../src/modules/assistant/autonomous-restock.service.ts#L54-L78)
- **Dòng code liên quan:** `autonomous-restock.service.ts:L54-L78, L130-L197, L223-L265`
- **Mô tả vấn đề:** Toàn bộ danh sách phiếu đề xuất nhập hàng AI của một cửa hàng được lưu chung trong 1 dòng `system_settings` (`valueJson`). Các hàm `evaluateAndPropose`, `approveProposal` và `rejectProposal` đều đọc mảng JSON lên RAM (`readProposals`), sửa mảng và ghi đè lại (`saveProposals`) mà không có transaction hay khóa dòng `FOR UPDATE`.
- **Nguyên nhân:** Lưu dữ liệu nghiệp vụ có trạng thái biến động cao vào 1 trường JSON cấu hình không khóa đồng thời; trong `approveProposal` (`L247-L263`), lệnh cộng tồn kho `inventoryService.inflow` còn chạy trước khi lưu trạng thái `APPROVED`.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Nếu Chủ shop bấm duyệt phiếu cùng lúc có đơn bán POS mới chạm ngưỡng tồn kho (hoặc bấm duyệt đúp không có `Idempotency-Key` trên route `POST /notifications/restock-proposals/:id/approve`), lệnh ghi sau sẽ đè mất trạng thái `APPROVED` về lại `PENDING`, dẫn đến duyệt lần 2 làm **nhập kho trùng gấp đôi số lượng**.
- **Hướng khắc phục cụ thể:** Tách bảng riêng `restock_proposals` trong Prisma (hoặc tối thiểu bọc trong `prisma.$transaction` kèm `SELECT ... FOR UPDATE` trên dòng `system_settings` và gắn middleware `idempotency` cho endpoint `approve`).

#### `BE-02` — Luồng Thanh toán Ví MoMo tạo đơn rác khi thiếu cấu hình, bỏ qua đối soát số tiền khi Polling và có nguy cơ trừ tồn kho kép
- **Tên file & Đường dẫn:** [pos-momo.service.ts](../src/modules/pos/pos-momo.service.ts#L175-L225)
- **Dòng code liên quan:** `pos-momo.service.ts:L175-L221, L233, L374-L377, L429-L470, L614-L645`
- **Mô tả vấn đề:** Module MoMo có 4 lỗi logic nghiêm trọng so với chuẩn của module PayOS:
  1. Tạo `Order (DRAFT)` + `Payment (PENDING)` vào DB ở dòng `175-215` **trước** khi kiểm tra cấu hình MoMo ở dòng `218-221` (nếu chưa cấu hình sẽ ném lỗi nhưng để lại đơn nháp rác trong DB).
  2. Khi polling `checkPaymentStatus` (`L374`), chỉ kiểm tra `queryData.resultCode === 0` mà không đối soát `queryData.amount` với `payment.amount`.
  3. Trong `confirmPaymentSuccess` (`L429-L470`), `tx.payment.update` cập nhật không điều kiện (không kiểm tra `where: { status: 'PENDING' }`) và gọi `StockLedgerService.atomicDeduct` không truyền `idempotencyKey`. Nếu Webhook IPN và Polling chạy song song, cả hai đều đi qua `if (order.status === 'FULFILLED')` ở dòng 416 và **trừ kho 2 lần**.
  4. Cấu hình MoMo lưu ở file phẳng `data/momo-wallet-configs.json` (không nằm trong Docker volume `docker-compose.yml`, mất trắng mỗi lần build/redeploy container) và hardcode `redirectUrl = 'http://localhost:5173/pos'` ở dòng 233.
- **Nguyên nhân:** Module MoMo viết theo cơ chế thử nghiệm file JSON, chưa được nâng cấp lên chuẩn `StorePaymentConfig` + `settlePaidPayment` nguyên tử như `PosPayosService`.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Sai lệch tồn kho và mất cấu hình thanh toán nếu bật MoMo lên vận hành thật.
- **Hướng khắc phục cụ thể:** Chuyển lưu trữ cấu hình MoMo vào bảng `store_payment_configs` (bổ sung enum `MOMO` vào `PaymentProvider`, `PaymentMethod`, `PaymentConfigProvider`), kiểm tra cấu hình trước khi tạo `Order`, bổ sung đối soát `amount` và áp dụng mẫu `updateMany({ where: { id: payment.id, status: 'PENDING' } })` + `idempotencyKey` giống hệt `PosPayosService:L698-L719`.

#### `MOB-02` — Rò rỉ dữ liệu Giá vốn và Lịch sử quét giữa các ca làm việc khi Đăng xuất trên Mobile App
- **Tên file & Đường dẫn:** [App.tsx](../../App%20mobile/App.tsx#L713-L724), [storage.ts](../../App%20mobile/src/services/storage.ts#L94-L102)
- **Dòng code liên quan:** `App.tsx:L713-L724, L1024-L1032`, `storage.ts:L94-L102`
- **Mô tả vấn đề:** Hàm `handleLogout()` không xóa các biến state nhạy cảm trong bộ nhớ (`proposals` chứa `unitCost`/`estimatedCost`, `storeAlerts`, `scanHistory`, `lastScannedItem`, `proposalsModalVisible`, `aiNotifPopup`), và `storage.clearAllAuth()` giữ nguyên `STORAGE_KEYS.SCAN_HISTORY`. Ngoài ra `RestockProposalsModal` không có điều kiện chặn `user?.role === 'SHOP_OWNER'`.
- **Nguyên nhân:** Dọn dẹp trạng thái phiên đăng xuất chưa đầy đủ trên thiết bị dùng chung tại cửa hàng.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Nhân viên kho đăng nhập vào cùng chiếc điện thoại quét mã sau ca của Chủ shop vẫn nhìn thấy lịch sử quét và có thể thấy dữ liệu đề xuất nhập hàng kèm giá vốn còn lưu trong state.
- **Hướng khắc phục cụ thể:** Reset toàn bộ state dữ liệu cửa hàng trong `handleLogout()`, bổ sung `STORAGE_KEYS.SCAN_HISTORY` vào `clearAllAuth()`, và bọc `user?.role === 'SHOP_OWNER'` quanh `RestockProposalsModal`.

#### `MOB-03` — Không thu hồi Refresh Token trên Server và không gỡ Expo Push Token khi Logout khỏi Mobile App
- **Tên file & Đường dẫn:** [App.tsx](../../App%20mobile/App.tsx#L713-L724), [notification.routes.ts](../src/modules/notifications/notification.routes.ts#L17)
- **Dòng code liên quan:** `App.tsx:L713-L724`, `notification.routes.ts:L17`, `autonomous-restock.service.ts:L201-L205`
- **Mô tả vấn đề:** Khi bấm Đăng xuất trên Mobile App, ứng dụng không gọi `POST /api/v1/auth/logout` và Backend cũng chưa có endpoint `DELETE /api/v1/notifications/push-token` để gỡ token thiết bị khỏi tài khoản `SHOP_OWNER`.
- **Nguyên nhân:** Thiếu luồng hủy liên kết thiết bị khi kết thúc phiên di động.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Điện thoại đã đăng xuất khỏi tài khoản Chủ shop (hoặc đã chuyển sang đăng nhập tài khoản Nhân viên kho) **vẫn tiếp tục nhận thông báo Push của Chủ shop** từ hệ thống, bao gồm thông báo `PRICE_ANOMALY` và `Pilot AI: Đề xuất nhập... (~giá vốn)` làm lộ trực tiếp chi phí nhập hàng trên màn hình khóa.
- **Hướng khắc phục cụ thể:** Bổ sung endpoint `DELETE /api/v1/notifications/push-token` (và tự động chuyển quyền sở hữu `expoPushToken` sang user mới khi đăng ký trùng thiết bị), đồng thời gọi cả hủy push token lẫn `/auth/logout` trong `handleLogout()`.

#### `MOB-04` — Lưu trữ Access Token và Refresh Token 7 ngày không mã hóa trong `AsyncStorage`
- **Tên file & Đường dẫn:** [storage.ts](../../App%20mobile/src/services/storage.ts#L15-L37)
- **Dòng code liên quan:** `storage.ts:L15-L37`, `package.json` (`App mobile`)
- **Mô tả vấn đề:** Cả `AUTH_TOKEN` và `REFRESH_TOKEN` được lưu dưới dạng plaintext trong `@react-native-async-storage/async-storage` thay vì Keychain (iOS) / Keystore mã hóa phần cứng (Android).
- **Nguyên nhân:** Chưa tích hợp `expo-secure-store`.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Trên thiết bị Android bị root, bản sao lưu ADB hoặc thiết bị bị đánh cắp, kẻ tấn công trích xuất được file SQLite/XML của `AsyncStorage` để chiếm phiên đăng nhập 7 ngày.
- **Hướng khắc phục cụ thể:** Chuyển lưu trữ `AUTH_TOKEN` và `REFRESH_TOKEN` sang `expo-secure-store`.

#### `MOB-05` — [ĐÃ KHẮC PHỤC] Nút "Quét mã QR trên màn hình POS Web" bên trong App Mobile xung đột với QR mở Expo
- **Tên file & Đường dẫn:** [PairingModal.tsx](../../App%20mobile/src/components/PairingModal.tsx#L202-L212)
- **Trạng thái xác minh:** **ĐÃ KHẮC PHỤC (`14/12/2026`)** — Đã gỡ bỏ nút *"Quét mã QR trên màn hình POS Web"* thừa trong `PairingModal.tsx`, giữ luồng tự động ghép nối theo tài khoản và ô nhập 6 ký tự dự phòng. `npx tsc --noEmit` PASS 0 lỗi.

#### `OPS-02` — Thiếu tệp `frontend/.dockerignore` làm lộ `.env` máy build và chép cả `node_modules`/`.git` vào Docker context
- **Tên file & Đường dẫn:** [Dockerfile](../../frontend/Dockerfile#L14)
- **Dòng code liên quan:** `frontend/Dockerfile:L14` (`COPY . ./`)
- **Mô tả vấn đề:** Repo `backend/` có `.dockerignore`, nhưng thư mục `frontend/` hoàn toàn **không có tệp `.dockerignore`**.
- **Nguyên nhân:** Thiếu cấu hình loại trừ Docker build context cho Frontend.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Lệnh `COPY . ./` sao chép toàn bộ `frontend/.git`, `frontend/node_modules` (nếu có trên máy build, làm chậm build và xung đột kiến trúc OS) và bất kỳ tệp `frontend/.env*` cục bộ nào vào builder layer, khiến Vite có thể nhúng nhầm biến `VITE_*` của máy local vào bundle JavaScript công khai.
- **Hướng khắc phục cụ thể:** Tạo `frontend/.dockerignore` loại trừ `node_modules`, `dist`, `.git`, `.env*`, `*.log`.

#### `OPS-04` — Pipeline CD Triển khai thẳng lên Production VPS mà không chờ CI Test/Build vượt qua, thiếu hẳn CI cho Frontend & Mobile
- **Tên file & Đường dẫn:** [deploy-vps.yml](../.github/workflows/deploy-vps.yml#L13-L31), [backend-ci.yml](../.github/workflows/backend-ci.yml#L3-L12)
- **Dòng code liên quan:** `backend/.github/workflows/deploy-vps.yml:L13-L18`
- **Mô tả vấn đề:** `deploy-vps.yml` kích hoạt trực tiếp ở sự kiện `on: push: branches: [main]` song song với `backend-ci.yml` thay vì chờ `backend-ci.yml` thành công (`workflow_run`). Ở repo `frontend`, chỉ có `deploy-vps.yml` mà **không hề có workflow CI kiểm tra `npm run lint` / `npm run build`** trước khi SSH vào VPS kéo code mới.
- **Nguyên nhân:** Tách rời trigger CI và CD mà không đặt điều kiện phụ thuộc.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Một commit lỗi TypeScript, trượt test hoặc vỡ Vite build được push lên `main` vẫn lập tức kích hoạt SSH `git reset --hard origin/main` và `docker compose up -d --build` ngay trên VPS Production (thực tế đã từng xảy ra sự cố gãy `TypeScript Build` trên GitHub Actions).
- **Hướng khắc phục cụ thể:** Đổi trigger của `deploy-vps.yml` sang chỉ chạy sau khi job CI (`Build, Lint & Test Suite`) thành công, và bổ sung `frontend-ci.yml` (`npm ci` → `npm run lint` → `npm run build`) làm cổng chặn bắt buộc trước khi deploy.

#### `OPS-05` — Thứ tự triển khai trong `deploy.sh` khởi chạy Backend mới trước khi Migrate DB, thiếu Backup trước Migrate và kiểm tra sai Endpoint Health
- **Tên file & Đường dẫn:** [deploy.sh](../deploy.sh#L74-L114)
- **Dòng code liên quan:** `backend/deploy.sh:L75, L80, L108`
- **Mô tả vấn đề:**
  1. Dòng 75 chạy `docker compose up -d --build` khởi động ngay container `backend` với code mới **trước** khi dòng 80 chạy `npx prisma migrate deploy` (trong khoảng thời gian chờ build/migrate, request thực tế đi vào code mới trên schema DB cũ gây lỗi `P2022`).
  2. Không tạo bản sao lưu MySQL tự động trước khi chạy `prisma migrate deploy`.
  3. Dòng 108 chỉ kiểm tra `/api/v1/health/live` (luôn trả `200 ALIVE` kể cả khi mất kết nối MySQL!) thay vì `/api/v1/health/ready` (`SELECT 1`).
- **Nguyên nhân:** Kịch bản shell đơn giản hóa thứ tự container lifecycle.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Gây lỗi 500 ngắn hạn trong lúc chuyển giao bản mới và không có điểm khôi phục tức thì nếu một migration SQL gặp sự cố dữ liệu trên VPS.
- **Hướng khắc phục cụ thể:** Trong `deploy.sh`: (1) Chạy `mysqldump` từ container `stockpilot-mysql` ra bản backup nén có xoay vòng giữ 7-14 bản gần nhất; (2) Chạy migration bằng container tạm `docker compose run --rm backend npx prisma migrate deploy`; (3) Sau khi migrate xong mới `up -d` dịch vụ `backend` & `frontend`; (4) Kiểm tra `/api/v1/health/ready`.

#### `OPS-07` — Khởi chạy dự án theo `.env.example` thất bại ngay lập tức & Script Backup làm lộ mật khẩu DB qua CLI
- **Tên file & Đường dẫn:** [.env.example](../.env.example#L9-L69), [env.ts](../src/config/env.ts#L187-L219), [backup-db.js](../scripts/backup-db.js#L17-L55)
- **Dòng code liên quan:** `.env.example:L9, L11, L69`, `env.ts:L187-L190`, `backup-db.js:L50`
- **Mô tả vấn đề:**
  - `.env.example` điền sẵn placeholder không hợp lệ cho `PAYMENT_CONFIG_ENCRYPTION_KEY` (làm `env.ts` crash ngay khi boot), điền `TURNSTILE_SECRET_KEY=0x4AAAAAA...` khác rỗng (làm hỏng gửi OTP đăng ký ở local), và `CORS_ORIGIN="http://localhost:3000"` lệch cổng Vite `5173`.
  - `scripts/backup-db.js` và `restore-db.js` không tự nạp `dotenv`, không chạy được trong container `stockpilot-backend` (vì image `node:24-bookworm-slim` không có `mysqldump`), và truyền `-p${password}` trực tiếp trên dòng lệnh (`L50`) làm lộ mật khẩu DB trên bảng tiến trình hệ điều hành.
- **Nguyên nhân:** Tệp mẫu chưa được cập nhật đồng bộ sau khi siết chặt validation `env.ts` và nâng cấp kiến trúc Docker.
- **Mức độ nghiêm trọng:** **HIGH**
- **Ảnh hưởng đến hệ thống:** Lập trình viên mới hoặc giám khảo chấm đồ án cài đặt từ đầu theo README sẽ bị crash ngay bước `npm run dev`; vận hành viên chạy `npm run db:backup` trên Linux làm lộ mật khẩu MySQL.
- **Hướng khắc phục cụ thể:** Điền khóa hex 64 ký tự mẫu hợp lệ dành riêng cho dev vào `.env.example` (vẫn bị chặn ở `production`), để trống `TURNSTILE_SECRET_KEY=`, đổi `CORS_ORIGIN="http://localhost:5173"`, và sửa `backup-db.js` truyền mật khẩu qua biến môi trường `MYSQL_PWD` của tiến trình con `spawn`.

---

### Nhóm 3 — Mức độ MEDIUM (Ảnh hưởng đến một phần chức năng, hiệu năng, đồng bộ hoặc UX)

#### `OPS-08` — Giá trị mặc định của Model AI trong `env.ts` không tồn tại trên API thực tế & Cấu hình biến môi trường phân mảnh
- **Tên file & Đường dẫn:** [env.ts](../src/config/env.ts#L101-L139), [.env.example](../.env.example#L10-L50)
- **Dòng code liên quan:** `env.ts:L101, L133-L138` vs `.env.example:L10, L39-L49`
- **Mô tả vấn đề:** `env.ts` đặt mặc định `GEMINI_MODEL = 'gemini-3.5-flash'` và `NVIDIA_MODEL = 'thinkingmachines/inkling-2-mini'` (trong khi `.env.example` ghi `gemini-2.5-flash` và `mistralai/mistral-large-4-1t-a52b`); `AI_PROVIDER` mặc định `'gemini'` ở `env.ts` nhưng `.env.example` ghi `'openai'`; `TENANT_ROOT_DOMAIN` có tới 3 mặc định khác nhau (`stockpilot.name.vn`, `stockpilot.vn`, `taphoasandg.com`). Ngoài ra có hơn 20 biến `process.env.*` đọc trực tiếp ngoài `env.ts`.
- **Nguyên nhân:** Sửa đổi trực tiếp trong `env.ts` mà không đồng bộ `.env.example` và không gom toàn bộ cấu hình về một nguồn duy nhất.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Bất kỳ môi trường triển khai mới nào chỉ truyền `GEMINI_API_KEY` hoặc `NVIDIA_API_KEY` mà không ghi đè tên model sẽ gặp lỗi HTTP 404 từ nhà cung cấp LLM và bị tụt về chế độ trả lời luật tĩnh `Rules-v2`.
- **Hướng khắc phục cụ thể:** Đặt lại default trong `env.ts` về đúng model thực tế đang hoạt động (`gemini-2.5-flash`) và gom toàn bộ `process.env.*` (SMTP, Cloudinary, SMS, Expo, Public URL) vào schema Zod của `env.ts`.

#### `DB-02` — Thiếu Composite Index cho Quét mã vạch (`barcode`) và Thống kê Doanh thu/Hoàn trả theo thời gian (`fulfilledAt`, `createdAt`)
- **Tên file & Đường dẫn:** [schema.prisma](../prisma/schema.prisma#L340-L530)
- **Dòng code liên quan:** `schema.prisma:L346, L370-L373, L451, L528`
- **Mô tả vấn đề:** `stock_items` không có `@@index([storeId, barcode])`; `orders` không có `@@index([storeId, status, fulfilledAt])`; `return_orders` không có `@@index([storeId, createdAt])`.
- **Nguyên nhân:** Mới đánh index trên `sku` và `orders.createdAt`, chưa đánh index theo đúng vị từ `WHERE` của máy quét POS và truy vấn SQL báo cáo tài chính/thuế.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Khi cửa hàng có hàng nghìn SKU và hàng chục nghìn hóa đơn, tốc độ quét mã vạch và tải Dashboard Analytics / Sổ doanh thu thuế sẽ giảm dần do quét bảng theo phân vùng `storeId`.
- **Hướng khắc phục cụ thể:** Tạo migration bổ sung 3 composite index: `@@index([storeId, barcode])` trên `StockItem`, `@@index([storeId, status, fulfilledAt])` trên `Order`, và `@@index([storeId, createdAt])` trên `ReturnOrder`.

#### `DB-03` — Lưu ảnh đính kèm Hỗ trợ dạng `LongBlob` trong MySQL và thiếu khóa ngoại `ticketId` trên `SupportTicketAttachment`
- **Tên file & Đường dẫn:** [schema.prisma](../prisma/schema.prisma#L1062-L1077)
- **Dòng code liên quan:** `schema.prisma:L1065, L1069, L1072`
- **Mô tả vấn đề:** Bảng `support_ticket_attachments` lưu trực tiếp dữ liệu nhị phân `Bytes @db.LongBlob` (cho phép tới 4 ảnh × 5MB = 20MB mỗi tin nhắn) trong MySQL và cột `ticketId` không có `@relation` tới `SupportTicket`.
- **Nguyên nhân:** Thiết kế ưu tiên tránh mất ảnh khi redeploy container mà chưa tách sang Object Storage / Volume riêng.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Làm phình nhanh dung lượng MySQL buffer pool và kích thước file dump sao lưu, tăng bộ nhớ RAM của Node.js khi đọc/ghi `Buffer` qua Prisma.
- **Hướng khắc phục cụ thể:** Bổ sung `@relation(fields: [ticketId], references: [id], onDelete: Cascade)` và về trung hạn chuyển sang lưu trên volume riêng / S3 / Cloudinary private signed URL.

#### `FE-01` — Lỗi giao diện `StaffPage.jsx`: Thanh tiêu đề Sticky bán trong suốt gây đè chữ, Nút AI nổi che công tắc và KPI cộng trên trang hiện tại
- **Tên file & Đường dẫn:** [StaffPage.jsx](../../frontend/src/pages/owner/StaffPage.jsx#L433-L435) và [StaffPage.jsx](../../frontend/src/pages/owner/StaffPage.jsx#L983-L1001)
- **Dòng code liên quan:** `StaffPage.jsx:L433-L435, L983, L985`
- **Mô tả vấn đề:**
  1. Dòng 985 dùng `bg-slate-50/50 sticky top-0 z-10` (độ đục chỉ 50%), khiến khi cuộn khung `"Hồ sơ & Chỉnh sửa"` các badge bên dưới bị nhìn xuyên qua chữ tiêu đề.
  2. Khung chi tiết bên phải sát mép phải dưới màn hình bị nút nổi `"Hỏi Trợ lý AI"` (`AIChatBox.jsx`, `fixed bottom-5 right-5 z-40`) đè lên khu vực công tắc `"Cho phép đăng nhập"` và nút Lưu.
  3. 2 thẻ KPI đầu trang (`Đơn hoàn thành`, `Tổng doanh số`) cộng dồn trên mảng `staffList` của trang phân trang hiện tại (`limit = 50`), sẽ tính thiếu nếu cửa hàng có trên 50 nhân sự.
- **Nguyên nhân:** Sử dụng lớp màu có alpha `/50` cho phần tử `sticky` và chưa tính khoảng chừa cho FAB Trợ lý AI ở góc dưới phải.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Gây lỗi hiển thị trực quan thấy rõ ngay khi demo màn hình Quản lý nhân viên và khó bấm nút ở cuối panel.
- **Hướng khắc phục cụ thể:** Đổi `bg-slate-50/50` thành nền đặc `bg-slate-50` (hoặc `bg-white`), tăng khoảng đệm đáy / rút ngắn `lg:max-h-[calc(100vh-11rem)]` cho cột phải, và trả tổng KPI toàn cửa hàng từ API `GET /api/v1/users`.

#### `MOB-06` — `api.testConnection()` trên Mobile gọi Endpoint không tồn tại `/api/v1/auth/health` (404) nhưng vẫn báo "Kết nối thành công"
- **Tên file & Đường dẫn:** [api.ts](../../App%20mobile/src/services/api.ts#L36-L52), [SettingsModal.tsx](../../App%20mobile/src/components/SettingsModal.tsx#L68-L82)
- **Dòng code liên quan:** `App mobile/src/services/api.ts:L41-L48`, `SettingsModal.tsx:L72, L158-L167`
- **Mô tả vấn đề:** Hàm `testConnection` gọi `GET ${cleanUrl}/auth/health` — endpoint này **không tồn tại trên Backend** (trả về HTTP `404`), nhưng dòng 48 viết `return res.status < 500;` nên `404 < 500` trả về `true` (*"Kết nối thành công"* giả!). Đồng thời `SettingsModal.tsx` khóa cứng `editable={false}` vào `"https://taphoasandg.com/api/v1"` và `sanitizeBaseUrl` (`api.ts:L22-L24`) ép `http://10.x.x.x` / `http://172.x.x.x` thành `https://`, làm không thể trỏ sang máy chủ LAN khi test nội bộ.
- **Nguyên nhân:** Gọi sai đường dẫn healthcheck (đúng là `/api/v1/health/ready`) và đánh giá thành công bằng `< 500` thay vì `res.ok`.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Dù trỏ vào bất kỳ web tĩnh nào trả trang 404, nút *"Kiểm tra kết nối"* vẫn báo xanh *"Kết nối thành công"*, làm mất hoàn toàn tác dụng chẩn đoán mạng.
- **Hướng khắc phục cụ thể:** Đổi URL kiểm tra thành `${cleanUrl}/health/ready` và kiểm tra `res.ok` kèm JSON `status === 'READY'`.

#### `MOB-08` — Nút Xác nhận Cảnh báo (`Acknowledge`) của Nhân viên kho trên Mobile App là Dead Code & Kiểm tra phiên gọi sai Endpoint
- **Tên file & Đường dẫn:** [AlertsScreen.tsx](../../App%20mobile/src/components/AlertsScreen.tsx#L118-L125) và [AlertsScreen.tsx](../../App%20mobile/src/components/AlertsScreen.tsx#L239-L291), [api.ts](../../App%20mobile/src/services/api.ts#L228-L245)
- **Dòng code liên quan:** `AlertsScreen.tsx:L118-L125, L273-L290`, `api.ts:L231`
- **Mô tả vấn đề:** `AlertsScreen.tsx` định nghĩa sẵn prop `onAcknowledge` và hàm `handleAck` (`L118`), nhưng phần JSX bên dưới (`L239-L290`) hoàn toàn không hiển thị huy hiệu `ACKNOWLEDGED` và không render nút bấm nào gọi `handleAck`! Khi nhân viên kho (`canResolve = false`) mở tab Cảnh báo trên điện thoại, họ không có bất kỳ nút thao tác nào dù Backend đã xây riêng luồng `POST /alerts/:id/acknowledge` để nhân viên báo cáo cho chủ shop. Ngoài ra `api.checkSession` gọi `GET /scanner/sessions` (chỉ lọc theo `userId` hiện tại) thay vì `GET /scanner/sessions/${code}`.
- **Nguyên nhân:** Thiếu gắn nút JSX cho `handleAck` sau khi hoàn thành hàm xử lý logic.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Làm đứt gãy luồng phối hợp Nhân viên xác nhận cảnh báo trên điện thoại → Chủ shop nhận Push `ALERT_ACK`.
- **Hướng khắc phục cụ thể:** Render huy hiệu *"Đã tiếp nhận"* khi `status === 'ACKNOWLEDGED'` và hiển thị nút *"Báo đã kiểm tra"* gọi `handleAck(alert)` khi `status === 'OPEN'`.

#### `MOB-09` — Bất đồng bộ chữ Hoa/Thường trong Payload Push Notification, Nút "Gửi thông báo kiểm tra" lỗi 403 cho Nhân viên & Polling 8 giây gây ghi DB liên tục
- **Tên file & Đường dẫn:** [App.tsx](../../App%20mobile/App.tsx#L260-L275), [alert.service.ts](../src/modules/alerts/alert.service.ts#L505), [SettingsModal.tsx](../../App%20mobile/src/components/SettingsModal.tsx#L225-L241), [notification.service.ts](../src/modules/notifications/notification.service.ts#L168-L171)
- **Dòng code liên quan:** `App.tsx:L264, L295`, `alert.service.ts:L505, L775`, `SettingsModal.tsx:L227`
- **Mô tả vấn đề:**
  1. Backend gửi Push với `data.type = 'STOCK_ALERT'` và `'ALERT_ACK'` (chữ IN HOA), nhưng listener bấm thông báo ở `App.tsx:L264` chỉ so sánh chữ thường (`type === 'stock_alert'` / `'low_stock'`), khiến bấm vào thông báo Push không tự chuyển sang tab Cảnh báo.
  2. Nút *"Gửi thông báo kiểm tra"* trong `SettingsModal.tsx` hiển thị cho cả `WAREHOUSE_STAFF`, nhưng `POST /notifications/test-push` yêu cầu `requireRole(Role.SHOP_OWNER)` nên nhân viên bấm luôn bị lỗi `403`.
  3. Mobile App polling `GET /api/v1/notifications` mỗi **8 giây**; mỗi lần gọi đều kích hoạt `syncRealNotifications()` thực hiện hàng chục câu truy vấn `findMany`/`findFirst`/`create` trên MySQL.
- **Nguyên nhân:** Chưa chuẩn hóa hằng số `notification.data.type` giữa BE và Mobile; gộp logic đồng bộ ghi DB vào bên trong một API `GET` được polling dày đặc.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Trải nghiệm chạm thông báo trên điện thoại không điều hướng đúng; tạo tải truy vấn thừa hàng trăm query/phút lên MySQL cho mỗi thiết bị mở app.
- **Hướng khắc phục cụ thể:** Chuẩn hóa `.toLowerCase()` khi đọc `data.type` trong `App.tsx`; ẩn nút Test Push với `WAREHOUSE_STAFF`; tăng chu kỳ polling lên 30–45s hoặc throttle `syncRealNotifications` theo cache TTL 30s cho mỗi `(storeId, userId)`.

#### `FE-03` — 12 Tệp Monolithic ("God Components") vượt 1.100 – 4.950 dòng và 6 Tệp Dead Code chưa dọn dẹp
- **Tên file & Đường dẫn:** [OrdersPage.jsx](../../frontend/src/pages/owner/OrdersPage.jsx) (4.951 dòng), [PosPage.jsx](../../frontend/src/pages/staff/PosPage.jsx) (3.252 dòng), [ProductsPage.jsx](../../frontend/src/pages/shared/ProductsPage.jsx) (2.704 dòng), [api.js](../../frontend/src/api.js), [CategoriesPage.jsx](../../frontend/src/pages/shared/CategoriesPage.jsx), [gemini.service.ts](../src/modules/assistant/gemini.service.ts)
- **Dòng code liên quan:** Toàn tệp
- **Mô tả vấn đề:** Nhiều màn hình lớn gom toàn bộ sub-modals, logic định dạng, in ấn, bộ lọc và state vào một tệp duy nhất; đồng thời còn 5 tệp Frontend và 1 tệp Backend hoàn toàn không được tham chiếu (`api.js`, `CategoriesPage.jsx`, `AISourceBadge.jsx`, `RoleGuard.jsx`, `StaffManagementModal.jsx`, `gemini.service.ts`) cùng hàm `analyticsService.getAuditLogs` gọi nhầm `/admin/audit-logs` trong một service dành cho Chủ shop.
- **Nguyên nhân:** Phát triển tính năng nhanh tại chỗ qua nhiều vòng lặp mà chưa tách sub-components và dọn tệp cũ.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Làm tăng kích thước chunk tải ban đầu, dễ phát sinh xung đột merge Git giữa các thành viên nhóm và gây nhầm lẫn khi bảo trì.
- **Hướng khắc phục cụ thể:** Xóa các tệp dead code đã xác nhận; tách dần các modal lớn (ReturnModal, ReceiptModal, PaymentQrModal, StaffInspectorDrawer) ra component riêng và kích hoạt `React.lazy` route-splitting trong `App.jsx`.

#### `OPS-06` — Rò rỉ Worker Handle trong Jest, Track nhầm `scanner-sessions.json` vào Git & Container Frontend chạy quyền `root`
- **Tên file & Đường dẫn:** [Dockerfile](../../frontend/Dockerfile#L18-L23), [scanner-sessions.json](../data/scanner-sessions.json), [docker-compose.yml](../docker-compose.yml#L17)
- **Dòng code liên quan:** `frontend/Dockerfile:L18-L23`, `backend/.gitignore`
- **Mô tả vấn đề:**
  1. Khi chạy bộ test Backend, Jest cảnh báo: *"A worker process has failed to exit gracefully and has been force exited"* do timer/singleton chưa đóng sạch trong `afterAll`.
  2. Tệp dữ liệu runtime `backend/data/scanner-sessions.json` đang bị track trong Git, trong khi thư mục `backups/` chưa có trong `.gitignore`.
  3. Container `stockpilot-frontend` dùng `nginx:alpine` chạy dưới quyền `root`, không khai báo `HEALTHCHECK`, và phiên bản MySQL giữa CI (`8.4`) với Docker Compose (`8.0`) chưa đồng nhất.
- **Nguyên nhân:** Thiếu vệ sinh `.gitignore` cho thư mục `data/` và cấu hình hardening cơ bản cho image Nginx.
- **Mức độ nghiêm trọng:** **MEDIUM**
- **Ảnh hưởng đến hệ thống:** Có thể gây dirty working tree trên VPS khi `scanner-sessions.json` thay đổi và tiềm ẩn khác biệt hành vi SQL giữa CI và Production.
- **Hướng khắc phục cụ thể:** `git rm --cached data/scanner-sessions.json` và thêm `data/*.json` (trừ `!data/ai-knowledge.json`), `backups/` vào `backend/.gitignore`; đồng bộ image `mysql:8.0` trên CI; thêm `HEALTHCHECK` cho `frontend` trong `docker-compose.yml`.

---

### Nhóm 4 — Mức độ LOW (Vấn đề nhỏ về đồng nhất thông báo, cấu hình quyền Mobile & tài liệu)

#### `BE-03` — Thông điệp JSON của `AuthController.forgotPassword` vẫn báo "đã gửi đến số điện thoại" khi tra cứu bằng SĐT
- **Tên file & Đường dẫn:** [auth.controller.ts](../src/modules/auth/auth.controller.ts#L126-L132)
- **Dòng code liên quan:** `auth.controller.ts:L128-L130` vs `auth.service.ts:L684-L691`
- **Mô tả vấn đề:** `AuthService.forgotPassword` luôn gửi OTP về hộp thư Gmail đã đăng ký của tài khoản (kể cả khi truyền `req.body.phone`), nhưng `AuthController` vẫn trả về `message: 'Mã xác thực OTP đã được gửi đến số điện thoại của bạn.'`. (Frontend `ForgotPasswordPage.jsx` hiện đã dùng thông báo toast riêng nên người dùng Web không bị lừa, nhưng bản thân payload API đang tự mâu thuẫn).
- **Nguyên nhân:** Chưa cập nhật chuỗi `message` ở tầng Controller khi ngắt kênh SMS giả lập ở tầng Service.
- **Mức độ nghiêm trọng:** **LOW**
- **Ảnh hưởng đến hệ thống:** Bất kỳ client nào hiển thị trực tiếp `res.data.message` từ API sẽ thông báo sai kênh nhận mã OTP.
- **Hướng khắc phục cụ thể:** Sửa `auth.controller.ts:L128-L130` thành thông báo thống nhất: *"Nếu thông tin hợp lệ, mã xác thực OTP đã được gửi về hộp thư email đăng ký của tài khoản."*

#### `FE-02` — Còn 5 ô `<input type="date">` mặc định trình duyệt chưa chuyển sang `VietnameseDatePicker`
- **Tên file & Đường dẫn:** [AddProduct.jsx](../../frontend/src/components/AddProduct.jsx#L922), [AdminAuditPage.jsx](../../frontend/src/pages/admin/AdminAuditPage.jsx#L486-L495), [AdminSystemPage.jsx](../../frontend/src/pages/admin/AdminSystemPage.jsx#L511-L523)
- **Dòng code liên quan:** `AddProduct.jsx:L922`, `AdminAuditPage.jsx:L486, L495`, `AdminSystemPage.jsx:L511, L523`
- **Mô tả vấn đề:** Trong khi `OrdersPage.jsx` và `RevenueBookExport.jsx` đã dùng lịch tiếng Việt `VietnameseDatePicker` (`dd/mm/yyyy`, Thứ Hai → Chủ Nhật), 3 màn hình trên vẫn dùng `<input type="date">` gốc của trình duyệt nên hiện lịch tiếng Anh (`December`, `Su Mo Tu...`, `Clear / Today`) trên máy Windows tiếng Anh.
- **Nguyên nhân:** Chưa thay thế đồng loạt trên các form phụ và trang Admin.
- **Mức độ nghiêm trọng:** **LOW**
- **Ảnh hưởng đến hệ thống:** Giảm nhẹ tính đồng nhất giao diện tiếng Việt.
- **Hướng khắc phục cụ thể:** Thay 5 ô `<input type="date">` còn lại bằng component `<VietnameseDatePicker />` có sẵn tại `src/components/common/VietnameseDatePickers.jsx`.

#### `MOB-10` — Cắt khoảng trắng mật khẩu, tương phản chữ sáng trên nền trắng và thiếu nút bật đèn Flash trên Mobile App
- **Tên file & Đường dẫn:** [LoginModal.tsx](../../App%20mobile/src/components/LoginModal.tsx#L128-L133), [RecentScansSheet.tsx](../../App%20mobile/src/components/RecentScansSheet.tsx#L414-L426), [RestockProposalsModal.tsx](../../App%20mobile/src/components/RestockProposalsModal.tsx#L450-L475), [Header.tsx](../../App%20mobile/src/components/Header.tsx)
- **Dòng code liên quan:** `LoginModal.tsx:L130`, `RecentScansSheet.tsx:L415, L424`, `RestockProposalsModal.tsx:L452, L473`
- **Mô tả vấn đề:** `LoginModal.tsx` xóa dấu cách trong mật khẩu người dùng nhập; một số nhãn phụ trong `RecentScansSheet` và `RestockProposalsModal` dùng mã màu sáng của dark-theme trên nền thẻ trắng `#FFFFFF`; state đèn pin `torch` đã truyền vào `CameraView` nhưng `Header.tsx` không có nút bấm bật/tắt khi quét trong kho tối.
- **Nguyên nhân:** Dư âm chuyển đổi từ giao diện tối sang sáng trên Mobile.
- **Mức độ nghiêm trọng:** **LOW**
- **Ảnh hưởng đến hệ thống:** Người dùng có mật khẩu chứa dấu cách không đăng nhập được trên điện thoại; khó quét mã vạch ở góc kho thiếu sáng.
- **Hướng khắc phục cụ thể:** Giữ nguyên chuỗi mật khẩu gốc trong `LoginModal.tsx`, chỉnh màu chữ phụ về `#475569`/`#1E293B` và thêm nút bật/tắt đèn Flash trên `Header.tsx` hoặc `ScannerOverlay.tsx`.

#### `MOB-11` — Cấu hình `app.json` xin thừa quyền `RECORD_AUDIO`, lặp quyền `CAMERA`, thiếu plugin `expo-notifications` và sai nhãn SDK
- **Tên file & Đường dẫn:** [app.json](../../App%20mobile/app.json#L25-L41), [SettingsModal.tsx](../../App%20mobile/src/components/SettingsModal.tsx#L249)
- **Dòng code liên quan:** `app.json:L25-L30, L33-L41`, `SettingsModal.tsx:L249`
- **Mô tả vấn đề:** Mảng `android.permissions` khai báo cả `"CAMERA"` lẫn `"android.permission.CAMERA"` và xin thêm `"android.permission.RECORD_AUDIO"` dù ứng dụng quét mã không thu âm; mảng `plugins` thiếu `"expo-notifications"`; footer `SettingsModal.tsx:L249` hiển thị `"Expo SDK 57"` trong khi `package.json` chạy Expo SDK `55`.
- **Nguyên nhân:** Quyền mặc định do `expo-camera` (chế độ quay video) sinh ra chưa tắt `recordAudioAndroid: false`.
- **Mức độ nghiêm trọng:** **LOW**
- **Ảnh hưởng đến hệ thống:** Gây nghi ngại quyền riêng tư (xin quyền Micro không cần thiết) khi build APK/AAB độc lập.
- **Hướng khắc phục cụ thể:** Trong `app.json`, cấu hình `"recordAudioAndroid": false` cho plugin `expo-camera`, xóa `"android.permission.RECORD_AUDIO"` và dòng `"CAMERA"` trùng, thêm plugin `"expo-notifications"` và sửa nhãn phiên bản đúng thực tế.

#### `DB-04` — Tài liệu thiết kế `StockPilot_MySQL8_Target_v1.2_Complete_Design.sql` và `frontend/README.md` lỗi thời / bỏ trống
- **Tên file & Đường dẫn:** [StockPilot_MySQL8_Target_v1.2_Complete_Design.sql](../prisma/StockPilot_MySQL8_Target_v1.2_Complete_Design.sql), [README.md](../../frontend/README.md), `d:/stockpilot/__pycache__`
- **Dòng code liên quan:** Toàn tệp
- **Mô tả vấn đề:** File SQL thiết kế mẫu chỉ có 30/38 bảng so với `schema.prisma`; `frontend/README.md` rỗng 0 byte; thư mục gốc còn `__pycache__` chứa 2 file `.pyc`.
- **Nguyên nhân:** Tài liệu tĩnh chưa cập nhật theo các đợt bổ sung tính năng PayOS, OTP đăng ký, Leads và Support Tickets.
- **Mức độ nghiêm trọng:** **LOW**
- **Ảnh hưởng đến hệ thống:** Gây nhầm lẫn khi đối chiếu hồ sơ bàn giao kỹ thuật với cơ sở dữ liệu thực tế.
- **Hướng khắc phục cụ thể:** Xuất lại DDL chuẩn 38 bảng từ `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script`, viết hướng dẫn cài đặt vào `frontend/README.md` và xóa `__pycache__`.

---

## D. CÁC CHỨC NĂNG CÒN THIẾU HOẶC ĐANG ẨN / GIẢ LẬP (PHẦN 11.D)

Dựa trên đối chiếu giữa Backend API, Database Schema và Giao diện Web/Mobile, các chức năng sau đã có một phần trong thiết kế/backend nhưng **chưa hoàn thiện đầu-cuối cho người dùng cuối**:

### Đã xác nhận phạm vi phát triển (Không bắt buộc cho bản bàn giao hiện tại)

1. **Pilot AI Tự hành Đề xuất Nhập kho (`AutonomousRestockService`):** Đã xác nhận chỉ phát triển giao diện trên **App Mobile** (`RestockProposalsModal.tsx`), không triển khai trên Web.
2. **Tích hợp Cổng SMS OTP thật (`sms.service.ts`):** Đang phát triển; bản hiện tại vận hành chính thức qua **Gmail SMTP OTP**.
3. **Thanh toán Ví điện tử MoMo (`pos-momo.service.ts`):** Đang phát triển, chủ ý ẩn khỏi giao diện Web chính thức.
4. **Danh mục ngành hàng cố định (Mục #5):** Chủ ý thiết kế danh mục ngành hàng cố định cho cửa hàng, không mở giao diện thêm/sửa/xóa danh mục độc lập.

### Các phần còn mở theo thiết kế Web / Kiểm thử

5. **Giao diện thao tác Kiểm kê kho (`Stock Takes`) và Xuất hủy / Điều chỉnh kho trên Web:** Backend đã triển khai hoàn chỉnh quy trình 5 API Kiểm kê kho (`POST /stock-takes`, `start`, `PUT counts`, `complete`, `cancel`) và `POST /inventory/outflow`, `POST /inventory/audit`. Tuy nhiên `frontend/src/services/inventoryService.js` hiện **chỉ mới nối `GET /stock-takes` và `GET /stock-takes/:id`**.
6. **Bộ kiểm thử tự động (Unit / Component / E2E Tests) cho Frontend Web và Mobile App:** Hoàn toàn chưa được thiết lập trên cả `frontend` lẫn `App mobile`.

---

## E. CÁC ĐIỂM CHƯA ĐỒNG NHẤT TRONG HỆ THỐNG (PHẦN 2 & PHẦN 11.E)

| STT | Cặp thành phần đối chiếu | Chi tiết mâu thuẫn / Chưa đồng nhất | Bằng chứng tệp & dòng code |
|---|---|---|---|
| 1 | **Frontend Nginx ↔ Backend Local Upload** | *(Đã khắc phục `OPS-01`)* Backend sinh URL ảnh `/api/v1/upload/files/*.jpg`; `frontend/nginx.conf` đã đổi sang `location ^~ /api/` để không bị regex static chặn 404. | `upload.service.ts:L64` ↔ `frontend/nginx.conf:L19` |
| 2 | **Web POS QR ↔ Mobile In-App QR Scanner** | QR trên Web POS chỉ chứa link `exp://...` mở Expo Go (không chứa mã phiên 6 ký tự), nhưng `PairingModal.tsx` trong App Mobile lại có nút hướng dẫn quét QR đó để lấy mã phiên và bị `App.tsx` từ chối. | `PosPage.jsx:L2569` ↔ `PairingModal.tsx:L210` & `App.tsx:L469` |
| 3 | **Backend `/scanner/pair` ↔ Hệ thống RBAC** | *(Đã khắc phục `SEC-01`)* `/scanner/pair` đã được đưa vào sau `authMiddleware`, bắt buộc khớp `session.userId === caller.userId` và không còn phát hành JWT mới. | `sensitive-fields.ts:L85` ↔ `scanner.controller.ts:L86-L139` |
| 4 | **PayOS Architecture ↔ MoMo Architecture** | PayOS lưu khóa mã hóa trong bảng MySQL `store_payment_configs` và gạch nợ nguyên tử có `idempotencyKey`; MoMo lại lưu vào file JSON cục bộ `data/momo-wallet-configs.json`, mượn tạm enum `PaymentProvider.PAYOS` trong DB và thiếu khóa chống trừ kho kép. | `pos-payos.service.ts:L42, L698` ↔ `pos-momo.service.ts:L196, L429, L542` |
| 5 | **`auth.service.ts` ↔ `auth.controller.ts`** | Khi quên mật khẩu bằng SĐT, Service gửi OTP vào Gmail, Frontend báo mở Gmail, nhưng Controller JSON response vẫn trả `message` báo đã gửi về số điện thoại. | `auth.service.ts:L686` ↔ `auth.controller.ts:L128-L130` |
| 6 | **`env.ts` ↔ `.env.example` ↔ `docker-compose.yml`** | Lệch model AI mặc định (`gemini-3.5-flash` vs `gemini-2.5-flash`; `inkling-2-mini` vs `mistral-large`), lệch `AI_PROVIDER` (`gemini` vs `openai`), lệch `TENANT_ROOT_DOMAIN` (3 giá trị khác nhau), lệch cổng `CORS_ORIGIN` (`3000` vs `5173`). | `env.ts:L101, L133-L138` ↔ `.env.example:L9-L49` ↔ `docker-compose.yml:L54` |
| 7 | **Backend CI ↔ Production Docker Compose** | CI kiểm thử trên `mysql:8.4`, Production chạy `mysql:8.0`; Backend dùng Node `24`, Frontend Dockerfile dùng Node `22`. | `backend-ci.yml:L16` ↔ `docker-compose.yml:L17` & `frontend/Dockerfile:L2` |
| 8 | **Prisma Schema ↔ Local MySQL ↔ Design SQL** | `schema.prisma` có 38 bảng (21 migrations), MySQL local mới ở migration 20 (thiếu `maxCostMarkupPct`), còn file SQL thiết kế trong `prisma/` chỉ dừng ở 30 bảng. | `schema.prisma` ↔ Local MySQL ↔ `StockPilot_MySQL8_Target_v1.2_Complete_Design.sql` |
| 9 | **Mobile Health & Push ↔ Backend Endpoints** | Mobile gọi `/api/v1/auth/health` (không tồn tại, 404), so sánh `data.type` chữ thường trong khi Backend bắn chữ HOA (`STOCK_ALERT`, `ALERT_ACK`), và hiện nút Test Push cho Staff dù Backend khóa `SHOP_OWNER`. | `App mobile/src/services/api.ts:L41` & `App.tsx:L264` ↔ `app.ts:L207` & `alert.service.ts:L505` |
| 10 | **Route Alias Kép & Quy ước Đặt tên Role** | Backend mount trùng nhiều cặp đường dẫn (`/pricing` & `/recommendations`, `/historical-sales` & `/import/historical-sales`, `/store-payment-config` & `/store/payment-config`); Backend dùng enum `SHOP_OWNER` còn Frontend chuẩn hóa thành `'store_owner'`. | `app.ts:L258-L270` ↔ `permissions.config.js:L6-L18` |

---

## F. ĐỀ XUẤT CẢI THIỆN THEO THỨ TỰ ƯU TIÊN (PHẦN 11.F)

### Ưu tiên P0 — Các lỗi `CRITICAL` (Đã xong) & Các lỗi `HIGH` ưu tiên xử lý ngay
1. ~~**Vá lỗ hổng `/api/v1/scanner/pair` (`SEC-01`):**~~ **ĐÃ XONG (14/12/2026)** — Bắt buộc `authMiddleware`, ràng buộc `userId`, loại bỏ cấp phát JWT mới, dùng `crypto.randomInt`, gắn `authLimiter` và thêm 4 test hồi quy PASS.
2. ~~**Sửa `frontend/nginx.conf` (`OPS-01`):**~~ **ĐÃ XONG (14/12/2026)** — Đã chuyển sang `location ^~ /api/`.
3. **Siết chặt CORS Production (`SEC-02`):** Gỡ `.vercel.app`, `startsWith('http://localhost')` và `startsWith('http://127.0.0.1')` khỏi nhánh `NODE_ENV === 'production'` trong `backend/src/app.ts`.
4. **Đồng bộ Migration #21 trên MySQL Local (`DB-01`):** Chạy `npx prisma migrate deploy` trên `stockpilot` và `stockpilot_test` để toàn bộ 77/77 bộ test (kể cả 14 bộ test MySQL thực) đều xanh 100%.
5. **Sửa lỗi lộ dữ liệu/push khi Logout Mobile & lỗi UI `StaffPage.jsx` (`MOB-02`, `MOB-03`, `FE-01`):** Xóa toàn bộ state/history + hủy push token + gọi `/auth/logout` khi đăng xuất Mobile; đổi header sticky `StaffPage.jsx` sang `bg-slate-50` không xuyên thấu và tránh nút AI đè khu vực cuối form.

### Ưu tiên P1 — Ổn định Triển khai, Cấu hình & Toàn vẹn Dữ liệu (Ngắn hạn 1–3 ngày)
6. **Khóa cổng CI/CD & Thứ tự `deploy.sh` (`OPS-04`, `OPS-05`, `OPS-02`):** Tạo `frontend/.dockerignore`; thêm `frontend-ci.yml`; buộc `deploy-vps.yml` chỉ chạy sau khi CI xanh; trong `deploy.sh` thực hiện backup DB tự động → chạy `prisma migrate deploy` → khởi chạy container mới → kiểm tra `/api/v1/health/ready`.
7. **Chuẩn hóa `.env.example`, default AI Model & `backup-db.js` (`OPS-07`, `OPS-08`, `OPS-09`):** Sửa default `GEMINI_MODEL` về `gemini-2.5-flash`, sửa placeholder `.env.example` để `npm run dev` chạy được ngay từ đầu, và dùng biến môi trường `MYSQL_PWD` thay cho `-p${password}` trong script backup.
8. **Chống Race Condition cho `AutonomousRestockService` & Bổ sung 3 Index DB (`BE-01`, `DB-02`):** Khóa giao dịch + gắn `idempotency` khi duyệt phiếu nhập AI (hoặc tách bảng riêng) và thêm index cho `stock_items(storeId, barcode)`, `orders(storeId, status, fulfilledAt)`, `return_orders(storeId, createdAt)`.
9. **Đồng bộ Mobile App (`MOB-04`, `MOB-05`, `MOB-06`, `MOB-08`, `MOB-09`):** Chuyển token sang `expo-secure-store`, sửa `testConnection` trỏ `/health/ready`, gỡ nút quét QR ghép nối xung đột, hiển thị nút `Acknowledge` cảnh báo cho nhân viên kho và chuẩn hóa chữ thường cho `notification.data.type`.

### Ưu tiên P2 — Hoàn thiện Tính năng Còn thiếu trên Web (Trung hạn 3–7 ngày)
10. **Bổ sung UI Web cho Đề xuất Nhập kho Tự hành AI** (ngay trên `AlertsPage.jsx` hoặc `Topbar` Notification) và **hoàn thiện UI thực thi Kiểm kê kho (`Stock Takes`)** + Sửa/Xóa Danh mục để khai thác trọn vẹn các API Backend đã viết sẵn.
11. **Quyết định dứt khoát với module MoMo (`BE-02`):** Nếu đưa vào phạm vi bàn giao thì nâng cấp lưu DB + khóa gạch nợ nguyên tử như PayOS; nếu chưa bàn giao ở phiên bản này thì tắt/chặn các route `/pos/momo/*` bằng feature flag để không mở endpoint bán thành phẩm trên Production.

### Ưu tiên P3 — Cải thiện Kiến trúc Dài hạn & Khả năng Bảo trì
12. **Tách nhỏ các God Components trên Frontend (`OrdersPage.jsx`, `PosPage.jsx`, `ProductsPage.jsx`)**, bật code-splitting `React.lazy`, xóa 6 file dead code, bỏ track `data/scanner-sessions.json` khỏi Git, bổ sung bộ test Playwright/Vitest cho các luồng trọng yếu trên Frontend và cập nhật lại file DDL thiết kế 38 bảng cùng `frontend/README.md`.

---

## G. KẾT LUẬN CUỐI CÙNG (PHẦN 11.G)

### Xếp loại tổng thể dự án hiện tại: **KHÁ**

**Cơ sở bằng chứng cho kết luận đánh giá:**

1. **Vì sao dự án vượt xa mức *Trung bình / Kém* (Nền tảng kiến trúc & nghiệp vụ lõi rất vững):**
   - Quy mô hệ thống lớn và thực chất (~**126.500 dòng mã nguồn** trên 3 nền tảng Web, Backend, Mobile), giải quyết trọn vẹn bài toán thực tế của cửa hàng bán lẻ Việt Nam từ POS, VietQR PayOS đa cửa hàng có đối soát HMAC-SHA256, sổ cái kho khóa bi quan `FOR UPDATE` + `Idempotency`, trả hàng hoàn tiền phân bổ chiết khấu chính xác từng đồng (`Decimal(15,2)` — 0 cột `Float`), nhập Excel 2 pha, sổ doanh thu thuế hộ kinh doanh theo múi giờ `+07:00`, Decision Engine v1, Pilot AI có fallback luật tĩnh cho đến trung tâm Quản trị & Bảo mật hệ thống (`AdminOps`).
   - Kết quả chạy kiểm tra thực tế đạt chất lượng biên dịch rất cao: **Backend `lint`, `typecheck`, `build`, `prisma validate` đều PASS 100%**, **63/63 bộ unit & API integration tests (656/656 tests) PASS**, **Frontend `oxlint` và `vite build` PASS 100%**, **Mobile `tsc --noEmit` PASS 100%**, và toàn bộ 37 truy vấn Raw SQL đều được tham số hóa chống SQL Injection hoàn toàn.

2. **Điểm còn cần xử lý để đạt mức *Tốt* hoàn toàn:**
   - **2 lỗi `CRITICAL` (`SEC-01` leo thang đặc quyền qua `/scanner/pair` và `OPS-01` Nginx chặn ảnh local `.jpg/.png/.gif`) đã được vá và kiểm chứng xong ngày `14/12/2026`.**
   - Còn **10 vấn đề mức `HIGH`** cần hoàn thiện nốt: mở rộng quá mức CORS Production (`SEC-02`), chưa chạy migration thứ 21 trên MySQL local (`DB-01`), nguy cơ race condition ở `AutonomousRestockService` & `PosMomoService` (`BE-01`, `BE-02`), rò rỉ thông báo/state khi đăng xuất trên điện thoại dùng chung (`MOB-02`, `MOB-03`, `MOB-04`, `MOB-05`) và lỗ hổng quy trình CD/Backup (`OPS-02`, `OPS-04`, `OPS-05`, `OPS-07`, `OPS-09`).

> [!TIP]
> Hai điểm chặn `CRITICAL` nhất đã được đóng hoàn toàn. Chỉ cần xử lý tiếp nhóm **`HIGH`** còn lại (CORS Production, chạy migration #21 local, Mobile logout/push-token và cổng CI/CD + `deploy.sh`), hệ thống sẽ đạt chuẩn **TỐT** để bàn giao và vận hành ổn định trong thực tế.
