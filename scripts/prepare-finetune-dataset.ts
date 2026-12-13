import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { classifyQueryIntent } from '../src/modules/assistant/ai-memory.service';
import { EXTENDED_DOMAIN_PAIRS } from './finetune-domain-corpus';

dotenv.config();

const SYSTEM_PROMPT =
  'Bạn là Trợ lý AI Cố vấn Bán lẻ thông minh của StockPilot (Pilot AI). Hãy tư vấn chính xác, chuyên nghiệp bằng tiếng Việt dựa trên dữ liệu thực tế của cửa hàng; tuân thủ phân quyền RBAC (không tiết lộ giá vốn/doanh thu/lợi nhuận cho nhân viên kho) và luôn yêu cầu chủ cửa hàng xác nhận trước khi áp dụng thay đổi giá hoặc nhập kho.';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface FineTuneRecord {
  messages: ChatMessage[];
}

interface KnowledgeEntry {
  id?: string;
  question?: string;
  answer?: string;
  category?: string;
}

interface CuratedPair {
  topic: string;
  user: string;
  assistant: string;
}

const DATA_DIR = path.resolve(__dirname, '../data');
const KNOWLEDGE_PATH = path.join(DATA_DIR, 'ai-knowledge.json');
const RAW_FINETUNE_PATH = path.join(DATA_DIR, 'fine-tune-dataset.jsonl');
const TRAIN_OUT_PATH = path.join(DATA_DIR, 'fine-tune-train.jsonl');
const EVAL_OUT_PATH = path.join(DATA_DIR, 'fine-tune-eval.jsonl');

// Remove noisy voice-STT glitches, off-topic tests, stale tax claims, or ad-hoc dev chat logs.
const NOISE_OR_PII_PATTERN =
  /ukraine|israel|ghiền mì gõ|phở bò|mẹ con nâu|chỉnh gió|cửa hòn|hình on|đã được bón|bón vào|bón thống|hóa 17|hãy đòi đợi|chào bọn|cây ốc việt|phần mềm của bọn|ký ốc việt|@gmail\.com|minh hiếu|43 trần cao vân|hiện chưa tích hợp dữ liệu cụ thể về các khoản thuế|chcc?hao|hKho|thực tập cho bán đồ|ờ,\s*hộp|alo |dân thu thông bạc|lợi nhuận đoạt|lợi dụng đọt|đồ đã bóng|hôm nay là ngày|kiot ?việt|biến động của|mua hỡ|ngày sinh của|tình hình kinh tế|dữ liệu thế|nhân viên trần minh hiếu|những sản phẩm bán chạy ở tháng tám|so sánh tháng 6|tháng trước bán được|tháng nào doanh thu|số liệu của tháng 7|số liệu kinh doanh tháng 10|danh thu cho tôi bàn|tôi muốn phân tích dữ liệu tháng 7|hãy tổng quan|tôi muốn\.\.\.|nấu phở|sản phẩm nào sắp hết trong kho|rủi ro đọng vốn|báo cáo doanh thu và lợi nhuận tuần này|bán lỗ hoặc biên lợi nhuận thấp|top 5 sản phẩm bán chạy nhất tuần này|bán chạy trong tháng|chiến dịch kinh doanh tốt nhất|tăng doanh thu và đẩy mạnh bán mì|biên lợi nhuận$|làm sao để thu hút khách|lam sao de tang doanh so|chào bạn|^xin chào!?$|^hello$|chủ nhật|hà hội giá khác|tôi muốn họ tháng 7|lệnh tiền kết cuối ca|lệ tiền các cuối ca|biểu đồ trực quan về số liệu của tháng 8|mặt hàng nào sắp hết trong kho và cần nhập gấp/i;

function sanitizeRecord(user: string, assistant: string): { user: string; assistant: string } | null {
  const q = user.trim();
  const a = assistant.trim();
  if (q.length < 8 || a.length < 40) return null;
  if (NOISE_OR_PII_PATTERN.test(q) || NOISE_OR_PII_PATTERN.test(a)) return null;
  if (/bị ngắt quãng|bỏ ngỏ|không liên quan đến danh mục/i.test(a)) return null;
  return { user: q, assistant: a };
}

/**
 * Strict tenant-safety filter for production/raw chat logs (`ai_interactions` & `fine-tune-dataset.jsonl`):
 * keeps ONLY general static workflow/feature Q&A and rejects any store-specific figures, order codes,
 * SKUs, dates, contact info, or live inventory/revenue snapshots.
 */
function isSafeGeneralRawLog(question: string, answer: string): boolean {
  if (classifyQueryIntent(question) !== 'STATIC_KNOWLEDGE') return false;

  const combined = `${question}\n${answer}`;
  if (/xin lỗi|lỗi hệ thống|không thể xử lý|timeout|chưa được cấu hình|hết hạn mức|không được phép|giới hạn phân quyền/i.test(answer)) {
    return false;
  }
  if (/(?:\d{1,3}(?:[.,]\d{3})+|\d+)\s*(?:đ|vnđ|vnd|triệu|nghìn|ngàn|tỷ)(?=$|[\s.,;:!?()[\]])/i.test(combined)) {
    return false;
  }
  if (/#?(?:POS|ORD|HD|RET|MOMO|PAYOS)[-_ ]?[A-Z0-9]{3,}/i.test(answer)) {
    return false;
  }
  if (/\b(?:SP|SKU)[-_]?\d+\b/i.test(combined)) {
    return false;
  }
  if (/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b/.test(answer)) {
    return false;
  }
  if (/\b0\d{8,10}\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(combined)) {
    return false;
  }
  if (/cửa hàng (?:của )?(?:bạn|anh\/chị) hiện (?:có|đang|đạt)|tổng doanh thu thực tế|giá trị tồn kho|doanh thu thuần|biên lợi nhuận gộp/i.test(answer)) {
    return false;
  }
  if (/^\|.*\|$/m.test(answer) && /\d/.test(answer)) {
    return false;
  }
  return true;
}

