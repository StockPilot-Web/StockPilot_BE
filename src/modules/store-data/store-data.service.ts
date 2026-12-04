import { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { NotFoundError } from '../../common/errors/app-error';
import { AuditLogService } from '../../common/services/audit-log.service';
import { env } from '../../config/env';
import { toBusinessDateKey } from '../../common/utils/business-date';
import { buildXlsx, XlsxColumn, XlsxSheet } from '../../common/utils/xlsx-writer';

/** Per-table cap so one export cannot exhaust server memory; `truncated` tells the owner if hit. */
export const STORE_EXPORT_ROW_LIMIT = 50000;

export interface RequestMeta {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * C2 (phần an toàn) — the shop owner downloads a copy of their own store's data (Nghị định 13/2023:
 * quyền truy cập/nhận bản sao dữ liệu). Read-only; nothing is deleted or anonymised.
 *
 * Every query is scoped by `storeId` from the authenticated user (never from the request).
 * Excluded on purpose: password hashes, sessions/refresh tokens, payment gateway credentials
 * (StorePaymentConfig), payment provider metadata, AI conversation text, internal job/lease rows.
 */
export class StoreDataService {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  async exportStore(storeId: number, actorUserId: number, meta: RequestMeta = {}, format: 'xlsx' | 'json' = 'xlsx') {
    const take = STORE_EXPORT_ROW_LIMIT + 1;

    const store = await this.prisma.store.findFirst({
      where: { id: storeId },
      select: { id: true, name: true, code: true, phone: true, address: true, createdAt: true },
    });
    if (!store) throw new NotFoundError('Không tìm thấy cửa hàng');

    const [users, warehouses, categories, products, stockItems, balances, movements, orders, returns, payments] = await Promise.all([
      this.prisma.user.findMany({
        where: { storeId },
        select: { id: true, fullName: true, email: true, role: true, isActive: true, createdAt: true },
        orderBy: { id: 'asc' },
        take,
      }),
      this.prisma.warehouse.findMany({ where: { storeId }, orderBy: { id: 'asc' }, take }),
      this.prisma.category.findMany({ where: { storeId }, orderBy: { id: 'asc' }, take }),
      this.prisma.product.findMany({ where: { storeId }, orderBy: { id: 'asc' }, take }),
      this.prisma.stockItem.findMany({ where: { storeId }, orderBy: { id: 'asc' }, take }),
      this.prisma.inventoryBalance.findMany({ where: { storeId }, orderBy: { id: 'asc' }, take }),
      this.prisma.stockMovement.findMany({ where: { storeId }, orderBy: { id: 'desc' }, take }),
      this.prisma.order.findMany({
        where: { storeId },
        orderBy: { id: 'desc' },
        take,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          customerName: true,
          customerPhone: true,
          customerAddress: true,
          subtotalAmount: true,
          discountAmount: true,
          taxAmount: true,
          totalAmount: true,
          note: true,
          confirmedAt: true,
          fulfilledAt: true,
          canceledAt: true,
          cancelReason: true,
          createdById: true,
          createdAt: true,
          items: {
            select: {
              id: true,
              stockItemId: true,
              skuSnapshot: true,
              nameSnapshot: true,
              unitPriceSnapshot: true,
              costPriceSnapshot: true,
              quantity: true,
              returnedQuantity: true,
              subtotal: true,
            },
          },
        },
      }),
      this.prisma.returnOrder.findMany({
        where: { storeId },
        orderBy: { id: 'desc' },
        take,
        include: { items: true },
      }),
      this.prisma.payment.findMany({
        where: { storeId },
        orderBy: { id: 'desc' },
        take,
        select: { id: true, orderId: true, provider: true, method: true, amount: true, currency: true, status: true, paidAt: true, createdAt: true },
      }),
    ]);

    const tables = { users, warehouses, categories, products, stockItems, inventoryBalances: balances, stockMovements: movements, orders, returnOrders: returns, payments };
    const counts: Record<string, number> = {};
    const truncated: string[] = [];
    const data: Record<string, unknown[]> = {};
    for (const [name, rows] of Object.entries(tables)) {
      const list = rows as unknown[];
      if (list.length > STORE_EXPORT_ROW_LIMIT) truncated.push(name);
      data[name] = list.slice(0, STORE_EXPORT_ROW_LIMIT);
      counts[name] = (data[name] as unknown[]).length;
    }

    const exportedAt = new Date();
    const fileBase = `stockpilot-${store.code}-${toBusinessDateKey(exportedAt)}`;
    let result: { format: 'xlsx' | 'json'; fileName: string; body: string | Buffer };
    if (format === 'json') {
      const body = {
        exportVersion: 1,
        exportedAt: exportedAt.toISOString(),
        rowLimitPerTable: STORE_EXPORT_ROW_LIMIT,
        truncated,
        counts,
        store,
        ...data,
      };
      result = { format, fileName: `${fileBase}.json`, body: JSON.stringify(body, null, 2) };
    } else {
      const owner = users.find((u) => u.id === actorUserId);
      const body = await buildStoreWorkbook({ store, exportedAt, ownerName: owner?.fullName ?? '', truncated, data: { users, warehouses, categories, products, stockItems, balances, movements, orders, returns, payments } });
      result = { format, fileName: `${fileBase}.xlsx`, body };
    }

    // Logged only once the file was actually built, so a failed build never shows as an export.
    await AuditLogService.create(this.prisma, {
      storeId,
      userId: actorUserId,
      action: 'STORE_DATA_EXPORTED',
      entityType: 'STORE',
      entityId: storeId,
      afterJson: { counts, truncated, format },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return result;
  }
}

type Cell = string | number | null | undefined;
const num = (v: unknown): number => Number(v ?? 0);
const fmtDate = (d: Date | null | undefined): string => {
  if (!d) return '';
  const p = new Map(
    new Intl.DateTimeFormat('en-GB', { timeZone: env.APP_TIMEZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return `${p.get('day')}/${p.get('month')}/${p.get('year')} ${p.get('hour')}:${p.get('minute')}`;
};
const label = (map: Record<string, string>, v: string) => map[v] ?? v;

const ORDER_STATUS = { DRAFT: 'Nháp', CONFIRMED: 'Đã xác nhận', FULFILLED: 'Hoàn thành', CANCELED: 'Đã hủy' };
const PAY_METHOD = { CASH: 'Tiền mặt', BANK_TRANSFER: 'Chuyển khoản', PAYOS: 'PayOS/VietQR' };
const PAY_STATUS = { PENDING: 'Chờ thanh toán', PAID: 'Đã thanh toán', FAILED: 'Thất bại', CANCELED: 'Đã hủy', REFUNDED: 'Đã hoàn tiền', PARTIALLY_REFUNDED: 'Hoàn tiền một phần' };
const MOVE_TYPE = { INFLOW: 'Nhập kho', OUTFLOW: 'Xuất kho', AUDIT_ADJUSTMENT: 'Điều chỉnh kiểm kê', ORDER_FULFILL: 'Bán hàng', ORDER_CANCEL_RESTOCK: 'Hoàn kho do hủy đơn', RETURN_RESTOCK: 'Hoàn kho do trả hàng' };
const ROLE = { SHOP_OWNER: 'Chủ cửa hàng', WAREHOUSE_STAFF: 'Nhân viên kho', ADMIN: 'Quản trị viên' };
const TABLE_SHEET: Record<string, string> = {
  users: 'Nhân viên', warehouses: 'Tồn kho', categories: 'Hàng hóa', products: 'Hàng hóa', stockItems: 'Hàng hóa',
  inventoryBalances: 'Tồn kho', stockMovements: 'Biến động kho', orders: 'Đơn hàng', returnOrders: 'Trả hàng', payments: 'Thanh toán',
};

type Loaded<T extends (...a: any) => any> = Awaited<ReturnType<T>>;
interface WorkbookInput {
  store: { name: string; code: string; phone: string | null; address: string | null };
  exportedAt: Date;
  ownerName: string;
  truncated: string[];
  data: {
    users: { id: number; fullName: string; email: string; role: string; isActive: boolean; createdAt: Date }[];
    warehouses: Loaded<PrismaClient['warehouse']['findMany']>;
    categories: Loaded<PrismaClient['category']['findMany']>;
    products: Loaded<PrismaClient['product']['findMany']>;
    stockItems: Loaded<PrismaClient['stockItem']['findMany']>;
    balances: Loaded<PrismaClient['inventoryBalance']['findMany']>;
    movements: Loaded<PrismaClient['stockMovement']['findMany']>;
    orders: any[];
    returns: any[];
    payments: any[];
  };
}

/** Builds the owner-facing workbook from rows already loaded (all scoped by storeId); lookups are in-memory. */
function buildStoreWorkbook({ store, exportedAt, ownerName, truncated, data }: WorkbookInput): Promise<Buffer> {
  const cap = <T>(rows: T[]) => rows.slice(0, STORE_EXPORT_ROW_LIMIT);
  const byId = <T extends { id: number }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));
  const userMap = byId(data.users);
  const whMap = byId(data.warehouses);
  const catMap = byId(data.categories);
  const prodMap = byId(data.products);
  const siMap = byId(data.stockItems);
  const orderMap = byId(data.orders);
  const orderNo = (id: number) => orderMap.get(id)?.orderNumber ?? String(id);
  const sku = (id: number) => siMap.get(id)?.sku ?? '';
  const siName = (id: number) => siMap.get(id)?.name ?? '';

  const stockByItem = new Map<number, number>();
  for (const b of data.balances) stockByItem.set(b.stockItemId, (stockByItem.get(b.stockItemId) ?? 0) + b.quantity);

  const T = (header: string, width = 16): XlsxColumn => ({ header, width });
  const M = (header: string): XlsxColumn => ({ header, width: 16, type: 'money' });
  const N = (header: string): XlsxColumn => ({ header, width: 12, type: 'number' });

  const items: Cell[][] = cap(data.stockItems).map((s) => {
    const p = prodMap.get(s.productId);
    return [s.sku, s.name || p?.name, p?.categoryId ? catMap.get(p.categoryId)?.name : '', s.barcode, num(s.sellingPrice), num(s.costPrice), stockByItem.get(s.id) ?? 0, s.minStockLevel, s.maxStockLevel, p?.code, s.isActive && (p?.isActive ?? true) ? 'Đang bán' : 'Ngừng bán'];
  });
  const balances: Cell[][] = cap(data.balances).map((b) => {
    const cost = num(siMap.get(b.stockItemId)?.costPrice);
    return [whMap.get(b.warehouseId)?.name, sku(b.stockItemId), siName(b.stockItemId), b.quantity, b.reservedQuantity, Math.max(0, b.quantity - b.reservedQuantity), cost, b.quantity * cost];
  });
  const orders: Cell[][] = cap(data.orders).map((o) => [o.orderNumber, fmtDate(o.createdAt), label(ORDER_STATUS, o.status), o.customerName, o.customerPhone, o.customerAddress, num(o.subtotalAmount), num(o.discountAmount), num(o.taxAmount), num(o.totalAmount), o.createdById ? userMap.get(o.createdById)?.fullName : '', o.note, o.cancelReason]);
  const sales: Cell[][] = [];
  for (const o of cap(data.orders)) {
    if (o.status !== 'FULFILLED') continue;
    const when = fmtDate(o.fulfilledAt ?? o.confirmedAt ?? o.createdAt);
    for (const it of o.items) sales.push([o.orderNumber, when, it.skuSnapshot, it.quantity, num(it.unitPriceSnapshot), num(it.costPriceSnapshot), it.nameSnapshot, num(it.subtotal), it.returnedQuantity]);
  }
  const returns: Cell[][] = [];
  for (const r of cap(data.returns)) {
    for (const it of r.items) returns.push([r.returnNumber, orderNo(r.orderId), fmtDate(r.createdAt), sku(it.stockItemId), siName(it.stockItemId), it.quantity, num(it.refundPrice) /* already the line total, see ReturnService */, it.note ?? r.reason, it.isRestockable ? 'Có' : 'Không']);
  }
  const payments: Cell[][] = cap(data.payments).map((p) => [orderNo(p.orderId), label(PAY_METHOD, p.method), num(p.amount), label(PAY_STATUS, p.status), fmtDate(p.paidAt), fmtDate(p.createdAt)]);
  const moves: Cell[][] = cap(data.movements).map((m) => [fmtDate(m.createdAt), whMap.get(m.warehouseId)?.name, sku(m.stockItemId), siName(m.stockItemId), label(MOVE_TYPE, m.type), m.delta, m.beforeQuantity, m.afterQuantity, `${m.referenceType} ${m.referenceId}`, m.note, m.createdById ? userMap.get(m.createdById)?.fullName : '']);
  const staff: Cell[][] = cap(data.users).map((u) => [u.fullName, u.email, label(ROLE, u.role), u.isActive ? 'Đang hoạt động' : 'Đã khóa', fmtDate(u.createdAt)]);

  const sheets: XlsxSheet[] = [
    { name: 'Hàng hóa', columns: [T('Mã hàng'), T('Tên hàng', 32), T('Nhóm hàng'), T('Mã vạch'), M('Giá bán'), M('Giá vốn'), N('Tồn kho'), N('Tồn nhỏ nhất'), N('Tồn lớn nhất'), T('Mã sản phẩm'), T('Trạng thái')], rows: items },
    { name: 'Tồn kho', columns: [T('Kho'), T('Mã hàng'), T('Tên hàng', 32), N('Tồn'), N('Đang giữ'), N('Khả dụng'), M('Giá vốn'), M('Giá trị tồn')], rows: balances },
    { name: 'Đơn hàng', columns: [T('Mã đơn'), T('Thời gian tạo'), T('Trạng thái'), T('Khách hàng'), T('Số điện thoại'), T('Địa chỉ', 28), M('Tạm tính'), M('Giảm giá'), M('Thuế'), M('Tổng tiền'), T('Người tạo'), T('Ghi chú', 28), T('Lý do hủy', 28)], rows: orders },
    { name: 'Bán hàng', columns: [T('Mã hóa đơn'), T('Thời gian'), T('Mã hàng'), N('Số lượng'), M('Giá bán'), M('Giá vốn'), T('Tên hàng', 32), M('Thành tiền'), N('Đã trả lại')], rows: sales },
    { name: 'Trả hàng', columns: [T('Mã phiếu trả'), T('Mã đơn gốc'), T('Thời gian'), T('Mã hàng'), T('Tên hàng', 32), N('Số lượng trả'), M('Tiền hoàn'), T('Lý do', 28), T('Nhập lại kho')], rows: returns },
    { name: 'Thanh toán', columns: [T('Mã đơn'), T('Phương thức'), M('Số tiền'), T('Trạng thái'), T('Thời gian thanh toán'), T('Thời gian tạo')], rows: payments },
    { name: 'Biến động kho', columns: [T('Thời gian'), T('Kho'), T('Mã hàng'), T('Tên hàng', 32), T('Loại'), N('Số lượng'), N('Tồn trước'), N('Tồn sau'), T('Chứng từ', 24), T('Ghi chú', 28), T('Người thực hiện')], rows: moves },
    { name: 'Nhân viên', columns: [T('Họ tên', 24), T('Email', 28), T('Vai trò'), T('Trạng thái'), T('Ngày tạo')], rows: staff },
  ];

  const truncatedSheets = [...new Set(truncated.map((t) => TABLE_SHEET[t] ?? t))];
  const overview: Cell[][] = [
    ['Cửa hàng', store.name],
    ['Mã cửa hàng', store.code],
    ['Số điện thoại', store.phone],
    ['Địa chỉ', store.address],
    ['Thời điểm xuất', fmtDate(exportedAt)],
    ['Người xuất', ownerName],
    ...sheets.map((s): Cell[] => [`Số dòng - ${s.name}`, s.rows.length]),
    ...(truncatedSheets.length ? [['Cảnh báo', `Dữ liệu bị cắt bớt (giới hạn ${STORE_EXPORT_ROW_LIMIT.toLocaleString('vi-VN')} dòng): ${truncatedSheets.join(', ')}`] as Cell[]] : []),
    ['Ghi chú', 'Sheet Hàng hóa và Bán hàng có thể nhập lại vào StockPilot tại Nhập dữ liệu.'],
  ];
  return buildXlsx([{ name: 'Tổng quan', columns: [T('Thông tin', 22), T('Giá trị', 60)], rows: overview }, ...sheets]);
}
