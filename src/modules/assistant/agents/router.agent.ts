import { AgentIntent } from './agent.types';

function stripDiacritics(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function matchesAny(plain: string, keywords: string[]): boolean {
  return keywords.some((k) => plain.includes(k));
}

export class RouterAgent {
  /**
   * Phân tích câu hỏi người dùng để định tuyến chính xác đến Agent chuyên môn.
   * Hỗ trợ cả tiếng Việt có dấu, không dấu, viết tắt phổ biến và lỗi gõ nhẹ.
   */
  public static classify(question: string): AgentIntent {
    const q = stripDiacritics(question.toLowerCase().trim()).replace(/\s+/g, ' ');

    // 1. Luồng kết hợp: số liệu thuế lấy từ StockPilot, phần giải thích có thể nhờ LLM bên ngoài.
    const taxKeywords = [
      'thue', 'hoa don dien tu', 'hoa don may tinh tien', 'nguong doanh thu',
      'so doanh thu', 's1a', 's2a', 'ho kinh doanh', 'ke khai',
    ];
    if (matchesAny(q, taxKeywords)) {
      return 'TAX_SUPPORT';
    }

    // 2. Nhận diện từ khóa Chiến lược Kinh doanh / Đa lĩnh vực (Hybrid)
    const strategyKeywords = [
      'chien luoc', 'tu van', 'lap ke hoach', 'ke hoach', 'lam sao de',
      'combo', 'kich cau', 'livestream', 'de xuat toan dien', 'toi uu cua hang',
      'phat trien kinh doanh', 'xa hang',
    ];
    if (matchesAny(q, strategyKeywords)) {
      return 'BUSINESS_STRATEGY';
    }

    // 3. Nhận diện từ khóa Phân hệ Kho & Tồn kho (kể cả không dấu & viết tắt sp/sl/ton)
    const inventoryKeywords = [
      'ton kho', 'het hang', 'sap het', 'nhieu ton', 'ton nhieu', 'von dong',
      'nhap hang', 'phieu nhap', 'phieu kho', 'kiem kho', 'mat hang', 'sku',
      'thua hang', 'u dong', 'ban cham', 'kho hang',
    ];
    const hasInventory =
      matchesAny(q, inventoryKeywords) ||
      /\b(kho|ton|sp|sl)\b/.test(q);

    // 4. Nhận diện từ khóa Tài chính, Giá bán & Doanh số (kể cả không dấu & viết tắt dt/ln/gv)
    const financialKeywords = [
      'doanh thu', 'doanh so', 'loi nhuan', 'gia ban', 'gia von', 'cogs',
      'bien loi nhuan', 'bien lai', 'chiet khau', 'khuyen mai', 'giam gia',
      'thang', 'ban chay', 'ban dat', 'lai lo', 'tien ban', 'de xuat gia', 'goi y gia',
    ];
    const hasFinancial =
      matchesAny(q, financialKeywords) ||
      /\b(dt|ln|gv)\b/.test(q);

    if (hasInventory && hasFinancial) {
      return 'BUSINESS_STRATEGY';
    }
    if (hasInventory) {
      return 'INVENTORY';
    }
    if (hasFinancial) {
      return 'PRICING_FINANCE';
    }

    // 5. Các câu hỏi chào hỏi, ngày giờ, tối nghĩa hoặc hỗ trợ thông thường
    return 'GENERAL_CHAT';
  }
}
