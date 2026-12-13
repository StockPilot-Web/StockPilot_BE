import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { PrismaClient } from '@prisma/client';
import { HistoricalSalesService } from '../../src/modules/historical-sales/historical-sales.service';
import { DecisionEngineService } from '../../src/modules/decision-engine/decision-engine.service';
import { BusinessSyncService } from '../../src/common/services/business-sync.service';
import { addBusinessDays, canonicalDateToBusinessDateKey, toBusinessDateKey } from '../../src/common/utils/business-date';

/**
 * Real MySQL: a store imports one month of sales history BEFORE its products exist,
 * then adds the products. Rows must link (store-scoped, case/space-insensitive), land on
 * Vietnam business days in DailySalesSummary, and feed the Decision Engine.
 */
const rawDbUrl = process.env.TEST_DATABASE_URL;
const dbName = (rawDbUrl ?? '').split('/').pop()?.split('?')[0].toLowerCase() ?? '';
const isLiveDb = Boolean(rawDbUrl) && /(_test|test_|_ci|ci_)/.test(dbName) && !/(prod|_dev|dev_)/.test(dbName);

(isLiveDb ? describe : describe.skip)('MySQL: one month of history imported before products', () => {
  let prisma: PrismaClient;
  let service: HistoricalSalesService;
  const storeIds: number[] = [];
  let storeA: number;
  let userA: number;
  let otherStoreItemId: number;
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const todayKey = toBusinessDateKey(new Date());
  const dayKeys = Array.from({ length: 30 }, (_, i) => addBusinessDays(todayKey, -(i + 1)));

  // 00:30 VN is the previous UTC calendar day: the row must still count on the VN day.
  const rows = dayKeys.flatMap((key) => [
    { sku: 'sp900', quantity: 1, unitPrice: 10000, costPriceSnapshot: 6000, soldAt: new Date(`${key}T00:30:00+07:00`), source: 'CSV', externalOrderId: `A-${key}` },
    { sku: '  SP901 ', quantity: 2, unitPrice: 20000, costPriceSnapshot: null, soldAt: new Date(`${key}T12:00:00+07:00`), source: 'CSV', externalOrderId: `B-${key}` },
  ]);

  const createStore = async (label: string) => {
    const store = await prisma.store.create({ data: { name: `HS backfill ${label} ${suffix}`, code: `HSB_${label}_${suffix}` } });
    storeIds.push(store.id);
    await prisma.warehouse.create({ data: { storeId: store.id, name: 'Main', isDefault: true } });
    return store.id;
  };

  const createItem = async (storeId: number, sku: string) => {
    const product = await prisma.product.create({ data: { storeId, name: `P ${sku}`, code: `${sku}_${storeId}` } });
    const item = await prisma.stockItem.create({
      data: { storeId, productId: product.id, sku, name: sku, costPrice: 6000, sellingPrice: 10000 },
    });
    return item.id;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: rawDbUrl });
    await prisma.$connect();
    service = new HistoricalSalesService(prisma);

    storeA = await createStore('A');
    const user = await prisma.user.create({
      data: { email: `hs_backfill_${suffix}@test.com`, passwordHash: 'x', fullName: 'HS Tester', role: 'SHOP_OWNER', storeId: storeA },
    });
    userA = user.id;

    // Another tenant already owns the same SKU: it must never be matched.
    const storeB = await createStore('B');
    otherStoreItemId = await createItem(storeB, 'SP900');
  });

  afterAll(async () => {
    await BusinessSyncService.getInstance(prisma).flush();
    for (const id of storeIds) {
      await prisma.store.delete({ where: { id } }).catch(() => {});
    }
    await prisma.user.deleteMany({ where: { id: userA } }).catch(() => {});
    await prisma.$disconnect();
  });

  it('links, summarizes on VN days, stays idempotent and feeds the Decision Engine', async () => {
    const preview = await service.previewHistoricalSales(storeA, userA, rows as any);
    expect(preview.warningRows).toBe(60);
    await service.commitHistoricalSales(storeA, userA, preview.jobId);
    await BusinessSyncService.getInstance(prisma).flush();

    expect(await prisma.historicalSale.count({ where: { storeId: storeA, stockItemId: null } })).toBe(60);

    // Products arrive later (same post-commit calls as product import / manual create).
    const sp900 = await createItem(storeA, 'SP900');
    const sp901 = await createItem(storeA, 'SP901');
    const relinked = await service.relinkUnmatchedHistoricalSales(storeA, [sp900, sp901]);
    expect(relinked.relinkedCount).toBe(60);
    await BusinessSyncService.getInstance(prisma).syncAfterHistoricalImport(storeA, relinked.stockItemIds, {
      from: relinked.from!,
      to: relinked.to!,
    });

    expect(await prisma.historicalSale.count({ where: { storeId: storeA, stockItemId: null } })).toBe(0);
    expect(await prisma.historicalSale.count({ where: { storeId: storeA, stockItemId: otherStoreItemId } })).toBe(0);

    const summaries = async (stockItemId: number) =>
      prisma.dailySalesSummary.findMany({ where: { storeId: storeA, stockItemId }, orderBy: { summaryDate: 'asc' } });
    const s900 = await summaries(sp900);
    const s901 = await summaries(sp901);
    expect(s900.map((s) => canonicalDateToBusinessDateKey(s.summaryDate))).toEqual([...dayKeys].reverse());
    expect(s900.every((s) => s.netSoldQty === 1 && Number(s.cogs) === 6000)).toBe(true);
    expect(s901).toHaveLength(30);
    expect(s901.every((s) => s.netSoldQty === 2 && s.historicalCostMissingQty === 2)).toBe(true);

    // Re-importing the same file adds nothing and a rebuild does not double count.
    const again = await service.previewHistoricalSales(storeA, userA, rows as any);
    expect(again.duplicateRows).toBe(60);
    await expect(service.commitHistoricalSales(storeA, userA, again.jobId)).rejects.toThrow();
    await BusinessSyncService.getInstance(prisma).syncAfterHistoricalImport(storeA, [sp900, sp901], {
      from: relinked.from!,
      to: relinked.to!,
    });
    const totalQty = await prisma.dailySalesSummary.aggregate({ where: { storeId: storeA }, _sum: { netSoldQty: true } });
    expect(totalQty._sum.netSoldQty).toBe(90);

    const analysis = await new DecisionEngineService(prisma).recomputeSku(storeA, sp900);
    expect(analysis.historyDays).toBe(30);
    expect(analysis.demand.avg30).toBe(1);
  });

  it('a later history commit also rebuilds the days of older rows it relinks', async () => {
    const oldKey = addBusinessDays(todayKey, -45);
    const newKey = addBusinessDays(todayKey, -35);
    const row = (key: string, id: string) => ({
      sku: 'SP950', quantity: 4, unitPrice: 5000, costPriceSnapshot: null, soldAt: new Date(`${key}T10:00:00+07:00`), source: 'CSV', externalOrderId: id,
    });

    const first = await service.previewHistoricalSales(storeA, userA, [row(oldKey, 'OLD-1')] as any);
    await service.commitHistoricalSales(storeA, userA, first.jobId);
    await BusinessSyncService.getInstance(prisma).flush();

    // Product appears but its post-commit relink was lost (e.g. process restart).
    const sp950 = await createItem(storeA, 'SP950');
    const second = await service.previewHistoricalSales(storeA, userA, [row(newKey, 'NEW-1')] as any);
    await service.commitHistoricalSales(storeA, userA, second.jobId);
    await BusinessSyncService.getInstance(prisma).flush();

    const days = await prisma.dailySalesSummary.findMany({ where: { storeId: storeA, stockItemId: sp950 }, orderBy: { summaryDate: 'asc' } });
    expect(days.map((d) => [canonicalDateToBusinessDateKey(d.summaryDate), d.netSoldQty])).toEqual([
      [oldKey, 4],
      [newKey, 4],
    ]);
  });
});
