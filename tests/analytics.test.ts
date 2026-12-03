import { AnalyticsService } from '../src/modules/analytics/analytics.service';
import { prisma } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  prisma: {
    order: { aggregate: jest.fn(), findMany: jest.fn() },
    returnOrder: { aggregate: jest.fn(), findMany: jest.fn() },
    inventoryBalance: { findMany: jest.fn() },
    orderItem: { groupBy: jest.fn() },
    historicalSale: { groupBy: jest.fn(), findMany: jest.fn() },
    $queryRaw: jest.fn(),
  },
}));

describe('AnalyticsService - Dashboard Metrics Calculation', () => {
  let analyticsService: AnalyticsService;

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
    ((prisma as any).$queryRaw as jest.Mock).mockResolvedValue([]);
    analyticsService = new AnalyticsService();
  });

  it('phải tính đúng Doanh thu gộp, Khoản hoàn tiền, Doanh thu ròng và Định giá tồn kho theo storeId', async () => {
    // 2 fulfilled orders aggregate: 800,000
    (prisma.order.aggregate as jest.Mock).mockResolvedValue({
      _count: { id: 2 },
      _sum: { totalAmount: 800000 },
    });
    (prisma.order.findMany as jest.Mock).mockResolvedValue([
      { id: 1, totalAmount: 500000, items: [] },
      { id: 2, totalAmount: 300000, items: [] },
    ]);

    // 1 return aggregate: 100,000
    (prisma.returnOrder.aggregate as jest.Mock).mockResolvedValue({
      _count: { id: 1 },
      _sum: { totalRefundAmount: 100000 },
    });

    // Inventory: 10 items * 50,000 cost = 500,000
    (prisma.inventoryBalance.findMany as jest.Mock).mockResolvedValue([
      { quantity: 10, stockItem: { costPrice: 50000, sellingPrice: 100000 } },
    ]);

    const result = await analyticsService.getDashboardMetrics(1);

    expect(result.completedOrdersCount).toBe(2);
    expect(result.grossRevenue).toBe(800000);
    expect(result.refundedAmount).toBe(100000);
    expect(result.netRevenue).toBe(700000); // 800,000 - 100,000
    expect(result.totalStockQuantity).toBe(10);
    expect(result.inventoryValuation).toBe(500000);
  });

  it('trả về nhóm hàng thật của cửa hàng (doanh thu cao trước) và tính "ngày không bán" từ lần bán cuối', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const item = (stockItemId: number, category: string, subtotal: number) => ({
      stockItemId, quantity: 1, subtotal, costPriceSnapshot: subtotal / 2, nameSnapshot: `SP${stockItemId}`, skuSnapshot: `SP${stockItemId}`,
      stockItem: { product: { category: { name: category } } },
    });
    (prisma.order.aggregate as jest.Mock).mockResolvedValue({ _count: { id: 1 }, _sum: { totalAmount: 300000 } });
    (prisma.order.findMany as jest.Mock).mockResolvedValue([
      { id: 1, totalAmount: 300000, items: [item(1, 'Bánh lạnh', 100000), item(2, 'Nguyên liệu', 200000)] },
    ]);
    (prisma.returnOrder.aggregate as jest.Mock).mockResolvedValue({ _count: { id: 0 }, _sum: { totalRefundAmount: 0 } });
    (prisma.inventoryBalance.findMany as jest.Mock).mockResolvedValue([
      { stockItemId: 1, quantity: 5, stockItem: { id: 1, sku: 'SP1', name: 'SP1', costPrice: 1000, sellingPrice: 2000, createdAt: new Date(Date.now() - 400 * DAY) } },
      // Không bán trong kỳ: lần bán cuối 40 ngày trước, dù mã được tạo 400 ngày trước
      { stockItemId: 3, quantity: 2, stockItem: { id: 3, sku: 'SP3', name: 'SP3', costPrice: 1000, sellingPrice: 2000, createdAt: new Date(Date.now() - 400 * DAY) } },
      // Chưa bán lần nào: tính từ ngày tạo
      { stockItemId: 4, quantity: 3, stockItem: { id: 4, sku: 'SP4', name: 'SP4', costPrice: 1000, sellingPrice: 2000, createdAt: new Date(Date.now() - 10 * DAY) } },
    ]);
    (prisma.orderItem.groupBy as jest.Mock).mockResolvedValue([{ stockItemId: 3, _max: { createdAt: new Date(Date.now() - 60 * DAY) } }]);
    (prisma.historicalSale.groupBy as jest.Mock).mockResolvedValue([{ stockItemId: 3, _max: { soldAt: new Date(Date.now() - 40 * DAY) } }]);

    const result = await analyticsService.getDashboardMetrics(1);

    expect(result.categoryStats.map((c: { name: string }) => c.name)).toEqual(['Nguyên liệu', 'Bánh lạnh']);
    expect(prisma.orderItem.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ storeId: 1, stockItemId: { in: [3, 4] }, order: { status: 'FULFILLED' } }) })
    );
    const slow = Object.fromEntries(result.slowMovers.map((m: { sku: string }) => [m.sku, m]));
    expect(Object.keys(slow)).toEqual(['SP3', 'SP4']);
    expect(slow.SP3).toMatchObject({ daysNoSale: 40, neverSold: false });
    expect(slow.SP4).toMatchObject({ daysNoSale: 10, neverSold: true, lastSoldAt: null });
  });
  it('tính lịch sử bán hàng nhập từ file vào báo cáo tháng trước (gom theo mã hóa đơn, không có đơn POS)', async () => {
    const vnNow = new Date(Date.now() + 7 * 3600000);
    // 10:00 VN on the 5th of last month
    const soldAt = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth() - 1, 5, 3, 0, 0));
    const milk = { id: 7, sku: 'SP007', name: 'Sữa', costPrice: 9000, product: { category: { name: 'Đồ uống' } } };
    const history = [
      { id: 1, storeId: 1, stockItemId: 7, externalSku: 'SP007', quantity: 2, totalAmount: 30000, costPriceSnapshot: 10000, soldAt, source: 'CSV', externalOrderId: 'HD1', stockItem: milk },
      { id: 2, storeId: 1, stockItemId: 7, externalSku: 'SP007', quantity: 1, totalAmount: 15000, costPriceSnapshot: null, soldAt, source: 'CSV', externalOrderId: 'HD1', stockItem: milk },
      { id: 3, storeId: 1, stockItemId: null, externalSku: 'SP999', quantity: 1, totalAmount: 5000, costPriceSnapshot: null, soldAt, source: 'CSV', externalOrderId: 'HD2', stockItem: null },
    ];
    (prisma.historicalSale.findMany as jest.Mock).mockImplementation(async (args: any) =>
      history.filter((row) => row.soldAt >= args.where.soldAt.gte && row.soldAt <= args.where.soldAt.lte)
    );
    (prisma.order.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.returnOrder.aggregate as jest.Mock).mockResolvedValue({ _count: { id: 0 }, _sum: { totalRefundAmount: 0 } });
    (prisma.inventoryBalance.findMany as jest.Mock).mockResolvedValue([]);

    const lastYm = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    // Monthly SQL aggregates, in query order: POS orders, imported history, refunds.
    ((prisma as any).$queryRaw as jest.Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ym: lastYm, amount: '50000', cnt: 2n }])
      .mockResolvedValueOnce([]);
    const result: any = await analyticsService.getDashboardMetrics(1, { timeRange: 'last_month' });

    expect(result.grossRevenue).toBe(50000);
    expect(result.orderCount).toBe(2); // HD1 (2 rows) + HD2
    expect(result.totalUnitsSold).toBe(4);
    expect(result.cogs).toBe(2 * 10000 + 1 * 9000); // missing snapshot -> current cost; unknown SKU -> 0
    expect(result.topSellers).toEqual([expect.objectContaining({ id: 7, sku: 'SP007', sold: 3, revenue: 45000 })]);
    const lastMonth = result.monthlyRevenue[result.monthlyRevenue.length - 2];
    expect(lastMonth).toMatchObject({ revenue: 50000, orderCount: 2 });
    expect(result.monthlyRevenue[result.monthlyRevenue.length - 1]).toMatchObject({ revenue: 0, orderCount: 0 });
    expect(prisma.historicalSale.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ storeId: 1 }) }));
    // Daily buckets cover the whole calendar month and the sale lands on the 5th (VN date).
    const daysInLastMonth = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), 0)).getUTCDate();
    expect(result.chartSeries).toHaveLength(daysInLastMonth);
    expect(result.chartSeries[0].date.endsWith('-01')).toBe(true);
    expect(result.chartSeries[4]).toMatchObject({ revenue: 50000, orderCount: 2 });
    expect(result.chartSeries.reduce((sum: number, d: any) => sum + d.revenue, 0)).toBe(50000);
  });
});
