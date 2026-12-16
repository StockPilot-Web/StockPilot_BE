# TỔNG HỢP TÀI LIỆU MARKDOWN (`backend/docs/`) — DỰ ÁN STOCKPILOT

Tài liệu này giải thích ngắn gọn **từng file `.md`** hiện có trong thư mục `d:/stockpilot/backend/docs/`, phân nhóm theo mục đích sử dụng để dễ tra cứu khi phát triển, kiểm tra hoặc bảo vệ đồ án.

---

## 1. Tài liệu Kiểm toán, Hiện trạng & Bàn giao

| Tên file | Số dòng | File này dùng để làm gì? |
|---|---|---|
| [full_system_audit_report.md](./full_system_audit_report.md) | 633 | **Báo cáo kiểm toán toàn diện (Full System Audit)** của toàn bộ hệ thống (Backend, Frontend Web, Mobile App, MySQL/Prisma, Docker/CI-CD): tổng quan kiến trúc, ma trận 26 chức năng, 8 quy trình nghiệp vụ, kết quả chạy test/build, danh sách lỗi theo mức `CRITICAL`/`HIGH`/`MEDIUM`/`LOW`, các điểm chưa đồng nhất và đề xuất cải thiện. |
| [FRONTEND_HANDOVER.md](./FRONTEND_HANDOVER.md) | 411 | **Tài liệu bàn giao tích hợp API cho Frontend**: hướng dẫn cấu hình môi trường, chạy Backend local, cơ chế Multi-tenant và chi tiết các endpoint/payload để Frontend gọi API. |
| [KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md) | 39 | **Các giới hạn hiện tại đã xác minh trong code**: mô tả những ràng buộc kỹ thuật của phiên bản hiện tại (xuất CSV dựng trong RAM, giới hạn SKU của Decision Engine, cơ chế chạy job nền, phạm vi POS/thanh toán/tính năng bổ trợ). |

---

## 2. Tài liệu Kiến trúc, API, Nghiệp vụ & Bảo mật

| Tên file | Số dòng | File này dùng để làm gì? |
|---|---|---|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | 92 | **Kiến trúc hệ thống Backend**: giải thích mô hình Modular Monolith tại `src/app.ts`, các tầng `Routes → Schema → Controller → Service`, danh sách module, ranh giới transaction và cơ chế cô lập dữ liệu theo `storeId`. |
| [api.md](./api.md) | 86 | **Đặc tả hợp đồng API (API Contract)**: quy ước `/api/v1`, múi giờ `+07:00`, cấu trúc JSON trả về chuẩn (`{ success, data, error }`), cơ chế chống trùng lặp `Idempotency-Key` và danh mục các endpoint chính. |
| [BUSINESS_RULES.md](./BUSINESS_RULES.md) | 108 | **Quy tắc nghiệp vụ cốt lõi (Business Rules)**: tổng hợp các quy tắc bất biến đối chiếu trực tiếp từ code/DB như tồn kho không âm (`INV-001`), giữ chỗ (`INV-002`), kiểm kê kho, cô lập đa cửa hàng, tài khoản/nhân sự và sản phẩm. |
| [security.md](./security.md) | 75 | **Tài liệu bảo mật hệ thống**: mô tả cơ chế JWT, Refresh Token Rotation, mật khẩu/khôi phục tài khoản, phân quyền theo vai trò (RBAC), kiểm tra nóng `isActive` và cô lập dữ liệu giữa các cửa hàng. |
| [stockpilot_database_schema_design.md](./stockpilot_database_schema_design.md) | 467 | **Tài liệu thiết kế Cơ sở dữ liệu MySQL**: phân tích chi tiết toàn bộ **38 bảng** trích xuất từ `prisma/schema.prisma`, gồm khóa chính (PK), khóa ngoại (FK), chỉ mục và phân hệ dữ liệu. |

---

## 3. Tài liệu Trí tuệ nhân tạo (Pilot AI & Fine-Tuning)

