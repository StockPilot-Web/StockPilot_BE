# Hướng dẫn Thực nghiệm Tầng 4 — QLoRA Fine-Tuning trên Google Colab (GPU T4)

Tài liệu này hướng dẫn từng bước chạy thực nghiệm **Tầng 4 (Domain-Specific Fine-Tuning)** cho dự án **StockPilot** trên GPU T4 miễn phí của Google Colab để lấy **biểu đồ Loss Curve, bảng giảm Perplexity, so sánh Before/After và LoRA/GGUF adapter** đưa vào Báo cáo Đồ án tốt nghiệp.

---

## 1. Thành phần đã chuẩn bị sẵn

| Thành phần | Đường dẫn | Mục đích |
| :--- | :--- | :--- |
| Script tạo dữ liệu sạch | `backend/scripts/prepare-finetune-dataset.ts` | Lọc nhiễu STT/email cá nhân, bổ sung dữ liệu StockPilot v1.3 và tách tỷ lệ 85/15 |
| Tập huấn luyện (149 mẫu) | `backend/data/fine-tune-train.jsonl` | Cặp hội thoại ChatML sạch dùng để fine-tune QLoRA |
| Tập kiểm định (26 mẫu) | `backend/data/fine-tune-eval.jsonl` | Tập giữ lại độc lập để đo Validation Loss & Perplexity |
| Notebook Google Colab | `backend/docs/StockPilot_Tier4_Colab_FineTuning.ipynb` | Pipeline tự động: đo Baseline → Train QLoRA → Vẽ biểu đồ 300 DPI → Xuất LoRA/GGUF |

---

## 2. Các bước chạy trên Google Colab (khoảng 10–15 phút)

1. Mở [Google Colab](https://colab.research.google.com/), chọn **File → Upload notebook** và tải file `backend/docs/StockPilot_Tier4_Colab_FineTuning.ipynb` lên.
2. Bật GPU miễn phí: **Runtime → Change runtime type → Hardware accelerator: `T4 GPU` → Save**.
3. Chọn **Runtime → Run all** (hoặc chạy từng cell từ 1 đến 8):
   - Ở **Bước 2**, bấm nút **Choose Files** và chọn 2 file:
     - `backend/data/fine-tune-train.jsonl`
     - `backend/data/fine-tune-eval.jsonl`
4. Chờ khoảng 6–10 phút cho Colab cài Unsloth, tải `Qwen2.5-3B-Instruct-bnb-4bit`, train QLoRA (`r=16, alpha=32`, 3–4 epochs tự điều chỉnh theo số mẫu) và vẽ biểu đồ.
5. Ở **Bước 8**, trình duyệt tự tải về file nén **`stockpilot_tier4_results.zip`** gồm đầy đủ:
   - `stockpilot_loss_curve.png` (Biểu đồ Training Loss & Validation Loss 300 DPI)
   - `stockpilot_base_vs_finetuned.png` (So sánh Base Model vs Fine-Tuned về Eval Loss & Perplexity)
   - `experiment_results_summary.json` (Thông số phần cứng, VRAM đỉnh, thời gian train, % giảm Loss/PPL)
   - `stockpilot_before_after_samples.md` (So sánh câu trả lời thực tế Trước vs Sau khi fine-tune)
   - `stockpilot_qwen25_3b_lora/` (Trọng số LoRA adapter đã huấn luyện)

> **Ghi chú kiến trúc khi bảo vệ:** Trong hệ thống Production thực tế, StockPilot vẫn dùng **Multi-Provider Cloud LLM (Gemini / OpenAI / NVIDIA) kết hợp SQLite FTS5 + 768-dim Vector Vault và Rules Fallback** để đảm bảo tốc độ và không phụ thuộc GPU trên VPS. Thực nghiệm QLoRA/GGUF này đóng vai trò kiểm chứng khả năng chuyên biệt hóa mô hình ngôn ngữ cho miền bán lẻ Việt Nam.