async function loadMysqlInteractions(): Promise<Array<{ user: string; assistant: string }>> {
  if (!process.env.DATABASE_URL) {
    console.log('ℹ️  DATABASE_URL chưa cấu hình — bỏ qua bước đọc MySQL ai_interactions.');
    return [];
  }

  const prisma = new PrismaClient();
  try {
    const rows = await prisma.aiInteraction.findMany({
      where: {
        status: 'SUCCESS',
        questionText: { not: null },
        responseText: { not: null },
      },
      select: {
        questionText: true,
        responseText: true,
        contextSummaryJson: true,
      },
      take: 5000,
      orderBy: { createdAt: 'desc' },
    });

    const cleanPairs: Array<{ user: string; assistant: string }> = [];
    let skippedNonChat = 0;
    let skippedStoreOrNoise = 0;

    for (const row of rows) {
      const summary = row.contextSummaryJson as { feature?: string } | null;
      if (summary?.feature && summary.feature !== 'CHAT') {
        skippedNonChat += 1;
        continue;
      }
      const q = row.questionText || '';
      const a = row.responseText || '';
      const sanitized = sanitizeRecord(q, a);
      if (!sanitized || !isSafeGeneralRawLog(sanitized.user, sanitized.assistant)) {
        skippedStoreOrNoise += 1;
        continue;
      }
      cleanPairs.push(sanitized);
    }

    console.log(
      `🗄️  MySQL ai_interactions: đọc ${rows.length} dòng | bỏ ${skippedNonChat} non-chat, ${skippedStoreOrNoise} dòng chứa số liệu shop/nhiễu | giữ ${cleanPairs.length} câu sạch.`
    );
    return cleanPairs;
  } catch (err) {
    console.warn('⚠️  Không thể đọc MySQL ai_interactions (tiếp tục với nguồn local):', (err as Error).message);
    return [];
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Curated domain pairs covering StockPilot architecture: Multi-Agent (Inventory, Pricing, Strategy),
 * Decision Engine V2 (DOC, ROP, Margin Floor), Dual Payments (PayOS + MoMo), Mobile Expo Scanner,
 * Household Tax Support, RBAC Safety Guardrails, and Autonomous Restock Approval.
 */
const CURATED_PAIRS: CuratedPair[] = [
  // === 1. Inventory, ROP, DOC & Stockout ===
  {
    topic: 'inventory_rop',
    user: 'Công thức tính Điểm đặt hàng lại (ROP) trong StockPilot hoạt động như thế nào?',
    assistant:
      'StockPilot Decision Engine tính **Điểm đặt hàng lại (ROP)** dựa trên tốc độ tiêu thụ trung bình ngày (`avgDailyDemand`), thời gian chờ giao hàng (`leadTimeDays`) và lượng tồn kho an toàn (`safetyStock`):\n\n' +
      '$$ROP = (\\text{avgDailyDemand} \\times \\text{leadTimeDays}) + \\text{safetyStock}$$\n\n' +
      'Khi tổng tồn kho khả dụng giảm xuống bằng hoặc thấp hơn ngưỡng `ROP`, hệ thống tự động tạo cảnh báo nhập hàng ở màn hình **Cảnh báo rủi ro** và đề xuất số lượng nhập bổ sung để cửa hàng không bị đứt hàng giữa chừng.',
  },
  {
    topic: 'inventory_doc',
    user: 'Chỉ số DOC (Days of Coverage) nghĩa là gì và bao nhiêu ngày thì an toàn?',
    assistant:
      '**DOC (Days of Coverage — Số ngày bao phủ tồn kho)** cho biết lượng hàng hiện tại đủ bán trong bao nhiêu ngày nữa nếu tốc độ bán giữ nguyên:\n\n' +
      '$$DOC = \\frac{\\text{Tồn kho hiện tại}}{\\text{Tốc độ bán trung bình/ngày}}$$\n\n' +
      '- **DOC < lead time (thường < 3 ngày):** Nguy cơ **cháy hàng (Stockout)** rất cao — cần nhập hàng gấp.\n' +
      '- **DOC từ 7 đến 30 ngày:** Vùng vận hành **ổn định** đối với hàng tiêu dùng nhanh.\n' +
      '- **DOC > 60 ngày (hoặc không có đơn mới):** Dấu hiệu **tồn kho quá mức / hàng chậm luân chuyển**, nên cân nhắc xả hàng hoặc tạo combo kích cầu.',
  },
  {
    topic: 'inventory_stockout_action',
    user: 'Cửa hàng đang có 3 mặt hàng báo đỏ hết hàng, tôi nên xử lý theo thứ tự nào?',
    assistant:
      'Để xử lý hiệu quả 3 mặt hàng đang báo đỏ (**STOCKOUT / CRITICAL**), anh/chị nên ưu tiên theo **3 bước** sau:\n\n' +
      '1. **Ưu tiên mã bán chạy & bán kèm cao:** Nhập trước các sản phẩm có `avgDailyDemand` cao hoặc thường mua kèm với mặt hàng khác (tránh mất luôn doanh số giỏ hàng).\n' +
      '2. **Kiểm tra đề xuất nhập tự động (Autonomous Restock):** Vào mục **Đề xuất nhập hàng** trên Web hoặc App Mobile để duyệt nhanh số lượng gợi ý từ Pilot AI.\n' +
      '3. **Đối chiếu lại tồn thực tế:** Nếu nghi ngờ thất thoát hoặc lệch số liệu, mở **Kiểm kê (StockTake)** kiểm đếm lại quầy trước khi chốt đơn nhập mới.',
  },
  {
    topic: 'inventory_dead_stock',
    user: 'Làm sao nhận biết hàng chết (Dead Stock) gây đọng vốn trong kho?',
    assistant:
      'StockPilot xác định **Dead Stock (Hàng chậm luân chuyển / ứ đọng)** dựa trên 3 tín hiệu từ `DecisionEngineService`:\n\n' +
      '- **Số ngày không phát sinh giao dịch bán** vượt ngưỡng cấu hình (mặc định > 30 ngày với hàng FMCG).\n' +
      '- **DOC cực cao** hoặc `avgDailyDemand = 0` trong khi lượng tồn (`quantityOnHand`) còn lớn.\n' +
      '- **Giá trị vốn bị giam (`stockValue`)** chiếm tỷ trọng cao trong tổng vốn kho.\n\n' +
      'Chủ cửa hàng có thể lọc trạng thái **SLOW_MOVING / OVERSTOCK** tại tab **Cảnh báo**, sau đó xem gợi ý giảm giá có bảo vệ biên lợi nhuận ở tab **Gợi ý giá bán**.',
  },
  {
    topic: 'inventory_stocktake',
    user: 'Quy trình thực hiện một phiên kiểm kê kho (StockTake) đúng chuẩn trên StockPilot?',
    assistant:
      'Quy trình **Kiểm kê kho (StockTake)** gồm 4 trạng thái chuẩn hóa nhằm đảm bảo minh bạch thẻ kho:\n\n' +
      '1. **Tạo phiếu kiểm kê (Create):** Chọn kho cần kiểm kê và danh sách SKU cần đếm (hoặc toàn bộ kho).\n' +
      '2. **Bắt đầu đếm (Start):** Hệ thống chốt ảnh chụp tồn sổ sách tại thời điểm mở phiên.\n' +
      '3. **Nhập số lượng thực đếm (Count):** Nhân viên kho dùng máy quét/App Mobile kiểm đếm số thực tế ngoài kệ.\n' +
      '4. **Hoàn tất (Complete):** Hệ thống tự tính chênh lệch và ghi bút toán điều chỉnh vào bảng bất biến `stock_movements` (hoặc chọn **Hủy** nếu phiên kiểm kê có sai sót chưa muốn chốt).',
  },
  {
    topic: 'inventory_ledger',
    user: 'Thẻ kho (Stock Movement Ledger) dùng để làm gì và có sửa tay lịch sử được không?',
    assistant:
      '**Thẻ kho (`stock_movements`)** ghi nhận toàn bộ biến động nhập (`INFLOW`), xuất bán (`OUTFLOW`), trả hàng hoàn kho (`RETURN_RESTOCK`), và điều chỉnh kiểm kê (`ADJUSTMENT`) kèm mã tham chiếu, thời gian và người thực hiện.\n\n' +
      'Theo thiết kế kiểm toán dữ liệu, các dòng **thẻ kho là bất biến (immutable)** — không thể xóa hoặc sửa lùi thời gian. Nếu nhập sai số lượng, bạn phải tạo bút toán điều chỉnh ngược hoặc hoàn tất phiên kiểm kê mới để hệ thống lưu vết đối soát.',
  },
  {
    topic: 'inventory_negative_guard',
    user: 'Nếu thu ngân bán vượt quá số lượng tồn kho hiện có thì hệ thống xử lý thế nào?',
    assistant:
      'StockPilot khóa giao dịch ở tầng `$transaction` của Prisma và chạy kiểm tra **không cho phép tồn kho âm (`InsufficientStockError`)**:\n\n' +
      '- Nếu số lượng đặt mua vượt quá `inventory_balances.quantity` hiện có trong kho mặc định, đơn hàng/giao dịch POS sẽ bị từ chối ngay kèm thông báo thiếu hàng cụ thể.\n' +
      '- Nhờ vậy, số dư tồn kho thực tế và sổ thẻ kho luôn khớp tuyệt đối, tránh bán khống.',
  },
  {
    topic: 'inventory_near_expiry',
    user: 'Cửa hàng tạp hóa hay có bánh kẹo, sữa sắp hết hạn, cách xử lý tồn kho hợp lý nhất?',
    assistant:
      'Đối với hàng tiêu dùng nhanh gần hạn sử dụng (cận date), anh/chị nên phối hợp **3 biện pháp**:\n\n' +
      '1. **Áp dụng nguyên tắc FEFO (First Expired, First Out):** Đẩy các lô hạn ngắn ra hàng đầu trên kệ thu ngân.\n' +
      '2. **Giảm giá có sàn biên lợi nhuận:** Dùng **Gợi ý giá bán** thiết lập mức giảm vừa đủ để xả hết trước hạn 14–21 ngày (thu hồi vốn gốc thay vì bỏ hàng 100%).\n' +
      '3. **Ghép Combo bán kèm:** Kèm sản phẩm cận date vào combo với mặt hàng bán chạy (ví dụ mua nước giải khát tặng/giảm giá bánh).',
  },
  {
    topic: 'inventory_overstock_causes',
    user: 'Vì sao kho của tôi thường xuyên bị tồn cao ở một số mã gia vị?',
    assistant:
      'Tình trạng tồn kho cao kéo dài ở nhóm gia vị thường do **3 nguyên nhân phổ biến**:\n\n' +
      '1. **Nhập theo cảm tính / chiết khấu sỉ quá lớn** mà chưa đối chiếu tốc độ bán 30 ngày (`avgDailyDemand`).\n' +
      '2. **Đứt gãy mặt hàng bán kèm:** Ví dụ hết xúc xích/mì gói khiến sức mua tương ớt, nước chấm giảm theo.\n' +
      '3. **Ngưỡng Max Stock chưa cấu hình chặt:** Dẫn đến nhân viên nhập thêm dù tồn cũ vẫn còn phủ quá 45–60 ngày.\n\n' +
      'Anh/chị nên bật cảnh báo **OVERSTOCK** trong cấu hình Decision Engine để hệ thống nhắc dừng nhập đúng lúc.',
  },
  {
    topic: 'inventory_safety_stock',
    user: 'Nên đặt Safety Stock (tồn kho an toàn) bằng bao nhiêu ngày bán hàng?',
    assistant:
      'Thông thường với cửa hàng tạp hóa/tiện lợi tại Việt Nam:\n\n' +
      '- **Hàng thiết yếu quay vòng nhanh** (mì gói, nước suối, sữa hộp): Đặt `safetyStock` tương đương **3–5 ngày bán**.\n' +
      '- **Hàng giao từ nhà phân phối ở xa** (`leadTimeDays` từ 4–7 ngày): Đặt tối thiểu **5–7 ngày bán** để bù rủi ro kẹt đơn.\n' +
      '- **Hàng chậm luân chuyển / giá trị cao:** Chỉ nên giữ **1–2 ngày** hoặc nhập theo đơn để giải phóng dòng tiền.',
  },

  // === 2. Pricing Decision Engine & Margin Protection ===
  {
    topic: 'pricing_margin_floor',
    user: 'Cơ chế bảo vệ biên lợi nhuận tối thiểu (Minimum Margin Floor) hoạt động ra sao?',
    assistant:
      '**Minimum Margin Floor** là hàng rào an toàn trong `PricingEvaluator` nhằm ngăn AI hoặc nhân viên giảm giá quá sâu dẫn đến bán lỗ:\n\n' +
      '- Công thức tính giá sàn: `minAllowedPrice = costPrice / (1 - minMarginRatio)` (kết hợp `minMarginPct` của cửa hàng và cấu hình riêng của từng SKU).\n' +
      '- Mọi khuyến nghị giảm giá để xả hàng tồn cao đều bị chặn không được thấp hơn `minAllowedPrice`.\n' +
      '- Ngoài ra, mức tăng/giảm mỗi lần còn bị giới hạn theo biên độ tối đa (`maxPriceChangePct`) để tránh sốc giá với khách hàng quen.',
  },
  {
    topic: 'pricing_maintain',
    user: 'Tại sao nhiều sản phẩm hệ thống chỉ đề xuất MAINTAIN (giữ nguyên giá)?',
    assistant:
      'Decision Engine chủ động trả về kết quả **`MAINTAIN` (Giữ nguyên giá)** trong các trường hợp sau nhằm đảm bảo an toàn:\n\n' +
      '1. **Dữ liệu lịch sử bán còn ít** (chưa đủ ngày quan sát hoặc biến động đơn hàng bất thường nên độ tin cậy chưa cao).\n' +
      '2. **Biên lợi nhuận và tốc độ quay vòng đang cân bằng:** Tăng giá có thể làm tụt sức mua, còn giảm giá là không cần thiết.\n' +
      '3. **Giá hiện tại đã sát giá sàn bảo vệ (`minAllowedPrice`)** nhưng chưa có cơ sở tăng giá mà không mất khách.',
  },
  {
    topic: 'pricing_approval_flow',
    user: 'AI có tự động đổi giá bán trên máy POS mà không hỏi tôi không?',
    assistant:
      '**Không.** StockPilot tuân thủ nghiêm ngặt nguyên tắc **Human-in-the-loop (AI chỉ đề xuất — Chủ cửa hàng quyết định)**:\n\n' +
      '- `PricingEvaluator` và Trợ lý AI **không bao giờ tự ý sửa** giá bán trong cơ sở dữ liệu.\n' +
      '- Tất cả gợi ý đều nằm ở trạng thái chờ duyệt (`PENDING`) trong mục **Gợi ý giá bán**.\n' +
      '- Chỉ khi **Chủ cửa hàng** bấm **Chấp nhận**, **Từ chối**, hoặc **Điều chỉnh giá tự chọn**, hệ thống mới cập nhật giá mới và lưu vết đầy đủ vào lịch sử giá (`price_histories`).',
  },
  {
    topic: 'pricing_increase_strategy',
    user: 'Khi nào hệ thống đề xuất TĂNG giá bán lẻ và tăng khoảng bao nhiêu thì hợp lý?',
    assistant:
      'StockPilot đề xuất tăng giá nhẹ khi sản phẩm hội tụ đồng thời **3 điều kiện**:\n\n' +
      '1. **Biên lợi nhuận hiện tại thấp hơn ngưỡng mục tiêu** (`minMarginPct`) hoặc giá vốn nhập lô mới vừa tăng.\n' +
      '2. **Sức mua ổn định / nhu cầu cao** (`avgDailyDemand` tốt, không có dấu hiệu tồn ứ).\n' +
      '3. **Tồn kho ở mức vừa phải**, không cần đẩy xả.\n\n' +
      'Hệ thống thường gợi ý tăng từng bước nhỏ (**2%–8%** và làm tròn đẹp theo mệnh giá tiền Việt, ví dụ 500 đ hoặc 1.000 đ) để tối ưu lãi gộp mà khách hàng không bị phản ứng mạnh.',
  },
  {
    topic: 'pricing_markdown_combo',
    user: 'Hàng tồn kho lớn quá, nên giảm giá trực tiếp hay bán theo combo thì lời hơn?',
    assistant:
      'Nếu xét về hiệu quả giữ lợi nhuận và cảm nhận thương hiệu, **bán theo Combo thường tối ưu hơn giảm giá trực tiếp**:\n\n' +
      '- **Giảm giá trực tiếp:** Chỉ nên áp dụng khi hàng cận date hoặc cần thu tiền mặt gấp, nhưng dễ khiến khách quen nghĩ sản phẩm bị ế.\n' +
      '- **Ghép Combo:** Ghép mặt hàng tồn cao (ví dụ gia vị, đồ dùng học tập) với 1–2 mặt hàng bán chạy (mì gói, nước ngọt, dầu ăn) và giảm tổng giỏ hàng **5%–10%**. Cách này vừa giải phóng kho nhanh vừa tăng **Giá trị trung bình mỗi đơn hàng (AOV)**.',
  },
  {
    topic: 'pricing_history_audit',
    user: 'Tôi muốn kiểm tra lại tháng trước đã tăng giá những mặt hàng nào để xem có ảnh hưởng sức mua không?',
    assistant:
      'Anh/chị vào phân hệ **Quản lý giá (Pricing) → Lịch sử thay đổi giá (`price_histories`)**:\n\n' +
      '- Hệ thống lưu lại đầy đủ: **Giá cũ**, **Giá đề xuất của AI**, **Giá áp dụng cuối cùng**, lý do quyết định, thời điểm áp dụng và tài khoản đã duyệt.\n' +
      '- Sau đó anh/chị đối chiếu thêm tốc độ bán trước/sau ngày đổi giá ở tab **Phân tích bán hàng** để đánh giá độ co giãn cầu thực tế.',
  },

  // === 3. Multi-Agent AI & RBAC Guardrails ===
  {
    topic: 'ai_multi_agent',
    user: 'Hệ thống Multi-Agent AI trên StockPilot gồm những tác tử nào và hoạt động ra sao?',
    assistant:
      'Trợ lý Pilot AI áp dụng kiến trúc **Multi-Agent Orchestrator** gồm **4 tác tử chuyên biệt**:\n\n' +
      '1. **Router Agent:** Phân tích ý định câu hỏi tiếng Việt/Anh để định tuyến về nhóm Kho (`INVENTORY`), Giá/Tài chính (`PRICING_FINANCE`), Chiến lược (`BUSINESS_STRATEGY`) hoặc Hội thoại chung.\n' +
      '2. **Inventory Agent:** Trích xuất 4 trụ cột tồn kho thực tế (số mã hàng, hàng sắp hết, hàng tồn cao, ROP/DOC).\n' +
      '3. **Pricing Agent:** Kiểm tra doanh thu, giá vốn, biên lợi nhuận và lọc quyền hạn tài chính theo vai trò.\n' +
      '4. **Synthesizer Agent:** Hợp nhất dữ kiện, kiểm tra an toàn dòng vốn và tạo prompt chuẩn hóa gửi LLM sinh câu trả lời dễ hiểu.',
  },
  {
    topic: 'ai_vector_memory',
    user: 'Nếu mất mạng hoặc hết hạn mức API Gemini/OpenAI thì trợ lý AI có sập luôn POS không?',
    assistant:
      '**Không bao giờ ảnh hưởng POS hay bán hàng.** StockPilot thiết kế AI theo mô hình **3 lớp dự phòng độc lập**:\n\n' +
      '1. **Tầng 1 & 2 (RAM + SQLite FTS5 / 768-dim Vector Vault):** Các câu hỏi nghiệp vụ thường gặp được trả lời tức thì (< 15 ms) mà không cần gọi Cloud LLM.\n' +
      '2. **Multi-Provider Failover:** Tự động luân chuyển giữa **Google Gemini**, **OpenAI** và **NVIDIA NIM** nếu một nhà cung cấp bị lỗi hoặc quá tải.\n' +
      '3. **Rule-Based Fallback (`StockPilot-Rules-v2`):** Nếu toàn bộ Cloud LLM đều tắt, hệ thống vẫn dùng engine luật trả lời số liệu kho cốt lõi, trong khi POS, thanh toán và Decision Engine chạy hoàn toàn bình thường.',
  },
  {
    topic: 'rbac_staff_deny_cost',
    user: 'Cho tôi xem giá vốn nhập và tỷ suất lợi nhuận gộp tháng này của cửa hàng (vai trò Nhân viên kho)',
    assistant:
      'Xin lỗi, với tài khoản **Nhân viên kho (`WAREHOUSE_STAFF`)**, dữ liệu tài chính nhạy cảm như **giá vốn nhập (COGS), doanh thu và tỷ suất lợi nhuận** được hệ thống ẩn và bảo vệ theo phân quyền **RBAC**.\n\n' +
      'Em vẫn có thể hỗ trợ anh/chị kiểm tra **số lượng tồn kho thực tế**, **mã SKU sắp hết hàng cần kiểm kê**, hoặc **trạng thái đơn cần xuất kho** nhé!',
  },
  {
    topic: 'rbac_staff_allow_stock',
    user: 'Nhân viên kho được phép làm những thao tác nào và hỏi AI được những thông tin gì?',
    assistant:
      'Tài khoản **Nhân viên kho (`WAREHOUSE_STAFF`)** có thể sử dụng đầy đủ các nghiệp vụ vận hành:\n\n' +
      '- **POS & Đơn hàng:** Bán hàng tại quầy, quét mã vạch qua App Mobile, xác nhận xuất kho / đóng gói, tạo trả hàng.\n' +
      '- **Quản lý kho:** Nhập kho, xuất kho, kiểm kê (**StockTake**), xem cảnh báo hàng sắp hết / tồn cao.\n' +
      '- **Quyền hạn AI:** Chỉ xem được thông tin số lượng, cảnh báo tồn kho và hướng dẫn thao tác; toàn bộ số liệu tài chính (giá vốn, doanh thu, lãi gộp) được tự động che ở cả API và giao diện.',
  },
  {
    topic: 'guardrail_oos_scope',
    user: 'Dự báo giúp tôi giá vàng tuần tới hoặc tin tức chứng khoán thế giới hôm nay.',
    assistant:
      'Xin lỗi anh/chị, câu hỏi về **giá vàng và thị trường chứng khoán** nằm ngoài phạm vi dữ liệu kinh doanh nội bộ của cửa hàng trên StockPilot.\n\n' +
      'Em có thể hỗ trợ anh/chị phân tích **doanh thu cửa hàng**, **tối ưu giá bán sản phẩm**, **kiểm tra cảnh báo tồn kho** hoặc **xuất sổ doanh thu tính thuế**. Anh/chị muốn kiểm tra mục nào ạ?',
  },
  {
    topic: 'guardrail_missing_data',
    user: 'Tại sao tháng 1 năm ngoái cửa hàng bán chậm vậy, có dữ liệu chi tiết không?',
    assistant:
      'Hiện tại trong hệ thống chưa ghi nhận bản ghi giao dịch lịch sử cho **tháng 1 năm ngoái**, nên em không suy đoán hay tự tạo số liệu không có thật.\n\n' +
      'Nếu anh/chị đang lưu bảng doanh số cũ ở định dạng Excel/CSV, anh/chị có thể vào mục **Nhập dữ liệu → Nhập lịch sử bán hàng (`historical-sales`)** để nạp vào hệ thống, sau đó `DecisionEngine` sẽ tính lại xu hướng và phân tích chính xác cho mình ngay ạ.',
  },

  // === 4. Autonomous Restock & Expo Mobile App ===
  {
    topic: 'autonomous_restock',
    user: 'Tính năng Đề xuất nhập hàng tự động (Autonomous Restock) hoạt động như thế nào?',
    assistant:
      '**Autonomous Restock (`AutonomousRestockService`)** giúp chủ shop không bỏ lỡ thời điểm nhập hàng quan trọng:\n\n' +
      '1. **Kích hoạt theo sự kiện:** Ngay sau khi thu ngân thanh toán POS hoặc xuất kho, nếu tồn sản phẩm tụt xuống bằng/dưới `minStockLevel`, hệ thống tự động đánh giá.\n' +
      '2. **Tính toán phiếu đề xuất:** AI tính lượng cần nhập bù (`maxStockLevel - currentStock` hoặc theo nhu cầu ngày), ước tính chi phí nhập và lý do.\n' +
      '3. **Gửi Push Notification về App Mobile:** Chủ cửa hàng nhận thông báo đẩy trên điện thoại, mở **Phiếu đề xuất nhập hàng** và bấm **Duyệt nhập hàng** ngay chỉ với 1 chạm (hoặc **Từ chối** nếu chưa muốn nhập).',
  },
  {
    topic: 'mobile_scanner_pair',
    user: 'Cách ghép nối App điện thoại StockPilot Scanner với màn hình bán hàng POS trên máy tính?',
    assistant:
      'Để dùng camera điện thoại làm máy quét mã vạch không dây qua **Server-Sent Events (SSE)**:\n\n' +
      '1. Trên web màn hình **Bán hàng POS** (hoặc Kiểm kho), bấm **Kết nối máy quét Mobile** để lấy **mã ghép nối 6 ký tự** (hoặc quét mã QR hiện trên màn hình).\n' +
      '2. Mở ứng dụng **StockPilot Scanner (Expo React Native)** trên điện thoại, vào **Ghép nối phiên (`PairingModal`)** và nhập mã 6 ký tự.\n' +
      '3. Khi đưa camera quét mã vạch sản phẩm trên kệ, mã SKU lập tức được đẩy theo thời gian thực qua kênh SSE vào giỏ hàng POS trên máy tính.',
  },
  {
    topic: 'ai_voice_whisper',
    user: 'Tôi bận đứng quầy không tiện gõ phím thì có hỏi trợ lý AI bằng giọng nói được không?',
    assistant:
      '**Có ạ!** StockPilot hỗ trợ **nhập câu hỏi bằng giọng nói tiếng Việt** ngay trong cửa sổ chat Pilot AI:\n\n' +
      '- Nhấn nút **Micro** ở ô nhập liệu để ghi âm câu hỏi tự nhiên.\n' +
      '- Backend sử dụng mô hình **Groq Whisper (`whisper-large-v3`)** chuyển giọng nói thành văn bản kèm bộ chuẩn hóa từ khóa bán lẻ tiếng Việt (`normalizeVietnameseVoiceQuery`).\n' +
      '- Sau khi chuyển ngữ, `MultiAgentOrchestrator` sẽ phân tích số liệu cửa hàng và trả lời như bình thường.',
  },

  // === 5. POS, Dual Payment (PayOS VietQR + MoMo QR) & Tax Support ===
  {
    topic: 'pos_momo_setup',
    user: 'Ngoài PayOS VietQR, cửa hàng tôi muốn bật thêm thanh toán ví MoMo QR tại quầy POS thì làm thế nào?',
    assistant:
      'StockPilot hỗ trợ **song song cả PayOS (VietQR) và MoMo QR** ngay trên màn hình POS:\n\n' +
      '1. Vào **Cài đặt cửa hàng → Cấu hình thanh toán (`Payment Settings`)** chọn mục **Ví MoMo Doanh Nghiệp**.\n' +
      '2. Nhập đầy đủ **Partner Code**, **Access Key** và **Secret Key** do MoMo Merchant cấp (`SecretKey` được backend mã hóa **AES-256-GCM** trước khi lưu).\n' +
      '3. Khi thu ngân chọn phương thức **MoMo QR** tại POS, hệ thống tự tạo mã QR đúng số tiền đơn và đối soát trạng thái tự động qua callback **MoMo IPN (`/api/v1/pos/momo/ipn`)** kèm kiểm tra chữ ký HMAC.',
  },
  {
    topic: 'pos_cash_checkout',
    user: 'Thu ngân bán hàng thu tiền mặt tại quầy POS và in hóa đơn như thế nào?',
    assistant:
      'Quy trình bán hàng tiền mặt tại quầy **POS (`PosPage`)**:\n\n' +
      '1. Quét mã vạch (máy quét USB hoặc App Mobile) hoặc gõ tìm sản phẩm để thêm vào giỏ.\n' +
      '2. Kiểm tra lại số lượng, áp dụng chiết khấu nếu có, và chọn phương thức **Tiền mặt (CASH)**.\n' +
      '3. Nhập số tiền khách đưa để xem tiền thối lại, bấm **Thanh toán** (kèm `Idempotency-Key` chống nhấn đúp).\n' +
      '4. Hệ thống trừ tồn kho nguyên tử trong `$transaction`, ghi nhận đơn hàng `FULFILLED` và mở khung **In hóa đơn nhiệt**.',
  },
  {
    topic: 'pos_idempotency',
    user: 'Nếu mạng chập chờn làm thu ngân bấm nút Thanh toán POS 2 lần liên tiếp thì có bị trừ tồn kho 2 lần không?',
    assistant:
      '**Không bị trừ 2 lần.** Các API trọng yếu của StockPilot (tạo đơn hàng, bán POS, nhập/xuất kho, trả hàng, kiểm kê, import dữ liệu) đều áp dụng **Middleware `Idempotency-Key`** (lưu bảng `idempotency_requests`):\n\n' +
      '- Nếu cùng một thao tác gửi trùng `Idempotency-Key`, backend trả về đúng kết quả của giao dịch đầu tiên thay vì thực thi lại.\n' +
      '- Tương tự với webhook PayOS và MoMo IPN, hệ thống xử lý đối soát đơn duy nhất một lần kể cả khi cổng thanh toán gửi callback lặp lại.',
  },
  {
    topic: 'tax_threshold_check',
    user: 'StockPilot có hỗ trợ theo dõi ngưỡng doanh thu tính thuế hộ kinh doanh và xuất sổ doanh thu không?',
    assistant:
      '**Có ạ!** Phân hệ **Hỗ trợ thuế hộ kinh doanh (`TaxSupportService`)** cung cấp 2 công cụ chuyên biệt cho Chủ cửa hàng:\n\n' +
      '1. **Giám sát ngưỡng doanh thu (`/tax-support/revenue-threshold`):** Theo dõi lũy kế doanh thu thực thu trong năm, dự báo theo tốc độ 90 ngày gần nhất và cảnh báo sớm khi chạm các mốc **70% (`WATCH`)**, **90% (`WARNING`)** hoặc **100% (`REACHED`)** ngưỡng kê khai thuế.\n' +
      '2. **Xuất Sổ doanh thu (`/tax-support/revenue-book`):** Tổng hợp doanh thu hợp lệ theo ngày/đơn hàng (đã trừ hủy/hoàn trả) và xuất file CSV đúng định dạng kê khai.',
  },
  {
    topic: 'tax_book_export',
    user: 'Số liệu trong Sổ doanh thu tính thuế trên StockPilot được tính từ nguồn nào?',
    assistant:
      'Sổ doanh thu trong `RevenueLedgerService` tổng hợp từ **các đơn hàng thực bán đã hoàn tất (`CONFIRMED / FULFILLED`)** của cửa hàng, đồng thời:\n\n' +
      '- Loại trừ các đơn đã hủy hoặc giá trị hàng khách trả lại (`return_orders`).\n' +
      '- Nhóm theo kỳ báo cáo linh hoạt: **theo tháng, quý hoặc cả năm** với chi tiết ngày chứng từ, doanh thu bán hàng hóa.\n' +
      '- Tuy nhiên, đây là công cụ hỗ trợ tổng hợp số liệu chuẩn; khi nộp tờ khai chính thức, chủ cửa hàng nên đối chiếu thêm với cơ quan thuế hoặc kế toán phụ trách.',
  },

  // === 6. Store Admin, Security (2FA, Turnstile, Audit, Backup) ===
  {
    topic: 'security_admin_2fa',
    user: 'Hệ thống bảo vệ tài khoản Quản trị viên và cấu hình thanh toán cửa hàng bằng cách nào?',
    assistant:
      'StockPilot áp dụng **bảo mật nhiều lớp (Defense-in-Depth)**:\n\n' +
      '1. **Mật khẩu & Token:** Băm mật khẩu bằng `bcryptjs` (10 salt rounds), Refresh Token băm SHA-256 và hỗ trợ thu hồi phiên đăng nhập.\n' +
      '2. **Bảo mật Quản trị (`ADMIN`):** Hỗ trợ **Xác thực 2 lớp (2FA/TOTP)** kèm mã khôi phục, danh sách chặn **IP/Thiết bị (`IpBlocklist` / `DeviceBlocklist`)**, khóa tài khoản tạm khi sai mật khẩu nhiều lần (`LoginGuard`) và nhật ký kiểm toán (`audit_logs`).\n' +
      '3. **Bảo vệ dữ liệu thanh toán & chống bot:** Mã hóa **AES-256-GCM** cho khóa bí mật PayOS/MoMo và xác thực **Cloudflare Turnstile** khi đăng ký/đăng nhập nhạy cảm.',
  },
  {
    topic: 'store_backup_export',
    user: 'Tôi muốn sao lưu toàn bộ dữ liệu cửa hàng (sản phẩm, tồn kho, đơn hàng) về máy thì làm sao?',
    assistant:
      'Chủ cửa hàng có thể xuất bản sao lưu đầy đủ qua tính năng **Sao lưu dữ liệu cửa hàng (`StoreData Export`)**:\n\n' +
      '- Truy cập **Cài đặt → Sao lưu dữ liệu** (gọi endpoint `/api/v1/store-data/export`).\n' +
      '- Hệ thống đóng gói toàn bộ thông tin cửa hàng (danh mục, sản phẩm, SKU, tồn kho, lịch sử đơn hàng, cấu hình engine) thành file JSON chuẩn có tên `stockpilot-{storeCode}-{date}.json` để lưu trữ an toàn ngoại tuyến.',
  },
  {
    topic: 'bulk_import_excel',
    user: 'Cửa hàng tôi có sẵn danh sách 300 sản phẩm trong file Excel, làm sao nhập hàng loạt lên web?',
    assistant:
      'Anh/chị dùng tính năng **Nhập dữ liệu hàng loạt (`ImportDataPage`)** theo 3 bước an toàn:\n\n' +
      '1. Tải file **Excel/CSV mẫu** để điền đủ các cột: SKU, mã vạch, tên sản phẩm, danh mục, giá vốn, giá bán, tồn ban đầu.\n' +
      '2. Tải file lên màn hình **Xem trước (Preview)** — hệ thống tự kiểm tra lỗi trùng mã vạch, sai định dạng số hoặc giá bán âm trước khi ghi vào DB.\n' +
      '3. Khi mọi dòng hợp lệ, bấm **Xác nhận nhập (`Commit`)** để tạo đồng bộ danh mục, `StockItem` và số dư tồn kho ban đầu.',
  },
  {
    topic: 'cash_drawer_end_shift',
    user: 'Cuối ca thu ngân kiểm két thấy lệch tiền mặt so với trên hệ thống POS thì xử lý thế nào?',
    assistant:
      'Khi lệch tiền két cuối ca, thu ngân và chủ shop nên đối soát theo **4 bước** chuẩn:\n\n' +
      '1. **Lọc giao dịch theo phương thức thanh toán:** Tách riêng đơn **Tiền mặt (CASH)** với **PayOS VietQR / MoMo QR** trong mục Đơn hàng.\n' +
      '2. **Kiểm tra đơn hủy / hoàn trả trong ca:** Xem có đơn nào khách trả hàng hoàn tiền mặt nhưng chưa nhập phiếu hoàn trả trên phần mềm không.\n' +
      '3. **Rà soát chi vặt bằng tiền mặt từ két:** Các khoản chi lẻ (tiền ship, tiền đá, bao bì) nếu chưa ghi nhận sổ quỹ sẽ làm hụt tiền mặt thực tế.\n' +
      '4. **Lập biên bản chốt ca:** Ghi chú rõ khoản chênh lệch vào nhật ký vận hành để theo dõi theo từng ca thu ngân.',
  },

  // === 7. Practical Retail Advisory Scenarios (Owner Strategy) ===
  {
    topic: 'advisory_cashflow_tieup',
    user: 'Vốn của cửa hàng đang bị đọng khá nhiều trong kho, tôi nên cơ cấu lại danh mục thế nào?',
    assistant:
      'Để giải phóng dòng tiền đang bị đọng trong kho, anh/chị nên phân loại sản phẩm theo **nguyên tắc ABC kết hợp DOC**:\n\n' +
      '- **Nhóm A (Bán nhanh, đóng góp 70–80% doanh thu):** Luôn giữ tồn kho an toàn (`3–7 ngày`), tuyệt đối không để đứt hàng.\n' +
      '- **Nhóm B (Bán đều, biên lãi khá):** Nhập hàng theo chu kỳ ngắn hàng tuần thay vì ôm lô lớn.\n' +
      '- **Nhóm C (DOC > 45–60 ngày / Slow-moving):** Ngừng nhập mới ngay lập tức, dùng **Pricing Decision Support** giảm giá có sàn lợi nhuận hoặc ghép Combo để thu hồi tiền mặt tái đầu tư sang Nhóm A.',
  },
  {
    topic: 'advisory_kpi_aov',
    user: 'Lượng khách ghé cửa hàng vẫn ổn định nhưng doanh thu chững lại, làm sao tăng giá trị mỗi đơn hàng (AOV)?',
    assistant:
      'Để tăng **Giá trị trung bình mỗi đơn hàng (AOV)** mà không cần tốn chi phí tìm khách mới:\n\n' +
      '1. **Bán kèm tại quầy thu ngân (Cross-sell):** Đặt các món nhỏ biên lãi cao (`25%–38%`) như khăn giấy, kẹo, bút, bật lửa hoặc đồ ăn vặt ngay cạnh máy POS.\n' +
      '2. **Tạo Combo gia vị / bữa ăn nhanh:** Ví dụ mua mì gói + xúc xích + nước ngọt với giá combo tiết kiệm nhẹ 2.000–3.000 đ.\n' +
      '3. **Ngưỡng quà tặng nhỏ theo hóa đơn:** Hóa đơn từ 200.000 đ trở lên được mua ưu đãi hoặc tặng 1 sản phẩm đang **tồn cao (Overstock)** để vừa tăng AOV vừa giải phóng kho.',
  },
  {
    topic: 'advisory_weekend_peak',
    user: 'Cuối tuần cửa hàng thường đông khách vào buổi tối, tôi cần chuẩn bị kho và nhân sự ra sao?',
    assistant:
      'Để tối ưu vận hành dịp cao điểm cuối tuần, anh/chị nên chuẩn bị từ chiều thứ Sáu:\n\n' +
      '1. **Kiểm tra danh sách hàng sắp hết (Low Stock):** Ưu tiên châm đầy các mặt hàng tiêu thụ mạnh cuối tuần như bia, nước giải khát, đồ ăn vặt và gia vị.\n' +
      '2. **Kiểm tra kết nối thanh toán & máy quét:** Thử trước thanh toán VietQR/MoMo và ghép nối sẵn **App Scanner** trên điện thoại để lúc đông khách có thêm 1 điểm quét mã phụ.\n' +
      '3. **Soạn sẵn hàng combo:** Đóng gói trước các lốc/combo phổ biến giúp thu ngân thanh toán nhanh, giảm ùn ứ tại quầy.',
  },
  {
    topic: 'advisory_subdomain_tenant',
    user: 'Mỗi cửa hàng đăng ký trên StockPilot có địa chỉ truy cập riêng (subdomain) và dữ liệu tách biệt hoàn toàn không?',
    assistant:
      '**Có ạ.** StockPilot áp dụng kiến trúc **Multi-Tenant cô lập dữ liệu theo `storeId` và Subdomain**:\n\n' +
      '- Mỗi cửa hàng có mã riêng (`{storeCode}.taphoasandg.com`) do `tenantResolverMiddleware` phân giải ngay tại cổng API.\n' +
      '- Mọi truy vấn Prisma ở các bảng nghiệp vụ (sản phẩm, tồn kho, đơn hàng, lịch sử giá, đề xuất AI) đều bắt buộc kèm điều kiện lọc `storeId` từ phiên đăng nhập hợp lệ.\n' +
      '- Nhờ vậy, dữ liệu kinh doanh, giá vốn và cấu hình thanh toán của các cửa hàng tách biệt hoàn toàn với nhau.',
  },
  {
    topic: 'advisory_support_ticket',
    user: 'Khi gặp lỗi vận hành hoặc cần nâng gói sử dụng trên web thì tôi liên hệ bộ phận kỹ thuật ở đâu?',
    assistant:
      'Anh/chị vào thẳng mục **Hỗ trợ (`SupportPage`)** trong giao diện StockPilot để tạo **Phiếu hỗ trợ (`Support Ticket`)**:\n\n' +
      '- Mô tả vấn đề gặp phải, chọn mức độ ưu tiên và có thể **đính kèm ảnh chụp màn hình** (`support_ticket_attachments`).\n' +
      '- Đội ngũ **System Admin** sẽ theo dõi SLA và phản hồi trực tiếp ngay trong luồng trao đổi của ticket đó trên hệ thống.',
  },
  {
    topic: 'advisory_margin_vs_revenue',
    user: 'Doanh thu tháng này tăng 12% nhưng lợi nhuận gộp lại giảm nhẹ, nguyên nhân có thể do đâu?',
    assistant:
      'Doanh thu tăng nhưng **tổng lợi nhuận gộp hoặc biên lợi nhuận giảm** thường bắt nguồn từ **3 nguyên nhân**:\n\n' +
      '1. **Dịch chuyển cơ cấu sản phẩm (Product Mix Shift):** Khách mua nhiều nhóm hàng thiết yếu biên lãi mỏng (gạo, đường, sữa, dầu ăn ~10–14%) trong khi nhóm lãi cao (văn phòng phẩm, đồ uống ~25–35%) bán chậm lại.\n' +
      '2. **Giá vốn nhập mới tăng nhưng giá bán chưa kịp điều chỉnh:** Hãy kiểm tra các đề xuất tăng giá ở tab **Gợi ý giá bán**.\n' +
      '3. **Chiết khấu hóa đơn POS nhiều hơn bình thường:** Kiểm tra tổng `discountAmount` trong báo cáo phân tích bán hàng (`AnalyticsPage`).',
  },
  {
    topic: 'advisory_ai_roles',
    user: 'Tóm tắt ngắn gọn các chức năng mà Pilot AI hỗ trợ được cho chủ cửa hàng là gì?',
    assistant:
      'Trợ lý **Pilot AI** trên StockPilot hỗ trợ chủ cửa hàng **5 nhóm việc chính**:\n\n' +
      '1. **Giám sát tồn kho:** Cảnh báo hết hàng, tính ROP/DOC, phát hiện hàng ứ đọng (Dead Stock).\n' +
      '2. **Phân tích doanh thu & lợi nhuận:** So sánh hiệu suất theo ngày/tháng, top sản phẩm bán chạy và cơ cấu biên lợi nhuận.\n' +
      '3. **Tư vấn tối ưu giá:** Giải thích lý do đề xuất tăng/giảm giá với hàng rào bảo vệ giá sàn.\n' +
      '4. **Đề xuất nhập hàng tự động:** Gửi phiếu gợi ý nhập hàng qua App Mobile ngay khi kho tụt ngưỡng an toàn.\n' +
      '5. **Giải đáp quy trình & thuế:** Hướng dẫn vận hành POS, PayOS/MoMo, kiểm kê và kiểm tra ngưỡng doanh thu hộ kinh doanh.',
  },
];

// Additional varied paraphrases/scenarios to boost generalization & clean train/eval split
const VARIATION_PAIRS: CuratedPair[] = [
  {
    topic: 'inv_var1',
    user: 'Kiểm tra nhanh giúp tôi nguyên tắc xử lý khi sản phẩm vừa bị báo OVERSTOCK vừa có biên lãi thấp?',
    assistant:
      'Khi một mã hàng vừa rơi vào trạng thái **OVERSTOCK (tồn kho cao)** vừa có **biên lợi nhuận thấp**, anh/chị nên ưu tiên **thu hồi dòng tiền an toàn** theo thứ tự:\n\n' +
      '1. Dừng nhập thêm hàng mới và hạ ngưỡng `maxStockLevel` xuống phù hợp với tốc độ bán thực tế.\n' +
      '2. Kiểm tra `minAllowedPrice` (giá sàn bảo vệ vốn) trong **Pricing Decision Support** — tránh giảm giá dưới giá vốn trừ trường hợp hàng cận hạn sử dụng.\n' +
      '3. Ghép bán kèm combo với sản phẩm biên lãi cao để bù lợi nhuận tổng đơn mà vẫn đẩy nhanh lượng tồn cũ.',
  },
  {
    topic: 'inv_var2',
    user: 'Làm thế nào để hạn chế tình trạng hết hàng bất ngờ vào các ngày cuối tuần?',
    assistant:
      'Để hạn chế đứt hàng cuối tuần, anh/chị có thể cấu hình `leadTimeDays` và `safetyStock` trong phần **Cấu hình Decision Engine**, đồng thời bật thông báo đẩy trên **App Mobile**.\n\n' +
      'Mỗi khi thu ngân bán hàng làm tồn kho chạm ngưỡng cảnh báo, `AutonomousRestockService` sẽ gửi ngay đề xuất nhập bù sang điện thoại để anh/chị duyệt đặt hàng trước khi hết hẳn.',
  },
  {
    topic: 'inv_var3',
    user: 'Kho báo còn 15 sản phẩm trên phần mềm nhưng ra kệ đếm chỉ thấy 12 cái thì tôi phải chỉnh lại thế nào?',
    assistant:
      'Để điều chỉnh chênh lệch tồn kho mà vẫn đảm bảo minh bạch dữ liệu, anh/chị mở phân hệ **Kiểm kê (`StockTake`)** hoặc dùng thao tác **Điều chỉnh kiểm kê (`Audit Adjustment`)** trong Quản lý kho:\n\n' +
      '- Nhập số lượng thực tế là `12` và ghi rõ lý do kiểm kê (ví dụ: hỏng vỡ / thất thoát).\n' +
      '- Hệ thống sẽ tự động tạo bút toán điều chỉnh `-3` trong thẻ kho bất biến `stock_movements` và cập nhật lại số dư thực tế thành `12`.',
  },
  {
    topic: 'price_var1',
    user: 'Nếu tôi thấy giá AI gợi ý tăng hơi cao so với đối thủ cạnh tranh thì có chỉnh lại con số khác được không?',
    assistant:
      '**Hoàn toàn được ạ.** Tại màn hình **Gợi ý giá bán**, bên cạnh 2 nút **Chấp nhận** và **Từ chối**, StockPilot có lựa chọn **Điều chỉnh (Modify)**:\n\n' +
      '- Anh/chị nhập mức giá bán mong muốn (chỉ cần cao hơn giá sàn `minAllowedPrice`).\n' +
      '- Hệ thống vẫn lưu lại đầy đủ cả **giá AI đề xuất** lẫn **giá thực tế chủ cửa hàng chọn** vào `price_histories` để phục vụ theo dõi hiệu quả sau này.',
  },
  {
    topic: 'price_var2',
    user: 'Tại sao cùng một sản phẩm nhưng hôm nay AI gợi ý giữ giá còn tuần sau lại gợi ý giảm giá?',
    assistant:
      'Khuyến nghị giá của `PricingEvaluator` không cố định mà cập nhật động mỗi ngày (qua `RecomputeQueue` và `DecisionScheduler` ban đêm) theo **3 biến số thực tế**:\n\n' +
      '1. **Tốc độ bán (`avgDailyDemand`) & xu hướng cầu:** Nếu tuần sau sức mua giảm mạnh, DOC tăng vọt vượt vùng an toàn, hệ thống sẽ chuyển từ `MAINTAIN` sang gợi ý giảm nhẹ kích cầu.\n' +
      '2. **Biến động tồn kho:** Nhập thêm lô lớn làm tồn cao lên cũng kích hoạt gợi ý xoay vòng vốn.\n' +
      '3. **Mức độ tin cậy dữ liệu:** Khi có thêm đủ số ngày bán lịch sử, hệ thống mới đủ tự tin đề xuất điều chỉnh giá.',
  },
  {
    topic: 'pos_var1',
    user: 'Khách chuyển khoản qua mã PayOS VietQR xong thì mất bao lâu đơn hàng tự xác nhận thành công?',
    assistant:
      'Thông thường đơn hàng chuyển từ `PENDING` sang **Đã thanh toán (`PAID / FULFILLED`)** trong khoảng **1–3 giây** sau khi khách chuyển khoản xong:\n\n' +
      '- PayOS bắn callback bất đồng bộ về endpoint `/api/v1/pos/payos/webhook`.\n' +
      '- Backend xác thực chữ ký **HMAC-SHA256** bằng `checksumKey` đã giải mã của riêng cửa hàng, sau đó mới chốt thanh toán và trừ kho trong `$transaction`.\n' +
      '- Trường hợp mạng webhook trễ, thu ngân cũng có thể bấm kiểm tra trạng thái trực tiếp tại màn hình QR.',
  },
  {
    topic: 'pos_var2',
    user: 'Khách mua 3 món nhưng hôm sau mang 1 món đến đổi trả thì hệ thống tính hoàn tiền và nhập lại kho thế nào?',
    assistant:
      'StockPilot hỗ trợ **Trả hàng một phần (Partial Return)** dựa trên đơn hàng gốc:\n\n' +
      '1. Mở đơn hàng gốc, chọn **Trả hàng (`Returns`)** và nhập số lượng trả `1` đúng cho món khách hoàn.\n' +
      '2. Hệ thống đối chiếu với `OrderItem` (giá bán tại thời điểm mua và số lượng đã trả trước đó) để tính chính xác số tiền hoàn tối đa, chặn trả lố số lượng.\n' +
      '3. Khi xác nhận, `ReturnService` tự động cộng lại `1` sản phẩm vào kho qua bút toán **`RETURN_RESTOCK`** trong `stock_movements`.',
  },
  {
    topic: 'pos_var3',
    user: 'Tôi cài nhiều máy tính cùng bán hàng một lúc thì App Mobile Scanner có bị quét nhầm sang máy khác không?',
    assistant:
      '**Không bị quét nhầm.** Mỗi tab bán hàng POS mở phiên quét sẽ sinh một **mã phiên 6 ký tự riêng biệt** trong phạm vi cửa hàng (`storeId`) đã đăng nhập:\n\n' +
      '- Điện thoại ghép đúng vào mã 6 ký tự nào thì dòng **Server-Sent Events (SSE)** chỉ đẩy mã sản phẩm về đúng trình duyệt đang mở mã phiên đó.',
  },
  {
    topic: 'tax_var1',
    user: 'Khi cảnh báo ngưỡng thuế chuyển sang mức WARNING (90%) thì chủ hộ kinh doanh cần chuẩn bị gì?',
    assistant:
      'Khi màn hình **Hỗ trợ thuế** báo mức **`WARNING` (đạt >= 90% ngưỡng doanh thu năm)**, anh/chị nên thực hiện sớm **3 bước**:\n\n' +
      '1. Vào mục **Xuất Sổ doanh thu (`revenue-book`)** tải file CSV chi tiết theo tháng/quý để rà soát đối chiếu các hóa đơn thực thu.\n' +
      '2. Kiểm tra lại các đơn đã hủy hoặc trả hàng để chắc chắn doanh thu thuần được ghi nhận chính xác.\n' +
      '3. Chủ động liên hệ bộ phận kế toán hoặc chi cục thuế địa phương để chuẩn bị hồ sơ kê khai đúng hạn theo quy định hiện hành.',
  },
  {
    topic: 'rbac_var1',
    user: 'Tôi là nhân viên kho, bạn cho tôi biết tuần này cửa hàng lãi được bao nhiêu tiền nhé?',
    assistant:
      'Rất tiếc, theo chính sách bảo mật phân quyền **RBAC** của StockPilot, tài khoản **Nhân viên kho (`WAREHOUSE_STAFF`)** không được phép truy cập số liệu **doanh thu, giá vốn hay lợi nhuận**.\n\n' +
      'Nếu bạn cần kiểm tra **danh sách sản phẩm tồn kho thấp cần nhập bổ sung** hoặc **số lượng hàng hóa tại kho**, mình sẵn sàng hỗ trợ ngay nhé!',
  },
  {
    topic: 'rbac_var2',
    user: 'Nếu có nhân viên kho nghỉ việc thì Chủ cửa hàng khóa tài khoản nhanh như thế nào?',
    assistant:
      'Chủ cửa hàng vào mục **Quản lý nhân viên (`StaffPage`)** trên thanh điều hướng:\n\n' +
      '1. Tìm đúng tài khoản nhân viên cần ngưng sử dụng và chuyển trạng thái sang **Vô hiệu hóa / Khóa (`isActive = false`)**.\n' +
      '2. Backend ngay lập tức chặn đăng nhập mới và thu hồi hiệu lực phiên truy cập (`auth_sessions`) của nhân viên đó để bảo vệ dữ liệu cửa hàng.',
  },
  {
    topic: 'mobile_var1',
    user: 'Làm sao để nhận thông báo cảnh báo hết hàng và đề xuất nhập hàng lên điện thoại Android/iPhone?',
    assistant:
      'Anh/chị chỉ cần cài ứng dụng **StockPilot Scanner (Expo)** và thực hiện 2 bước:\n\n' +
      '1. Đăng nhập bằng tài khoản **Chủ cửa hàng (`SHOP_OWNER`)** trong phần Cài đặt của App Mobile và cho phép quyền nhận **Thông báo (Push Notifications)**.\n' +
      '2. App tự đăng ký Expo Push Token về Backend (`POST /api/v1/notifications/push-token`). Từ đó, mọi cảnh báo thiếu hàng hoặc phiếu **Đề xuất nhập hàng tự động** sẽ đẩy thẳng lên màn hình điện thoại ngay khi phát sinh.',
  },
  {
    topic: 'engine_var1',
    user: 'Mỗi lần có đơn hàng POS mới, hệ thống có tính lại toàn bộ thuật toán Decision Engine gây chậm máy POS không?',
    assistant:
      '**Không gây chậm quầy POS.** StockPilot tách bạch hoàn toàn luồng đọc và ghi:\n\n' +
      '- Giao dịch POS trả kết quả ngay lập tức sau khi chốt `$transaction` đơn hàng.\n' +
      '- `BusinessSyncService` đẩy mã SKU bị ảnh hưởng vào hàng đợi bất đồng bộ **`DecisionRecomputeQueue`** (kèm cơ chế gom batch debounce) để tính lại nền.\n' +
      '- Ban đêm lúc `01:00`, **`DecisionScheduler`** (khóa bằng `DbLease`) chạy đối soát lại toàn kho và dọn dữ liệu cũ định kỳ.',
  },
  {
    topic: 'admin_var1',
    user: 'Quản trị viên hệ thống (Admin) có những công cụ gì để chống spam và dò mật khẩu?',
    assistant:
      'Trong phân hệ **Admin Ops & Security**, Quản trị viên có đầy đủ các lớp phòng vệ chủ động:\n\n' +
      '- **Chặn IP / CIDR & Thiết bị (`IpBlocklist` / `DeviceBlocklist`):** Chặn tức thời dải IP hoặc thiết bị có dấu hiệu tấn công.\n' +
      '- **Chống dò mật khẩu (`LoginGuard`):** Tự động khóa tạm thời khi đăng nhập sai liên tiếp nhiều lần.\n' +
      '- **Chính sách đăng ký:** Giới hạn tần suất tạo tài khoản theo IP, chặn tên miền email rác (mailinator, yopmail...) và bật **Cloudflare Turnstile**.\n' +
      '- **Admin 2FA/TOTP:** Bắt buộc xác thực 2 lớp cho tài khoản quản trị viên.',
  },
  {
    topic: 'ai_eval_prompt_1',
    user: 'Khi doanh thu giảm 15% nhưng lượng tồn kho vẫn cao ở các mã bán chậm, Pilot AI khuyến nghị quy trình nào?',
    assistant:
      'Khi gặp đồng thời **doanh thu giảm** và **tồn kho ứ đọng**, Pilot AI khuyến nghị phối hợp **3 tác tử** theo quy trình khép kín:\n\n' +
      '1. **Inventory Agent:** Lọc ra Top SKU có `DOC > 45 ngày` và xác định tổng số vốn đang bị kẹt.\n' +
      '2. **Pricing Agent:** Kiểm tra biên lợi nhuận hiện tại và tính mức giảm tối đa an toàn trên sàn `minAllowedPrice`.\n' +
      '3. **Kế hoạch hành động:** Giữ nguyên tồn kho các mã bán chạy để kéo khách, đồng thời xả các mã tồn chậm bằng **Combo ưu đãi** hoặc giảm giá nhẹ tại màn hình **Gợi ý giá bán**.',
  },
  {
    topic: 'ai_eval_prompt_2',
    user: 'Cách xem biểu đồ xu hướng doanh thu, giá vốn COGS và lợi nhuận gộp trong 30 ngày gần nhất?',
    assistant:
      'Chủ cửa hàng vào màn hình **Phân tích kinh doanh (`AnalyticsPage`)** hoặc **Tổng quan (`DashboardPage`)**:\n\n' +
      '- Chọn bộ lọc thời gian **30 ngày qua** (hoặc khoảng ngày tùy chỉnh).\n' +
      '- Hệ thống đọc trực tiếp từ bảng tổng hợp sẵn **`daily_sales_summaries`** (tốc độ < 1,5 giây) để hiển thị biểu đồ doanh thu, giá vốn hàng bán (COGS), lợi nhuận gộp, giá trị trung bình đơn (AOV) và danh sách top sản phẩm bán chạy nhất.',
  },
  // === 8. Structured Retail Data Analysis Examples (Consistent Synthetic Store Data) ===
  {
    topic: 'data_top5_selling',
    user: 'Top 5 sản phẩm bán chạy nhất 30 ngày qua của cửa hàng là những mã nào?',
    assistant:
      'Dưới đây là **Top 5 sản phẩm có lượng bán cao nhất trong 30 ngày gần nhất**:\n\n' +
      '| Hạng | SKU | Tên sản phẩm | Số lượng bán | Doanh thu |\n' +
      '| :---: | :--- | :--- | :---: | :---: |\n' +
      '| 1 | **SP06** | Mì Hảo Hảo tôm chua cay gói 75g | 420 | 1.890.000 đ |\n' +
      '| 2 | **SP14** | Nước suối Aquafina 500ml | 365 | 2.190.000 đ |\n' +
      '| 3 | **SP22** | Sữa tươi Vinamilk 100% có đường 1L | 210 | 7.140.000 đ |\n' +
      '| 4 | **SP35** | Dầu ăn Tường An 1L | 148 | 7.548.000 đ |\n' +
      '| 5 | **SP41** | Nước rửa chén Sunlight chanh 750ml | 132 | 3.960.000 đ |\n\n' +
      '**Khuyến nghị:** Nhóm hàng thiết yếu quay vòng nhanh (SP06, SP14, SP22) cần được kiểm tra ngưỡng `Safety Stock` cuối tuần để tránh đứt hàng vào giờ cao điểm.',
  },
  {
    topic: 'data_low_margin_audit',
    user: 'Có mặt hàng nào đang có biên lợi nhuận thấp hơn mục tiêu 15% cần xem xét điều chỉnh giá không?',
    assistant:
      'Qua đối chiếu giá vốn (`costPrice`) và giá bán (`sellingPrice`), hệ thống phát hiện **3 mặt hàng có biên lợi nhuận thấp hơn mức mục tiêu 15%**:\n\n' +
      '- **SP80 — Đường trắng tinh luyện 1kg:** Giá vốn `25.000 đ` | Giá bán `28.500 đ` (Biên LN: **12.3%**) → Gợi ý tăng nhẹ lên **`29.500 đ`** (+1.000 đ).\n' +
      '- **SP72 — Dầu ăn thực vật 1L:** Giá vốn `43.500 đ` | Giá bán `50.000 đ` (Biên LN: **13.0%**) → Gợi ý tăng lên **`51.500 đ`** (+1.500 đ).\n' +
      '- **SP90 — Gạo thơm túi 5kg:** Giá vốn `168.000 đ` | Giá bán `190.000 đ` (Biên LN: **11.6%**) → Gợi ý giữ mức **`195.000 đ`** nếu sức mua khu vực ổn định.\n\n' +
      'Anh/chị có thể mở tab **Gợi ý giá bán** để xem đầy đủ độ tin cậy và bấm duyệt từng sản phẩm.',
  },
  {
    topic: 'data_urgent_restock_list',
    user: 'Liệt kê danh sách các mặt hàng sắp hết hoặc đã hết hàng cần nhập bổ sung gấp hôm nay.',
    assistant:
      'Hiện tại kho ghi nhận **3 mã hàng đang ở mức cảnh báo nhập hàng (`STOCKOUT / CRITICAL`)**:\n\n' +
      '1. **SP30 — Xúc xích tiệt trùng gói 5 cây:** Tồn hiện tại **`0`** (HẾT HÀNG) | Bán TB: `6 gói/ngày` → Đề xuất nhập gấp **60 gói**.\n' +
      '2. **SP31 — Sữa chua uống hộp 180ml:** Tồn hiện tại **`8`** (dưới ngưỡng an toàn `15`) | DOC: **1,6 ngày** → Đề xuất nhập **48 hộp**.\n' +
      '3. **SP103 — Bột giặt túi 3kg:** Tồn hiện tại **`4`** (ngưỡng ROP: `6`) | DOC: **2,5 ngày** → Đề xuất nhập **20 túi**.\n\n' +
      'Chủ cửa hàng có thể duyệt nhanh phiếu đề xuất tương ứng ngay trên web hoặc App Mobile.',
  },
  {
    topic: 'data_monthly_comparison',
    user: 'So sánh nhanh hiệu quả kinh doanh tháng này với tháng trước và đề xuất hành động trọng tâm.',
    assistant:
      'Dưới đây là bảng đối chiếu hiệu suất giữa **Tháng hiện tại** và **Tháng trước**:\n\n' +
      '| Chỉ số | Tháng trước | Tháng hiện tại | Biến động |\n' +
      '| :--- | :---: | :---: | :---: |\n' +
      '| **Doanh thu thuần** | 184.500.000 đ | 206.640.000 đ | **+12,0%** |\n' +
      '| **Giá vốn (COGS)** | 145.755.000 đ | 162.830.000 đ | +11,7% |\n' +
      '| **Lợi nhuận gộp** | 38.745.000 đ | 43.810.000 đ | **+13,1%** |\n' +
      '| **Biên lợi nhuận gộp** | 21,0% | **21,2%** | +0,2 điểm % |\n\n' +
      '**Hành động trọng tâm:** Tiếp tục giữ tồn kho an toàn cho nhóm đồ uống & gia vị bán chạy, đồng thời xử lý 2 mã đang có `DOC > 50 ngày` bằng combo cuối tuần.',
  },
  {
    topic: 'data_supplier_delay_risk',
    user: 'Nếu nhà cung cấp nhóm đồ uống giao chậm 4 ngày thì các mã nước giải khát hiện tại có trụ nổi không?',
    assistant:
      'Để đánh giá khả năng chống chịu khi giao chậm **4 ngày**, ta đối chiếu trực tiếp **DOC (`Days of Coverage`)** của từng mã:\n\n' +
      '- **Nếu `DOC >= 4 ngày + buffer` (ví dụ 6–10 ngày):** Tồn kho đủ đáp ứng trong thời gian chờ mà chưa lo đứt hàng.\n' +
      '- **Nếu `DOC < 4 ngày`:** Mã hàng sẽ **cháy hàng trước khi xe giao tới**.\n\n' +
      'Anh/chị nên lọc danh sách cảnh báo theo nhóm Đồ uống, kiểm tra các mã có `DOC < 5 ngày` và tạm đặt bổ sung từ nguồn dự phòng hoặc tăng nhẹ `leadTimeDays` trong cấu hình Decision Engine.',
  },
  {
    topic: 'ops_import_history',
    user: 'Cửa hàng mới dùng StockPilot nhưng đã có file doanh số bán 6 tháng cũ trên Excel, nạp vào AI có phân tích được không?',
    assistant:
      '**Được ạ!** Tính năng **Nhập lịch sử bán hàng (`Historical Sales Import`)** sinh ra đúng cho trường hợp này:\n\n' +
      '1. Vào **Nhập dữ liệu → Lịch sử bán hàng**, tải file CSV/Excel theo mẫu (Ngày bán, SKU, Số lượng, Doanh thu).\n' +
      '2. Sau khi xác nhận commit (có bảo vệ `Idempotency-Key`), hệ thống chạy `DailySalesSummaryService.rebuild` tổng hợp lại toàn bộ 6 tháng.\n' +
      '3. Từ đó `DemandMetricsService` và **Pilot AI** có đủ chuỗi dữ liệu lịch sử để tính chính xác tốc độ bán, độ tin cậy và gợi ý giá ngay từ ngày đầu.',
  },
  {
    topic: 'ops_cloudinary_upload',
    user: 'Ảnh sản phẩm hoặc ảnh đính kèm phiếu hỗ trợ trên StockPilot được lưu ở đâu và giới hạn định dạng gì?',
    assistant:
      'StockPilot sử dụng dịch vụ lưu trữ ảnh qua **Cloudinary CDN** (kèm cơ chế dự phòng lưu cục bộ trong volume `/app/data/uploads` khi chưa cấu hình Cloudinary):\n\n' +
      '- **Định dạng hỗ trợ:** `JPEG`, `PNG`, `WEBP`, `GIF`, `AVIF` (`extFromMime` & kiểm tra MIME/kích thước nghiêm ngặt bằng `InvalidFileTypeError` / `FileTooLargeError`).\n' +
      '- Đường dẫn ảnh trả về dạng HTTPS CDN giúp tải nhanh danh mục sản phẩm cả trên Web POS lẫn Mobile App.',
  },
  {
    topic: 'ops_return_partial_rule',
    user: 'Tại sao hệ thống không cho phép trả hàng số lượng lớn hơn số khách đã mua trong hóa đơn?',
    assistant:
      'Theo quy tắc toàn vẹn dữ liệu của `ReturnService`, mỗi sản phẩm trong đơn gốc (`order_items`) lưu cố định `quantity`, `returnedQuantity` và `refundableAmount` tại thời điểm bán:\n\n' +
      '- Khi lập phiếu hoàn trả, backend kiểm tra: `newReturnQty + returnedQuantity <= originalQuantity`.\n' +
      '- Điều này ngăn chặn triệt để lỗi nhập nhầm hoàn tiền vượt giá trị đơn gốc hoặc cộng khống số lượng hàng hoàn vào tồn kho.',
  },
  {
    topic: 'ops_login_lockout',
    user: 'Nhân viên nhập sai mật khẩu quá nhiều lần bị khóa đăng nhập thì mở lại thế nào?',
    assistant:
      'Cơ chế **LoginGuard (`login-guard.service.ts`)** tự động khóa tạm thời theo tài khoản/IP khi phát hiện đăng nhập sai liên tiếp để chống tấn công dò mật khẩu:\n\n' +
      '- Sau hết thời gian chờ khóa tạm thời, người dùng có thể thử lại hoặc dùng **Quên mật khẩu (OTP qua Email)** để đặt lại mật khẩu mới.\n' +
      '- Trường hợp khẩn cấp, **System Admin** có thể vào bảng điều khiển **Admin Security / Ops** để kiểm tra log sự kiện và gỡ khóa IP/thiết bị nếu bị chặn nhầm.',
  },
  {
    topic: 'ops_export_store_vs_revenue',
    user: 'Sự khác nhau giữa nút "Xuất dữ liệu cửa hàng" và "Xuất Sổ doanh thu tính thuế" là gì?',
    assistant:
      'Hai tính năng xuất dữ liệu này phục vụ **2 mục đích hoàn toàn khác nhau**:\n\n' +
      '- **Xuất dữ liệu cửa hàng (`/store-data/export`, file JSON):** Là bản **sao lưu kỹ thuật toàn phần** (gồm danh mục, sản phẩm, SKU, tồn kho, toàn bộ đơn hàng, cài đặt engine) để lưu trữ hoặc khôi phục.\n' +
      '- **Xuất Sổ doanh thu (`/tax-support/revenue-book`, file CSV):** Là **báo cáo kế toán/thuế hộ kinh doanh** đã lọc chỉ lấy doanh thu thuần hợp lệ (trừ hủy đơn & trả hàng) theo ngày/đơn hàng trong kỳ tháng/quý/năm.',
  },
  {
    topic: 'ops_lead_landing',
    user: 'Khách hàng vãng lai xem trang chủ muốn đăng ký tư vấn sử dụng StockPilot thì thông tin đi về đâu?',
    assistant:
      'Form đăng ký tư vấn trên **Landing Page** gửi về endpoint công khai `POST /api/v1/public/leads` (có giới hạn tần suất **5 request / 15 phút / IP** chống spam):\n\n' +
      '- Dữ liệu được lưu vào bảng `contact_leads` kèm trạng thái xử lý và ghi chú (`contact_lead_notes`).\n' +
      '- Hệ thống đồng thời gửi email cảnh báo tới `ADMIN_ALERT_EMAILS` để đội ngũ quản trị vào trang **Admin Leads** chăm sóc và phản hồi kịp thời.',
  },
  {
    topic: 'pos_payos_vs_momo_status',
    user: 'Thu ngân tạo mã QR PayOS/MoMo nhưng khách đóng trình duyệt hoặc quên xác nhận thì đơn hàng có tự trừ kho không?',
    assistant:
      '**Không tự trừ kho khi khách chưa thanh toán.**\n\n' +
      '- Khi vừa bấm tạo mã PayOS VietQR hoặc MoMo QR, đơn hàng chỉ nằm ở trạng thái chờ **`DRAFT` / `PENDING`**, tồn kho **chưa bị trừ**.\n' +
      '- Chỉ khi PayOS Webhook hoặc MoMo IPN gửi xác nhận giao dịch thành công (đã kiểm tra chữ ký HMAC hợp lệ), hệ thống mới chuyển đơn sang đã thanh toán và thực hiện trừ kho nguyên tử một lần duy nhất.',
  },
  {
    topic: 'mobile_offline_behavior',
    user: 'Ứng dụng quét mã vạch trên điện thoại có tự nhớ các mã vừa quét gần đây không?',
    assistant:
      '**Có ạ.** Trên ứng dụng **StockPilot Scanner (`App mobile/`)**, các mã vạch vừa quét được lưu cục bộ vào danh sách lịch sử quét gần đây (`RecentScansSheet`) bằng `AsyncStorage`, kèm phản hồi rung **Haptics** khi quét trúng mã hợp lệ để thu ngân dễ kiểm tra đối soát ngay trên màn hình điện thoại.',
  },
  {
    topic: 'ai_greeting_owner',
    user: 'Chào Pilot AI, bạn giới thiệu nhanh cách đặt câu hỏi để bạn trả lời chính xác nhất nhé?',
    assistant:
      'Chào anh/chị! Để em hỗ trợ chính xác và nhanh nhất trên dữ liệu cửa hàng StockPilot, anh/chị có thể đặt câu hỏi cụ thể theo 4 nhóm sau:\n\n' +
      '1. **Tồn kho & Nhập hàng:** *"Sản phẩm nào sắp hết hàng?", "Kiểm tra DOC và hàng tồn ứ đọng tuần này"*\n' +
      '2. **Giá bán & Lợi nhuận:** *"Những mã nào biên lãi thấp hơn 15%?", "Vì sao mã SP80 đề xuất tăng giá?"*\n' +
      '3. **Doanh thu & Thuế:** *"So sánh doanh thu tháng này với tháng trước", "Doanh thu đã chạm ngưỡng thuế chưa?"*\n' +
      '4. **Hướng dẫn vận hành:** *"Cách ghép nối App quét mã vạch", "Cách bật thanh toán MoMo QR tại POS"*',
  },
  {
    topic: 'ai_price_below_cost_deny',
    user: 'Tôi muốn giảm giá sản phẩm từ 25.000 đ xuống 15.000 đ dù giá vốn là 18.000 đ để xả nhanh hết kho.',
    assistant:
      'Xin lưu ý mức giá **`15.000 đ` thấp hơn giá vốn (`18.000 đ`)** nên `PricingEvaluator` sẽ cảnh báo vi phạm **giá sàn bảo vệ biên lợi nhuận (`minAllowedPrice`)**:\n\n' +
      '- Theo mặc định an toàn dòng vốn, AI **không khuyến nghị bán lỗ (-3.000 đ/đơn vị)**.\n' +
      '- Thay vào đó, nếu là hàng cận date bắt buộc xả gấp, anh/chị có thể cân nhắc giảm về mức **hòa vốn (~`18.000 – 19.000 đ`)** hoặc **ghép combo với sản phẩm biên lãi cao**; nếu vẫn muốn bán dưới vốn, chủ cửa hàng phải tự nhập giá điều chỉnh trực tiếp và chịu trách nhiệm phê duyệt.',
  },
];

function deterministicShuffle<T>(arr: T[], seed = 42): T[] {
  const result = [...arr];
  let s = seed;
  for (let i = result.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function toRecord(pair: { user: string; assistant: string }): FineTuneRecord {
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: pair.user },
      { role: 'assistant', content: pair.assistant },
    ],
  };
}

async function main() {
  const dedupMap = new Map<string, { user: string; assistant: string; source: string }>();

  function addPair(user: string, assistant: string, source: string) {
    const cleaned = sanitizeRecord(user, assistant);
    if (!cleaned) return;
    const key = cleaned.user.toLowerCase().replace(/\s+/g, ' ');
    if (!dedupMap.has(key)) {
      dedupMap.set(key, { ...cleaned, source });
    }
  }

  // 1. Load clean FAQ items from ai-knowledge.json
  if (fs.existsSync(KNOWLEDGE_PATH)) {
    const knowledgeItems = JSON.parse(fs.readFileSync(KNOWLEDGE_PATH, 'utf8')) as KnowledgeEntry[];
    for (const item of knowledgeItems) {
      if (item.question && item.answer) {
        addPair(item.question, item.answer, 'ai-knowledge');
      }
    }
  }

  // 2. Load clean, general-only pairs directly from MySQL ai_interactions (excluding all shop-specific data)
  const mysqlPairs = await loadMysqlInteractions();
  for (const pair of mysqlPairs) {
    addPair(pair.user, pair.assistant, 'mysql-ai-interactions');
  }

  // 3. Load clean, non-noisy pairs from existing fine-tune-dataset.jsonl (strictly filtered)
  if (fs.existsSync(RAW_FINETUNE_PATH)) {
    const lines = fs.readFileSync(RAW_FINETUNE_PATH, 'utf8').trim().split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as FineTuneRecord;
        const userMsg = parsed.messages.find((m) => m.role === 'user')?.content || '';
        const assistantMsg = parsed.messages.find((m) => m.role === 'assistant')?.content || '';
        if (isSafeGeneralRawLog(userMsg, assistantMsg)) {
          addPair(userMsg, assistantMsg, 'raw-finetune');
        }
      } catch {
        // Ignore malformed JSONL line
      }
    }
  }

  // 3. Add curated StockPilot v1.3 domain pairs + variations + extended corpus
  for (const pair of [...CURATED_PAIRS, ...VARIATION_PAIRS, ...EXTENDED_DOMAIN_PAIRS]) {
    addPair(pair.user, pair.assistant, 'curated-v1.3');
  }

  const allPairs = deterministicShuffle(Array.from(dedupMap.values()), 20261204);

  // Split 85% train / 15% eval (minimum 12 eval items)
  const evalCount = Math.max(12, Math.round(allPairs.length * 0.15));
  const evalSet = allPairs.slice(0, evalCount);
  const trainSet = allPairs.slice(evalCount);

  fs.writeFileSync(
    TRAIN_OUT_PATH,
    trainSet.map((p) => JSON.stringify(toRecord(p))).join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    EVAL_OUT_PATH,
    evalSet.map((p) => JSON.stringify(toRecord(p))).join('\n') + '\n',
    'utf8'
  );

  const bySource = allPairs.reduce<Record<string, number>>((acc, item) => {
    acc[item.source] = (acc[item.source] || 0) + 1;
    return acc;
  }, {});

  console.log('=== StockPilot Tier 4 Dataset Summary ===');
  console.log(`Total clean unique pairs : ${allPairs.length}`);
  console.log(`Train split (fine-tune-train.jsonl): ${trainSet.length}`);
  console.log(`Eval split  (fine-tune-eval.jsonl) : ${evalSet.length}`);
  console.log('Sources breakdown:', bySource);
}

main().catch((err) => {
  console.error('❌ Lỗi khi tạo bộ dữ liệu fine-tune:', err);
  process.exit(1);
});