| Tên file | Số dòng | File này dùng để làm gì? |
|---|---|---|
| [stockpilot_ai_full_architecture_v2.md](./stockpilot_ai_full_architecture_v2.md) | 12 | **Sơ đồ kiến trúc toàn diện AI StockPilot (7 tầng, bản v2)**: mô tả luồng Runtime Chat (`conversationId`, `ai_interactions`, bộ nhớ `32 FAQ` trong `ai-knowledge.json`, cô lập dữ liệu giữa các shop) kèm pipeline huấn luyện Tier 4 và hình minh họa tổng thể. |
| [stockpilot_ai_architecture_diagram.md](./stockpilot_ai_architecture_diagram.md) | 5 | **Sơ đồ luồng xử lý AI Runtime**: hiển thị sơ đồ đi từ lúc người dùng đặt câu hỏi đến lúc hệ thống xử lý, hiển thị và lưu trữ kết quả. |
| [ai_upgrade_feasibility_report.md](./ai_upgrade_feasibility_report.md) | 157 | **Báo cáo đánh giá tính khả thi nâng cấp AI**: phân tích ưu/nhược điểm và lộ trình áp dụng các tầng công nghệ nâng cao (Multi-Agent, bộ nhớ/RAG, fine-tuning...) trên nền tảng Node.js/TypeScript hiện tại. |
| [TIER4_COLAB_FINETUNING_GUIDE.md](./TIER4_COLAB_FINETUNING_GUIDE.md) | 34 | **Hướng dẫn thực nghiệm Fine-Tuning Tầng 4 (QLoRA trên Google Colab GPU T4)**: hướng dẫn chạy notebook `StockPilot_Tier4_Colab_FineTuning.ipynb` trong ~10–15 phút để lấy Loss Curve, bảng Perplexity, so sánh Before/After và adapter LoRA/GGUF cho báo cáo đồ án. |

---

## 4. Tài liệu Kế hoạch, Lộ trình & Ghi nhận Quyết định (ADR)

| Tên file | Số dòng | File này dùng để làm gì? |
|---|---|---|
| [next-steps.md](./next-steps.md) | 79 | **Kế hoạch & hợp đồng dữ liệu triển khai (Sprint 3–4)**: đặc tả công thức ROP/Z-score, hợp đồng dữ liệu cho Decision Engine, phân loại cảnh báo (Alerts), Pilot AI và nhập Excel/CSV. |
| [SCALABILITY_PLAN.md](./SCALABILITY_PLAN.md) | 30 | **Kế hoạch mở rộng quy mô lên 1.000 cửa hàng**: mục tiêu SLA (p95 đọc/ghi, pool CSDL, hàng đợi), kết quả khảo sát bottleneck (polling, cache, index) và các giai đoạn tối ưu. |
| [SCALABILITY_TODO.md](./SCALABILITY_TODO.md) | 13 | **Checklist công việc mở rộng quy mô**: danh sách việc đã làm (như `DATABASE_POOL_SIZE`, SQL aggregation cho báo cáo/thuế) và việc còn lại (thêm composite index, tối ưu polling/cache...). |
| [decisions.md](./decisions.md) | 31 | **Bảng ghi nhận các quyết định nghiệp vụ giả định (D1–D9)**: tổng hợp những lựa chọn kỹ thuật tạm thời trong lúc chưa có biên bản chốt chính thức từ nhóm để dễ rà soát/điều chỉnh. |

### Thư mục con [`decisions/`](./decisions/) — Các bản ghi Quyết định Kiến trúc (ADR)
| Tên file | Nội dung chính |
|---|---|
| [001-modular-monolith.md](./decisions/001-modular-monolith.md) | **ADR-001:** Chọn kiến trúc Modular Monolith TypeScript (`src/modules`) thay vì tách microservices sớm. |
| [002-mysql-prisma.md](./decisions/002-mysql-prisma.md) | **ADR-002:** Chọn MySQL 8 / InnoDB làm CSDL chính và Prisma ORM kèm `prisma/migrations` quản lý lịch sử schema. |
| [003-deterministic-decision-engine.md](./decisions/003-deterministic-decision-engine.md) | **ADR-003:** Giữ Decision Engine chạy tất định (deterministic) bằng công thức TypeScript để kết quả ổn định, lặp lại được. |
| [004-store-isolation.md](./decisions/004-store-isolation.md) | **ADR-004:** Mô hình dùng chung DB/Schema nhưng bắt buộc cô lập & phân quyền mọi dữ liệu cửa hàng theo `storeId`. |
| [005-ai-explanation-only.md](./decisions/005-ai-explanation-only.md) | **ADR-005:** Giới hạn Trợ lý AI ở vai trò giải thích & đọc dữ liệu (explanation-only, read-only), không tự ý sửa ngầm trạng thái hệ thống. |

---

## 5. Ghi chú thêm các tệp không phải `.md` trong `backend/docs/`
- `StockPilot_Document_Update_Guide_POS_PayOS_Subdomain.docx`: Tài liệu Word hướng dẫn cập nhật luồng POS, PayOS và Subdomain.
- `StockPilot_Tier4_Colab_FineTuning.ipynb`: Notebook Colab chạy thực nghiệm fine-tuning QLoRA Tầng 4.
- `postman/`: Thư mục chứa collection/môi trường Postman để test API.
