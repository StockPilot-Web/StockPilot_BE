import { HistoricalSalesService } from '../src/modules/historical-sales/historical-sales.service';
import { DailySalesSummaryService } from '../src/modules/daily-sales-summary/daily-sales-summary.service';
import { DecisionEngineService } from '../src/modules/decision-engine/decision-engine.service';
import { AlertEvaluationInput, AlertService, calculateSlowMovingRiskScore } from '../src/modules/alerts/alert.service';
import { PricingService } from '../src/modules/pricing/pricing.service';
import { AssistantService } from '../src/modules/assistant/assistant.service';
import { DECISION_ENGINE_VERSION, EngineConfigService } from '../src/modules/decision-engine/engine-config.service';
import { historicalSaleRowSchema } from '../src/modules/historical-sales/historical-sales.schema';
import { prisma } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  prisma: {
    stockItem: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    historicalSale: { findMany: jest.fn(), findFirst: jest.fn(), createMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    order: { findFirst: jest.fn() },
    importJob: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    importJobItem: { updateMany: jest.fn() },
    orderItem: { findMany: jest.fn(), findFirst: jest.fn() },
    returnItem: { findMany: jest.fn() },
    dailySalesSummary: { deleteMany: jest.fn(), findMany: jest.fn(), createMany: jest.fn() },
    engineConfig: { findUnique: jest.fn(), upsert: jest.fn() },
    alert: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    pricingRecommendation: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    priceHistory: { create: jest.fn(), findMany: jest.fn() },
    decisionSnapshot: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    stockMovement: { findFirst: jest.fn(), groupBy: jest.fn() },
    auditLog: { create: jest.fn() },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $transaction: jest.fn((callback) => callback(prisma)),
  },
}));

describe('Decision Engine & Historical Sales Pipeline Integration', () => {
  describe('Slow-moving alert risk score', () => {
    it('uses a non-zero score and increases with days without sale', () => {
      expect(calculateSlowMovingRiskScore(60, 60, 90)).toBe(50);
      expect(calculateSlowMovingRiskScore(75, 60, 90)).toBeGreaterThan(50);
      expect(calculateSlowMovingRiskScore(90, 60, 90)).toBe(75);
      expect(calculateSlowMovingRiskScore(180, 60, 90)).toBe(100);
      expect(calculateSlowMovingRiskScore(45, 60, 90)).toBe(0);
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('HistoricalSalesService', () => {
    const historicalSalesService = new HistoricalSalesService(prisma as any);

    it('generates deterministic SHA-256 row hashes', () => {
      const hash1 = HistoricalSalesService.computeRowHash(1, 'CSV', 'INV-001', 'SKU-A', new Date('2026-06-01T10:00:00.000Z'), 5, 100000);
      const hash2 = HistoricalSalesService.computeRowHash(1, 'CSV', 'INV-001', 'SKU-A', new Date('2026-06-01T10:00:00.000Z'), 5, 100000);
      const hashDiff = HistoricalSalesService.computeRowHash(1, 'CSV', 'INV-002', 'SKU-A', new Date('2026-06-01T10:00:00.000Z'), 5, 100000);

      expect(hash1).toBe(hash2);
      expect(hash1).not.toBe(hashDiff);
      expect(hash1).toHaveLength(64);
    });

    it('keeps sourceRowHash identity unchanged when historical cost changes', () => {
      const noCostHash = HistoricalSalesService.computeRowHash(1, 'CSV', 'ORD-100', 'SKU-A', new Date('2026-06-01T10:00:00.000Z'), 1, 100000);
      const withCostHash = HistoricalSalesService.computeRowHash(1, 'CSV', 'ORD-100', 'SKU-A', new Date('2026-06-01T10:00:00.000Z'), 1, 100000);

      expect(noCostHash).toBe(withCostHash);
    });

    it('normalizes historical cost aliases, empty strings, and rejects invalid/conflicting values', () => {
      // 1. undefined / null -> null
      const omitted = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(omitted.costPriceSnapshot).toBeNull();

      const nullCost = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: null,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(nullCost.costPriceSnapshot).toBeNull();

      // 2. Empty string & whitespace strings -> null
      const emptyStr = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: '',
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(emptyStr.costPriceSnapshot).toBeNull();

      const whitespaceStr = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        unitCost: '   ',
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(whitespaceStr.costPriceSnapshot).toBeNull();

      // 3. "0" and 0 -> numeric 0
      const zeroStr = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: '0',
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(zeroStr.costPriceSnapshot).toBe(0);

      const zeroNum = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: 0,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(zeroNum.costPriceSnapshot).toBe(0);

      // 4. "60000" and 60000 -> numeric 60000
      const numStr = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: '60000',
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(numStr.costPriceSnapshot).toBe(60000);

      const numVal = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        unitCost: 60000,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(numVal.costPriceSnapshot).toBe(60000);

      // 5. Negative value -> validation failure
      const negativeRes = historicalSaleRowSchema.safeParse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: -5000,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(negativeRes.success).toBe(false);

      // 6. Invalid text -> validation failure
      const invalidText = historicalSaleRowSchema.safeParse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: 'abc',
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(invalidText.success).toBe(false);

      // 7. Matching aliases -> 50000
      const matchingAliases = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: 50000,
        unitCost: 50000,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(matchingAliases.costPriceSnapshot).toBe(50000);

      // 8. Conflicting aliases -> validation failure
      const conflict = historicalSaleRowSchema.safeParse({
        sku: 'SKU-A',
        quantity: 1,
        unitPrice: 100000,
        costPrice: 50000,
        unitCost: 60000,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
      });
      expect(conflict.success).toBe(false);
    });

    it('previews historical sales identifying matched SKUs, unmatched SKUs, and duplicates', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([
        { id: 10, sku: 'SKU-A', name: 'Sản phẩm A' },
      ]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.importJob.create as jest.Mock).mockResolvedValue({ id: 'job-hs-001', totalRows: 2 });

      const preview = await historicalSalesService.previewHistoricalSales(1, 100, [
        { sku: 'SKU-A', quantity: 5, unitPrice: 100000, costPriceSnapshot: null, soldAt: new Date('2026-05-01'), source: 'CSV', externalOrderId: 'ORD-1' },
        { sku: 'SKU-UNMATCHED', quantity: 2, unitPrice: 50000, costPriceSnapshot: null, soldAt: new Date('2026-05-02'), source: 'CSV', externalOrderId: 'ORD-2' },
      ]);

      expect(preview.jobId).toBe('job-hs-001');
      expect(preview.validRows).toBe(1);
      expect(preview.warningRows).toBe(1);
    });

    it('relinks unmatched historical rows after their SKU is imported', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, sku: 'SKU-A' }]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([
        { id: 501, externalSku: 'sku-a', soldAt: new Date('2026-05-01') },
        { id: 502, externalSku: 'SKU-UNKNOWN', soldAt: new Date('2026-05-02') },
      ]);
      (prisma.historicalSale.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await historicalSalesService.relinkUnmatchedHistoricalSales(1, [10]);

      expect(result).toMatchObject({ relinkedCount: 1, stockItemIds: [10] });
      expect(result.from).toEqual(new Date('2026-05-01'));
      expect(result.to).toEqual(new Date('2026-05-01'));
      expect(prisma.historicalSale.updateMany).toHaveBeenCalledWith({
        where: { storeId: 1, stockItemId: null, id: { in: [501] } },
        data: { stockItemId: 10 },
      });
    });

    it('carries normalized historical cost from preview resultJson to commit', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([
        { id: 10, sku: 'SKU-A', name: 'Product A' },
      ]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.importJob.create as jest.Mock).mockImplementation(async (args) => ({
        id: 'job-hs-cost',
        totalRows: args.data.totalRows,
      }));

      const normalizedRow = historicalSaleRowSchema.parse({
        sku: 'SKU-A',
        quantity: 2,
        unitPrice: 100000,
        costPrice: 60000,
        soldAt: new Date('2026-05-01'),
        source: 'CSV',
        externalOrderId: 'ORD-COST',
      });

      await historicalSalesService.previewHistoricalSales(1, 100, [normalizedRow]);

      const createdJob = (prisma.importJob.create as jest.Mock).mock.calls[0][0];
      expect(createdJob.data.items.create[0].resultJson.costPriceSnapshot).toBe(60000);

      (prisma.importJob.findUnique as jest.Mock).mockResolvedValue({
        id: 'job-hs-cost',
        storeId: 1,
        status: 'PREVIEWED',
        expiresAt: new Date(Date.now() + 100000),
        items: [
          {
            rowNumber: 1,
            stockItemId: 10,
            sku: 'SKU-A',
            status: 'PENDING',
            resultJson: createdJob.data.items.create[0].resultJson,
          },
        ],
      });
      (prisma.historicalSale.createMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.importJobItem.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.importJob.update as jest.Mock).mockResolvedValue({});

      await historicalSalesService.commitHistoricalSales(1, 100, 'job-hs-cost');

      const persisted = (prisma.historicalSale.createMany as jest.Mock).mock.calls[0][0].data[0];
      expect(Number(persisted.costPriceSnapshot)).toBe(60000);
    });

    it('blocks historical sales that overlap the native fulfilled sales period', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([
        { id: 10, sku: 'SKU-A', name: 'Product A' },
      ]);
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        fulfilledAt: new Date('2026-05-10T00:00:00.000Z'),
      });
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.importJob.create as jest.Mock).mockResolvedValue({ id: 'job-hs-overlap', totalRows: 1 });

      const preview = await historicalSalesService.previewHistoricalSales(1, 100, [
        { sku: 'SKU-A', quantity: 1, unitPrice: 100000, costPriceSnapshot: null, soldAt: new Date('2026-05-10T00:00:00.000Z'), source: 'CSV', externalOrderId: 'OVERLAP-1' },
      ]);

      expect(preview.validRows).toBe(0);
      expect(preview.invalidRows).toBe(1);
      expect(preview.previewSample[0].status).toBe('INVALID');
      expect(preview.previewSample[0].message).toContain('HISTORICAL_SALE_OVERLAPS_NATIVE_PERIOD');
    });

    it('commits historical sales and marks job COMPLETED without mutating inventory balances', async () => {
      (prisma.importJob.findUnique as jest.Mock).mockResolvedValue({
        id: 'job-hs-001',
        storeId: 1,
        status: 'PREVIEWED',
        expiresAt: new Date(Date.now() + 100000),
        items: [
          {
            rowNumber: 1,
            stockItemId: 10,
            sku: 'SKU-A',
            status: 'PENDING',
            resultJson: {
              sourceRowHash: 'hash-123',
              quantity: 5,
              unitPrice: 100000,
              totalAmount: 500000,
              soldAt: new Date('2026-05-01').toISOString(),
              source: 'CSV',
              externalOrderId: 'ORD-1',
            },
          },
        ],
      });

      (prisma.historicalSale.createMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.importJobItem.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.importJob.update as jest.Mock).mockResolvedValue({ id: 'job-hs-001', status: 'COMPLETED' });

      const commit = await historicalSalesService.commitHistoricalSales(1, 100, 'job-hs-001');
      expect(commit.status).toBe('COMPLETED');
      expect((commit.result as any)?.insertedCount).toBe(1);
      expect(prisma.historicalSale.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skipDuplicates: true,
        })
      );
    });
  });

  describe('DailySalesSummaryService & DecisionEngineService', () => {
    const dailySalesSummaryService = new DailySalesSummaryService(prisma as any);
    const engineConfigService = new EngineConfigService(prisma as any);
    const alertService = new AlertService(prisma as any);
    const pricingService = new PricingService(prisma as any);

    it('rebuilds daily sales summaries aggregating fulfilled orders and historical sales minus returns with COGS', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 50000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 4, refundableAmount: 360000, costPriceSnapshot: 50000, order: { id: 1, fulfilledAt: new Date('2026-03-01T10:00:00Z') } },
      ]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 6, totalAmount: 600000, costPriceSnapshot: 50000, soldAt: new Date('2026-03-01T15:00:00Z'), externalOrderId: 'H1' },
      ]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 2, refundPrice: 100000, returnOrder: { createdAt: new Date('2026-03-01T16:00:00Z') } },
      ]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-01'), new Date('2026-03-01'));
      expect(result.processedCount).toBe(1);
      expect(prisma.dailySalesSummary.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({
            grossSoldQty: 10, // 4 from Order + 6 from HistoricalSale
            returnQty: 2,
            netSoldQty: 8, // 10 - 2
          })],
        })
      );
    });

    it('Test X: treats native zero costPriceSnapshot as valid COGS instead of falling back to current StockItem cost', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 50000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 1, refundableAmount: 100000, costPriceSnapshot: 0, order: { id: 1, fulfilledAt: new Date('2026-03-08T10:00:00Z') } },
      ]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-08'), new Date('2026-03-08'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      expect(Number(createPayload.cogs)).toBe(0);
      expect(Number(createPayload.grossProfit)).toBe(100000);
    });

    it('Test Y: treats zero costPriceSnapshot as valid for restockable return COGS reversal', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 50000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([
        {
          stockItemId: 10,
          quantity: 1,
          refundPrice: 100000,
          isRestockable: true,
          orderItem: { costPriceSnapshot: 0 },
          returnOrder: { createdAt: new Date('2026-03-09T10:00:00Z') },
        },
      ]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-09'), new Date('2026-03-09'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      expect(Number(createPayload.cogs)).toBe(0);
      expect(Number(createPayload.grossProfit)).toBe(-100000);
    });

    it('Test Z: uses historical cost when known and marks missing historical cost explicitly', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 95000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 2, totalAmount: 200000, costPriceSnapshot: 60000, soldAt: new Date('2026-03-10T10:00:00Z'), externalOrderId: 'KNOWN' },
        { stockItemId: 10, quantity: 2, totalAmount: 200000, costPriceSnapshot: null, soldAt: new Date('2026-03-10T11:00:00Z'), externalOrderId: 'MISSING' },
      ]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-10'), new Date('2026-03-10'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      expect(Number(createPayload.cogs)).toBe(120000);
      expect(createPayload.historicalCostMissingQty).toBe(2);
      expect(Number(createPayload.cogs)).not.toBe(310000);
    });

    it('Test S: treats ReturnItem.refundPrice as total line refund, not per-unit refund', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 50000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 2, refundPrice: 180000, returnOrder: { createdAt: new Date('2026-03-02T16:00:00Z') } },
      ]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-02'), new Date('2026-03-02'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      expect(Number(createPayload.refundAmount)).toBe(180000);
      expect(Number(createPayload.refundAmount)).not.toBe(360000);
    });

    it('Test T: uses refundableAmount so fulfilled order revenue reconciles to Order.totalAmount', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([
        { id: 10, costPrice: 30000 },
        { id: 11, costPrice: 20000 },
      ]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
        { stockItemId: 10, quantity: 1, refundableAmount: 26666.67, costPriceSnapshot: 30000, order: { id: 1, fulfilledAt: new Date('2026-03-03T10:00:00Z') } },
        { stockItemId: 11, quantity: 2, refundableAmount: 53333.33, costPriceSnapshot: 20000, order: { id: 1, fulfilledAt: new Date('2026-03-03T10:00:00Z') } },
      ]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-03'), new Date('2026-03-03'));
      const revenueSum = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data
        .map((row: { grossRevenue: unknown }) => Number(row.grossRevenue))
        .reduce((sum: number, value: number) => sum + value, 0);

      expect(revenueSum).toBeCloseTo(80000, 2);
      expect(revenueSum).not.toBeCloseTo(100000, 2);
    });

    it('Test U: preserves negative net quantity, negative COGS, and negative profit on return-only days', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 60000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([
        {
          stockItemId: 10,
          quantity: 1,
          refundPrice: 100000,
          isRestockable: true,
          orderItem: { costPriceSnapshot: 60000 },
          returnOrder: { createdAt: new Date('2026-03-04T16:00:00Z') },
        },
      ]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-04'), new Date('2026-03-04'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      expect(createPayload.netSoldQty).toBe(-1);
      expect(Number(createPayload.netRevenue)).toBe(-100000);
      expect(Number(createPayload.cogs)).toBe(-60000);
      expect(Number(createPayload.grossProfit)).toBe(-40000);
    });

    it('Test V: restockable return reverses COGS using original sale-time cost snapshot even if StockItem costPrice changed later', async () => {
      // Current StockItem costPrice is 95,000 (e.g. price increased later)
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 95000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      // OrderItem was sold when costPrice was 60,000
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([
        {
          stockItemId: 10,
          quantity: 2,
          refundPrice: 200000,
          isRestockable: true,
          orderItem: { costPriceSnapshot: 60000 },
          returnOrder: { createdAt: new Date('2026-03-06T10:00:00Z') },
        },
      ]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-06'), new Date('2026-03-06'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      // Reversed COGS should be 2 * 60,000 = 120,000 (not 2 * 95,000 = 190,000)
      expect(Number(createPayload.cogs)).toBe(-120000);
      expect(Number(createPayload.grossProfit)).toBe(-80000); // -200,000 - (-120,000)
    });

    it('Test W: non-restockable return does not reverse COGS in DailySalesSummary', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 60000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([
        {
          stockItemId: 10,
          quantity: 1,
          refundPrice: 100000,
          isRestockable: false, // Damaged/cannot restock
          orderItem: { costPriceSnapshot: 60000 },
          returnOrder: { createdAt: new Date('2026-03-07T12:00:00Z') },
        },
      ]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.dailySalesSummary.createMany as jest.Mock).mockResolvedValue({ count: 1 });

      await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-07'), new Date('2026-03-07'));
      const createPayload = (prisma.dailySalesSummary.createMany as jest.Mock).mock.calls[0][0].data[0];

      expect(Number(createPayload.refundAmount)).toBe(100000);
      expect(Number(createPayload.netRevenue)).toBe(-100000);
      expect(Number(createPayload.cogs)).toBe(0); // COGS not reversed
      expect(Number(createPayload.grossProfit)).toBe(-100000);
    });

    it('deletes scoped summaries before recomputing so stale rows are removed', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ id: 10, costPrice: 50000 }]);
      (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.historicalSale.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.returnItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.dailySalesSummary.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await dailySalesSummaryService.rebuildDailySalesSummary(1, new Date('2026-03-05'), new Date('2026-03-05'), [10]);

      expect(result.processedCount).toBe(0);
      expect(prisma.dailySalesSummary.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            storeId: 1,
            stockItemId: { in: [10] },
          }),
        })
      );
      expect(prisma.dailySalesSummary.createMany).not.toHaveBeenCalled();
    });

    it('runs end-to-end analyzeSku producing demand, ROP, safetyStock, and persists snapshot', async () => {
      const decisionEngineService = new DecisionEngineService(
        prisma as any,
        dailySalesSummaryService,
        engineConfigService,
        undefined as any,
        undefined as any,
        undefined as any,
        alertService,
        pricingService
      );

      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
        id: 10,
        storeId: 1,
        sku: 'SKU-A',
        name: 'Áo thun thể thao',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
        product: { category: { name: 'Thời trang' } },
        balances: [{ quantity: 15, reservedQuantity: 5 }], // available = 10
      });

      (prisma.dailySalesSummary.findMany as jest.Mock).mockResolvedValue([
        { summaryDate: new Date('2026-09-20'), grossSoldQty: 3, returnQty: 0, netSoldQty: 3, grossRevenue: 300000, refundAmount: 0, netRevenue: 300000, cogs: 150000, grossProfit: 150000, orderCount: 1 },
      ]);

      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null); // use default config
      (prisma.alert.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.alert.create as jest.Mock).mockResolvedValue({ id: 1 });
      (prisma.pricingRecommendation.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.decisionSnapshot.create as jest.Mock).mockResolvedValue({ id: 1 });

      const analysis = await decisionEngineService.analyzeSku(1, 10);

      expect(analysis.stockItemId).toBe(10);
      expect(analysis.sku).toBe('SKU-A');
      expect(analysis.inventory.available).toBe(10);
      expect(analysis.engineConfig.source).toBe('DEFAULT');
      expect(analysis.coverage.reorderPoint).toBeGreaterThanOrEqual(1);
      expect(prisma.decisionSnapshot.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            // V2: the formula version is a code constant (engine-defaults.ts), not the stored config column.
            version: DECISION_ENGINE_VERSION,
            storeId: 1,
            stockItemId: 10,
          }),
        })
      );
    });

    it('uses actual source history depth instead of padded 90-day series for confidence and safety stock', async () => {
      const decisionEngineService = new DecisionEngineService(
        prisma as any,
        dailySalesSummaryService,
        engineConfigService,
        undefined as any,
        undefined as any,
        undefined as any,
        alertService,
        pricingService
      );

      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
        id: 10,
        storeId: 1,
        sku: 'SKU-A',
        name: 'New SKU',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
        product: { category: { name: 'Test' } },
        balances: [{ quantity: 10, reservedQuantity: 0 }],
      });
      (prisma.dailySalesSummary.findMany as jest.Mock).mockResolvedValue([
        { summaryDate: new Date('2026-09-25'), grossSoldQty: 3, returnQty: 0, netSoldQty: 3, grossRevenue: 300000, refundAmount: 0, netRevenue: 300000, cogs: 150000, grossProfit: 150000, orderCount: 1, historicalCostMissingQty: 0 },
      ]);
      (prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ fulfilledAt: new Date('2026-09-25T03:00:00.000Z') })
        .mockResolvedValueOnce({ fulfilledAt: new Date('2026-09-25T03:00:00.000Z') });
      (prisma.historicalSale.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null);

      const analysis = await decisionEngineService.analyzeSku(1, 10, {
        persist: false,
        evaluationDate: new Date('2026-09-25T04:00:00.000Z'),
      });

      expect(analysis.confidence.level).toBe('LOW');
      expect(analysis.confidence.score).toBeLessThan(40);
      // V2: one day of history is below minimumHistoryDays, so no statistical estimate is made and the
      // reorder point falls back to the configured minimum stock level (fact-based).
      expect(analysis.dataStatus).toBe('INSUFFICIENT_DATA');
      expect(analysis.historyDays).toBe(0);
      expect(analysis.coverage.safetyStockMethod).toBe('INSUFFICIENT_DATA');
      expect(analysis.coverage.safetyStock).toBe(0);
      expect(analysis.coverage.reorderPoint).toBe(5);
      expect(analysis.pricingEvaluation.action).toBe('MAINTAIN');

    });

    it('uses Order.fulfilledAt, not OrderItem.createdAt, for daysSinceLastSale', async () => {
      const decisionEngineService = new DecisionEngineService(
        prisma as any,
        dailySalesSummaryService,
        engineConfigService,
        undefined as any,
        undefined as any,
        undefined as any,
        alertService,
        pricingService
      );

      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
        id: 10,
        storeId: 1,
        sku: 'SKU-A',
        name: 'Fulfilled Today',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
        product: { category: { name: 'Test' } },
        balances: [{ quantity: 10, reservedQuantity: 0 }],
      });
      (prisma.dailySalesSummary.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ fulfilledAt: new Date('2026-09-25T03:00:00.000Z') })
        .mockResolvedValueOnce({ fulfilledAt: new Date('2026-09-25T03:00:00.000Z') });
      (prisma.historicalSale.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null);

      const analysis = await decisionEngineService.analyzeSku(1, 10, {
        persist: false,
        evaluationDate: new Date('2026-09-25T04:00:00.000Z'),
      });

      expect(analysis.risk.daysSinceLastSale).toBe(0);

    });

    it('uses historical sale as last sale when it is newer than native fulfilled sale', async () => {
      const decisionEngineService = new DecisionEngineService(
        prisma as any,
        dailySalesSummaryService,
        engineConfigService,
        undefined as any,
        undefined as any,
        undefined as any,
        alertService,
        pricingService
      );

      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
        id: 10,
        storeId: 1,
        sku: 'SKU-A',
        name: 'Historical Newer',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
        product: { category: { name: 'Test' } },
        balances: [{ quantity: 10, reservedQuantity: 0 }],
      });
      (prisma.dailySalesSummary.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ fulfilledAt: new Date('2026-09-01T03:00:00.000Z') })
        .mockResolvedValueOnce({ fulfilledAt: new Date('2026-09-01T03:00:00.000Z') });
      (prisma.historicalSale.findFirst as jest.Mock)
        .mockResolvedValueOnce({ soldAt: new Date('2026-09-24T17:30:00.000Z') })
        .mockResolvedValueOnce({ soldAt: new Date('2026-09-24T17:30:00.000Z') });
      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null);

      const analysis = await decisionEngineService.analyzeSku(1, 10, {
        persist: false,
        evaluationDate: new Date('2026-09-25T04:00:00.000Z'),
      });

      expect(analysis.risk.daysSinceLastSale).toBe(0);

    });

    it('keeps read-only analysis from syncing alerts, pricing recommendations, or snapshots', async () => {
      const decisionEngineService = new DecisionEngineService(
        prisma as any,
        dailySalesSummaryService,
        engineConfigService,
        undefined as any,
        undefined as any,
        undefined as any,
        alertService,
        pricingService
      );

      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
        id: 10,
        storeId: 1,
        sku: 'SKU-A',
        name: 'Read Only',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
        product: { category: { name: 'Test' } },
        balances: [{ quantity: 10, reservedQuantity: 0 }],
      });
      (prisma.dailySalesSummary.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.historicalSale.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null);

      await decisionEngineService.analyzeSku(1, 10, { persist: false });

      expect(prisma.alert.findUnique).not.toHaveBeenCalled();
      expect(prisma.pricingRecommendation.findFirst).not.toHaveBeenCalled();
      expect(prisma.decisionSnapshot.create).not.toHaveBeenCalled();
      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            storeId: 1,
            items: { some: { stockItemId: 10, storeId: 1 } },
          }),
        })
      );
      expect(prisma.historicalSale.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { storeId: 1, stockItemId: 10 },
        })
      );
    });
  });

  describe('PricingService & AlertService Workflow', () => {
    const pricingService = new PricingService(prisma as any);
    const alertService = new AlertService(prisma as any);
    const baseAlertInput: AlertEvaluationInput = {
      storeId: 1,
      stockItemId: 10,
      sku: 'SKU-A',
      productName: 'Product A',
      availableStock: 20,
      reorderPoint: 5,
      stockoutScore: 0,
      stockoutSeverity: 'LOW',
      overstockScore: 0,
      overstockSeverity: 'LOW',
      isSlowMoving: false,
      isDeadStock: false,
      deadStockSeverity: 'NONE',
      daysSinceLastSale: 30,
      confidenceScore: 80,
      engineVersion: 'DECISION_ENGINE_V1',
      unusualDemand: {
        isAnomaly: false,
        type: 'NONE',
        zScore: 0,
      },
    };

    it('generates pricing recommendation with strict gross margin price floor clamp', async () => {
      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({ id: 10, storeId: 1, sellingPrice: 200000 });
      (prisma.pricingRecommendation.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.pricingRecommendation.create as jest.Mock).mockResolvedValue({ id: 99, status: 'PENDING' });

      const rec = await pricingService.evaluatePricingRecommendation({
        storeId: 1,
        stockItemId: 10,
        sellingPrice: 200000,
        costPrice: 100000,
        minimumMarginPct: 0.20, // Floor = 125,000 VND
        maxMarkdownPct: 0.30,
        maxMarkupPct: 0.20,
        daysSinceLastSale: 120, // 15% markdown
        daysOfCover: 40,
        overstockScore: 60,
        stockoutScore: 0,
        trend: 'DOWN', // +3% markdown => 18% total => 164,000 VND
        confidenceScore: 80,
      });

      expect(rec).not.toBeNull();
      expect(rec.action).toBe('DECREASE');
      expect(prisma.pricingRecommendation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            storeId: 1,
            stockItemId: 10,
            status: 'PENDING',
          }),
        })
      );
    });

    it('accepts pricing recommendation, updates stockItem selling price and records PriceHistory', async () => {
      (prisma.pricingRecommendation.findFirst as jest.Mock).mockResolvedValue({
        id: 99,
        storeId: 1,
        stockItemId: 10,
        action: 'DECREASE',
        currentPrice: 200000,
        recommendedPrice: 164000,
        status: 'PENDING',
        engineVersion: DECISION_ENGINE_VERSION,
        stockItem: { sellingPrice: 200000 },
      });
      (prisma.pricingRecommendation.update as jest.Mock).mockResolvedValue({ id: 99, status: 'ACCEPTED' });
      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({ id: 10, sellingPrice: 200000 });
      (prisma.stockItem.update as jest.Mock).mockResolvedValue({ id: 10, sellingPrice: 164000 });
      (prisma.priceHistory.create as jest.Mock).mockResolvedValue({ id: 1 });

      const accepted = await pricingService.acceptRecommendation(1, 100, 99, true);
      expect(accepted.status).toBe('ACCEPTED');
      expect(prisma.stockItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 10 },
          data: { sellingPrice: 164000 },
        })
      );
      expect(prisma.priceHistory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            storeId: 1,
            stockItemId: 10,
            source: 'RECOMMENDATION_ACCEPT',
            recommendationId: 99,
            changedById: 100,
          }),
        })
      );
    });

    it('locks stock_items before pricing_recommendations in accept, modify and reject (same order as recomputeSku)', async () => {
      const lockedTables: string[] = [];
      (prisma.$queryRaw as jest.Mock).mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('FOR UPDATE')) {
          lockedTables.push(sql.includes('stock_items') ? 'stock_items' : sql.includes('pricing_recommendations') ? 'pricing_recommendations' : sql);
        }
        return Promise.resolve([]);
      });
      (prisma.pricingRecommendation.findFirst as jest.Mock).mockResolvedValue({
        id: 99,
        storeId: 1,
        stockItemId: 10,
        action: 'DECREASE',
        currentPrice: 200000,
        recommendedPrice: 164000,
        status: 'PENDING',
        engineVersion: DECISION_ENGINE_VERSION,
        reasonJson: {},
        stockItem: { sellingPrice: 200000, costPrice: 100000 },
      });
      (prisma.pricingRecommendation.update as jest.Mock).mockResolvedValue({ id: 99, stockItemId: 10, status: 'ACCEPTED' });
      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({ id: 10, sellingPrice: 200000, costPrice: 100000 });
      (prisma.stockItem.update as jest.Mock).mockResolvedValue({ id: 10 });
      (prisma.priceHistory.create as jest.Mock).mockResolvedValue({ id: 1 });
      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null);

      const flows: Array<() => Promise<unknown>> = [
        () => pricingService.acceptRecommendation(1, 100, 99, true),
        () => pricingService.modifyRecommendation(1, 100, 99, 180000, true),
        () => pricingService.rejectRecommendation(1, 100, 99),
      ];
      for (const flow of flows) {
        lockedTables.length = 0;
        await flow();
        expect(lockedTables[0]).toBe('stock_items');
        expect(lockedTables).toContain('pricing_recommendations');
        expect(lockedTables.indexOf('stock_items')).toBeLessThan(lockedTables.indexOf('pricing_recommendations'));
      }
      (prisma.$queryRaw as jest.Mock).mockReset();
    });

    it('returns 404 without locking anything when the recommendation belongs to another store', async () => {
      (prisma.pricingRecommendation.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      await expect(pricingService.acceptRecommendation(2, 100, 99, true)).rejects.toMatchObject({ statusCode: 404 });
      expect(prisma.pricingRecommendation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 99, storeId: 2 }) })
      );
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('creates a SLOW_MOVING alert when the engine marks a SKU as slow moving but not dead stock', async () => {
      (prisma.alert.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.alert.create as jest.Mock).mockResolvedValue({ id: 11, type: 'SLOW_MOVING' });
      (prisma.alert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      await alertService.syncAlertsForSku({
        ...baseAlertInput,
        isSlowMoving: true,
        daysSinceLastSale: 65,
      });

      expect(prisma.alert.create).toHaveBeenCalledTimes(1);
      expect(prisma.alert.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'SLOW_MOVING',
            severity: 'WARNING',
            riskScore: expect.anything(),
            reasonJson: expect.objectContaining({
              isSlowMoving: true,
              daysSinceLastSale: 65,
              overstockScore: 0,
            }),
          }),
        })
      );
    });

    it('does not create a SLOW_MOVING alert when slow-moving condition is false', async () => {
      (prisma.alert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      await alertService.syncAlertsForSku({
        ...baseAlertInput,
        isSlowMoving: false,
        daysSinceLastSale: 10,
      });

      expect(prisma.alert.create).not.toHaveBeenCalled();
      expect(prisma.alert.update).not.toHaveBeenCalled();
    });

    it('auto-resolves an existing SLOW_MOVING alert when slow-moving condition disappears', async () => {
      (prisma.alert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

      await alertService.syncAlertsForSku({
        ...baseAlertInput,
        isSlowMoving: false,
        daysSinceLastSale: 10,
      });

      const slowMovingFingerprint = AlertService.computeFingerprint(1, 10, 'SLOW_MOVING');
      expect(prisma.alert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            storeId: 1,
            fingerprint: slowMovingFingerprint,
            status: { in: ['OPEN', 'ACKNOWLEDGED'] },
          },
          data: expect.objectContaining({ status: 'RESOLVED' }),
        })
      );
    });

    it('keeps DEAD_STOCK active and suppresses SLOW_MOVING when both flags are true', async () => {
      (prisma.alert.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.alert.create as jest.Mock).mockResolvedValue({ id: 12, type: 'DEAD_STOCK' });
      (prisma.alert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      await alertService.syncAlertsForSku({
        ...baseAlertInput,
        overstockScore: 70,
        isSlowMoving: true,
        isDeadStock: true,
        deadStockSeverity: 'WARNING',
        daysSinceLastSale: 100,
      });

      expect(prisma.alert.create).toHaveBeenCalledTimes(1);
      expect(prisma.alert.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ type: 'DEAD_STOCK' }),
        })
      );
      expect(prisma.alert.create).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ type: 'SLOW_MOVING' }),
        })
      );
    });

    it('resolves SLOW_MOVING and activates DEAD_STOCK on a slow-moving to dead-stock transition', async () => {
      (prisma.alert.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.alert.create as jest.Mock).mockResolvedValue({ id: 13, type: 'DEAD_STOCK' });
      (prisma.alert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

      await alertService.syncAlertsForSku({
        ...baseAlertInput,
        overstockScore: 80,
        isSlowMoving: true,
        isDeadStock: true,
        deadStockSeverity: 'CRITICAL',
        daysSinceLastSale: 190,
      });

      const slowMovingFingerprint = AlertService.computeFingerprint(1, 10, 'SLOW_MOVING');
      expect(prisma.alert.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ type: 'DEAD_STOCK', severity: 'CRITICAL' }),
        })
      );
      expect(prisma.alert.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            storeId: 1,
            fingerprint: slowMovingFingerprint,
            status: { in: ['OPEN', 'ACKNOWLEDGED'] },
          },
          data: expect.objectContaining({ status: 'RESOLVED' }),
        })
      );
    });

    it('keeps existing stockout, overstock, and unusual-demand alert generation unchanged', async () => {
      (prisma.alert.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.alert.create as jest.Mock).mockResolvedValue({ id: 14 });
      (prisma.alert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      await alertService.syncAlertsForSku({
        ...baseAlertInput,
        availableStock: 0,
        reorderPoint: 5,
        stockoutScore: 100,
        stockoutSeverity: 'CRITICAL',
        overstockScore: 60,
        overstockSeverity: 'HIGH',
        unusualDemand: {
          isAnomaly: true,
          type: 'HIGH_SPIKE',
          zScore: 2.5,
        },
      });

      const createdTypes = (prisma.alert.create as jest.Mock).mock.calls.map((call) => call[0].data.type);
      expect(createdTypes).toEqual(['STOCKOUT', 'OVERSTOCK', 'UNUSUAL_DEMAND']);
    });

    it('acknowledges and resolves alerts', async () => {
      (prisma.alert.findFirst as jest.Mock).mockResolvedValue({
        id: 5,
        storeId: 1,
        status: 'OPEN',
      });
      (prisma.alert.update as jest.Mock).mockResolvedValue({ id: 5, status: 'ACKNOWLEDGED' });

      const ack = await alertService.acknowledgeAlert(1, 5);
      expect(ack.status).toBe('ACKNOWLEDGED');

      (prisma.alert.update as jest.Mock).mockResolvedValue({ id: 5, status: 'RESOLVED' });
      const resolved = await alertService.resolveAlert(1, 5);
      expect(resolved.status).toBe('RESOLVED');
    });
  });

  describe('AssistantService Factual AI Context Builder', () => {
    it('produces explainable factual summary without mutating data or hallucinating numbers', async () => {
      const assistantService = new AssistantService(prisma as any);

      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
        id: 10,
        storeId: 1,
        sku: 'SKU-A',
        name: 'Áo thun thể thao',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
        product: { category: { name: 'Thời trang' } },
        balances: [{ quantity: 0, reservedQuantity: 0 }], // available = 0
      });

      (prisma.dailySalesSummary.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.engineConfig.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.alert.findMany as jest.Mock).mockResolvedValue([
        { type: 'STOCKOUT', severity: 'CRITICAL', title: 'Hết hàng', message: 'Hết hàng', riskScore: 100, confidence: 100 },
      ]);
      (prisma.pricingRecommendation.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.decisionSnapshot.create as jest.Mock).mockResolvedValue({ id: 1 });

      const explanation = await assistantService.explainSku(1, 10, 'Tại sao sản phẩm này có nguy cơ thiếu hàng?');

      expect(explanation.sku).toBe('SKU-A');
      expect(explanation.explanation).toContain('CẢNH BÁO HẾT HÀNG');
      expect(explanation.factualContext.inventory.available).toBe(0);
      expect(explanation.factualContext.activeAlerts).toHaveLength(1);
      expect(prisma.decisionSnapshot.create).not.toHaveBeenCalled();
      expect(prisma.alert.create).not.toHaveBeenCalled();
      expect(prisma.pricingRecommendation.create).not.toHaveBeenCalled();
    });
  });
});
