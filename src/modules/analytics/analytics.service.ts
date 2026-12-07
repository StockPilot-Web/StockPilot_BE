import { Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { toNumber } from '../../common/utils/decimal';
import { toBusinessDateKey } from '../../common/utils/business-date';
import { validPendingRecommendationWhere } from '../pricing/pending-recommendation';

export interface AnalyticsQueryOptions {
  timeRange?: string; // 'today' | '7d' | '30d' | 'month' | 'last_month' | 'year' | 'custom'
  from?: string;
  to?: string;
}

export class AnalyticsService {
  /**
   * Imported sales history shaped like fulfilled orders (grouped by invoice code) so every report
   * counts it. No double counting with POS: history on/after the first POS sale is rejected at import.
   * Missing cost snapshot falls back to the SKU's current cost price.
   */
  private async loadHistoricalOrders(storeId: number, from: Date, to: Date, detail: 'full' | 'cost' = 'full') {
    if (!prisma.historicalSale?.findMany) return [];
    const rows: any[] = await prisma.historicalSale.findMany({
      where: { storeId, soldAt: { gte: from, lte: to } },
      // 'cost' (previous period: totals and COGS only) skips the product/category join.
      include: {
        stockItem:
          detail === 'full'
            ? { include: { product: { include: { category: true } } } }
            : { select: { costPrice: true, name: true, sku: true } },
      },
      orderBy: { soldAt: 'asc' },
    });

    const orders = new Map<string, { id: number; totalAmount: number; fulfilledAt: Date; createdAt: Date; items: any[] }>();
    for (const row of rows ?? []) {
      // Invoice codes can restart daily or repeat across files: one order = one code on one VN day.
      const key = row.externalOrderId
        ? `${row.source}:${row.externalOrderId}:${toBusinessDateKey(row.soldAt)}`
        : `row:${row.id}`;
      let order = orders.get(key);
      if (!order) {
        // Negative ids never collide with real order ids in per-order sets.
        order = { id: -(orders.size + 1), totalAmount: 0, fulfilledAt: row.soldAt, createdAt: row.soldAt, items: [] };
        orders.set(key, order);
      }
      order.totalAmount += toNumber(row.totalAmount);
      order.items.push({
        stockItemId: row.stockItemId,
        quantity: row.quantity,
        returnedQuantity: 0,
        subtotal: row.totalAmount,
        refundableAmount: row.totalAmount,
        refundedAmount: 0,
        costPriceSnapshot: row.costPriceSnapshot ?? row.stockItem?.costPrice ?? 0,
        nameSnapshot: row.stockItem?.name ?? row.externalSku,
        skuSnapshot: row.stockItem?.sku ?? row.externalSku,
        stockItem: row.stockItem,
      });
    }
    return Array.from(orders.values());
  }

  /**
   * Sales, refunds and order counts per VN calendar month (YYYY-MM) since `from`, in three grouped
   * queries. Imported history counts one order per invoice code per VN day, like loadHistoricalOrders.
   */
  private async loadMonthlyTotals(storeId: number, from: Date) {
    const totals = new Map<string, { sales: number; refunds: number; orders: number }>();
    if (!prisma.$queryRaw) return totals;
    const [orderRows, historyRows, refundRows] = await Promise.all([
      prisma.$queryRaw<Array<{ ym: string; amount: unknown; cnt: unknown }>>`
        SELECT DATE_FORMAT(DATE_ADD(fulfilledAt, INTERVAL 7 HOUR), '%Y-%m') AS ym,
               SUM(totalAmount) AS amount, COUNT(*) AS cnt
        FROM orders
        WHERE storeId = ${storeId} AND status = 'FULFILLED' AND fulfilledAt >= ${from}
        GROUP BY ym`,
      prisma.$queryRaw<Array<{ ym: string; amount: unknown; cnt: unknown }>>`
        SELECT DATE_FORMAT(DATE_ADD(soldAt, INTERVAL 7 HOUR), '%Y-%m') AS ym,
               SUM(totalAmount) AS amount,
               COUNT(DISTINCT CASE WHEN externalOrderId IS NULL THEN CONCAT('row:', id)
                 ELSE CONCAT(source, ':', externalOrderId, ':', DATE(DATE_ADD(soldAt, INTERVAL 7 HOUR))) END) AS cnt
        FROM historical_sales
        WHERE storeId = ${storeId} AND soldAt >= ${from}
        GROUP BY ym`,
      prisma.$queryRaw<Array<{ ym: string; amount: unknown }>>`
        SELECT DATE_FORMAT(DATE_ADD(createdAt, INTERVAL 7 HOUR), '%Y-%m') AS ym, SUM(totalRefundAmount) AS amount
        FROM return_orders
        WHERE storeId = ${storeId} AND status = 'COMPLETED' AND createdAt >= ${from}
        GROUP BY ym`,
    ]);
    const entry = (ym: string) => {
      const e = totals.get(ym) ?? { sales: 0, refunds: 0, orders: 0 };
      totals.set(ym, e);
      return e;
    };
    for (const r of [...(orderRows ?? []), ...(historyRows ?? [])]) {
      const e = entry(r.ym);
      e.sales += toNumber(r.amount as any);
      e.orders += Number(r.cnt ?? 0);
    }
    for (const r of refundRows ?? []) entry(r.ym).refunds += toNumber(r.amount as any);
    return totals;
  }

  /**
   * POS sales of a period aggregated in MySQL (per stock item, per category, per chart bucket) plus the
   * previous period's totals. Loading every order with its lines, products and categories through Prisma
   * took ~1.6 s for a year of 10,000 orders; these grouped queries return a few hundred rows. Each line uses
   * the same formulas as before: line net = max(0, refundable - refunded), net qty = max(0, qty - returned),
   * line cost = cost snapshot x net qty, line profit = max(0, net - cost).
   */
  private async loadPosAggregates(
    storeId: number,
    startDate: Date,
    endDate: Date,
    prevStartDate: Date,
    prevEndDate: Date,
    bucket: 'hour2' | 'day' | 'month',
    otherCategory: string,
  ) {
    const empty = {
      items: [] as Array<{ stockItemId: number; name: string; sku: string; categoryName: string | null; soldQty: number; returnedQty: number; revenue: number; cost: number; profit: number }>,
      categories: [] as Array<{ name: string; revenue: number; cost: number; profit: number; orderCount: number }>,
      buckets: new Map<string, { revenue: number; cost: number; orderCount: number }>(),
      gross: 0,
      orderCount: 0,
      prevGross: 0,
      prevOrderCount: 0,
      prevCogs: 0,
    };
    if (!prisma.$queryRaw) return empty;

    const inPeriod = Prisma.sql`o.storeId = ${storeId} AND o.status = 'FULFILLED' AND o.fulfilledAt >= ${startDate} AND o.fulfilledAt <= ${endDate}`;
    const inPrev = Prisma.sql`o.storeId = ${storeId} AND o.status = 'FULFILLED' AND o.fulfilledAt >= ${prevStartDate} AND o.fulfilledAt <= ${prevEndDate}`;
    const netQty = Prisma.sql`GREATEST(0, oi.quantity - oi.returnedQuantity)`;
    const lineNet = Prisma.sql`GREATEST(0, oi.refundableAmount - oi.refundedAmount)`;
    const lineCost = Prisma.sql`(oi.costPriceSnapshot * ${netQty})`;
    const lineProfit = Prisma.sql`GREATEST(0, ${lineNet} - ${lineCost})`;
    const catName = Prisma.sql`COALESCE(NULLIF(c.name, ''), ${otherCategory})`;
    const vnTime = Prisma.sql`DATE_ADD(o.fulfilledAt, INTERVAL 7 HOUR)`;
    const bucketKey =
      bucket === 'hour2'
        ? Prisma.sql`CAST(FLOOR(HOUR(${vnTime}) / 2) * 2 AS CHAR)`
        : bucket === 'day'
          ? Prisma.sql`DATE_FORMAT(${vnTime}, '%Y-%m-%d')`
          : Prisma.sql`DATE_FORMAT(${vnTime}, '%Y-%m')`;

    const [itemRows, categoryRows, bucketRows, prevRows] = await Promise.all([
      // Ordered by first sale line, so ties in the top-seller ranking keep the order sales happened in.
      prisma.$queryRaw<any[]>`
        SELECT g.*, f.nameSnapshot AS name, f.skuSnapshot AS sku
        FROM (
          SELECT STRAIGHT_JOIN oi.stockItemId, MIN(oi.id) AS firstLineId, MAX(c.name) AS categoryName,
                 SUM(${netQty}) AS soldQty, SUM(oi.returnedQuantity) AS returnedQty,
                 SUM(${lineNet}) AS revenue, SUM(${lineCost}) AS cost, SUM(${lineProfit}) AS profit
          FROM orders o
          JOIN order_items oi ON oi.orderId = o.id
          LEFT JOIN stock_items si ON si.id = oi.stockItemId
          LEFT JOIN products p ON p.id = si.productId
          LEFT JOIN categories c ON c.id = p.categoryId
          WHERE ${inPeriod}
          GROUP BY oi.stockItemId
        ) g
        JOIN order_items f ON f.id = g.firstLineId
        ORDER BY g.firstLineId`,
      // BINARY grouping keeps names that differ only by case/accent apart, like the Map it replaces.
      // STRAIGHT_JOIN (also above): filter the period's orders first, then reach their lines by orderId;
      // left to itself MySQL scanned every order line of the store and joined orders last.
      prisma.$queryRaw<any[]>`
        SELECT STRAIGHT_JOIN MAX(${catName}) AS name, MIN(oi.id) AS firstLineId,
               SUM(${lineNet}) AS revenue, SUM(${lineCost}) AS cost, SUM(${lineProfit}) AS profit,
               COUNT(DISTINCT o.id) AS orderCount
        FROM orders o
        JOIN order_items oi ON oi.orderId = o.id
        LEFT JOIN stock_items si ON si.id = oi.stockItemId
        LEFT JOIN products p ON p.id = si.productId
        LEFT JOIN categories c ON c.id = p.categoryId
        WHERE ${inPeriod}
        GROUP BY CAST(${catName} AS BINARY)
        ORDER BY firstLineId`,
      // Chart revenue per order = its line net total, or the order total when the lines carry none.
      // Every order of the period lands in one bucket, so the buckets also give the period totals.
      prisma.$queryRaw<any[]>`
        SELECT x.bucket, SUM(CASE WHEN x.net > 0 THEN x.net ELSE x.totalAmount END) AS revenue,
               SUM(x.cost) AS cost, COUNT(*) AS orderCount, SUM(x.totalAmount) AS gross
        FROM (
          SELECT o.id, ${bucketKey} AS bucket, o.totalAmount,
                 COALESCE(SUM(${lineNet}), 0) AS net, COALESCE(SUM(${lineCost}), 0) AS cost
          FROM orders o
          LEFT JOIN order_items oi ON oi.orderId = o.id
          WHERE ${inPeriod}
          GROUP BY o.id
        ) x
        GROUP BY x.bucket`,
      // Previous period: order count, gross and COGS in one pass.
      prisma.$queryRaw<any[]>`
        SELECT COUNT(*) AS prevOrderCount, SUM(x.totalAmount) AS prevGross, SUM(x.cost) AS prevCogs
        FROM (
          SELECT o.id, o.totalAmount, SUM(${lineCost}) AS cost
          FROM orders o
          LEFT JOIN order_items oi ON oi.orderId = o.id
          WHERE ${inPrev}
          GROUP BY o.id
        ) x`,
    ]);

    const prev = prevRows?.[0] ?? {};
    return {
      items: (itemRows ?? []).map((r) => ({
        stockItemId: Number(r.stockItemId),
        name: r.name,
        sku: r.sku,
        categoryName: r.categoryName ?? null,
        soldQty: Number(r.soldQty ?? 0),
        returnedQty: Number(r.returnedQty ?? 0),
        revenue: toNumber(r.revenue),
        cost: toNumber(r.cost),
        profit: toNumber(r.profit),
      })),
      categories: (categoryRows ?? []).map((r) => ({
        name: r.name,
        revenue: toNumber(r.revenue),
        cost: toNumber(r.cost),
        profit: toNumber(r.profit),
        orderCount: Number(r.orderCount ?? 0),
      })),
      buckets: new Map(
        (bucketRows ?? []).map((r) => [
          String(r.bucket),
          { revenue: toNumber(r.revenue), cost: toNumber(r.cost), orderCount: Number(r.orderCount ?? 0) },
        ]),
      ),
      gross: (bucketRows ?? []).reduce((sum, r) => sum + toNumber(r.gross), 0),
      orderCount: (bucketRows ?? []).reduce((sum, r) => sum + Number(r.orderCount ?? 0), 0),
      prevGross: toNumber(prev.prevGross),
      prevOrderCount: Number(prev.prevOrderCount ?? 0),
      prevCogs: toNumber(prev.prevCogs),
    };
  }

  private parseDateRange(query: AnalyticsQueryOptions = {}) {
    const now = new Date();
    const vnNow = new Date(now.getTime() + 7 * 3600000);
    const vnYear = vnNow.getUTCFullYear();
    const vnMonth = vnNow.getUTCMonth();
    const vnDate = vnNow.getUTCDate();

    let startDate: Date;
    let endDate: Date = new Date(Date.UTC(vnYear, vnMonth, vnDate, 16, 59, 59, 999));
    let prevStartDate: Date;
    let prevEndDate: Date;

    const range = query.timeRange || '30d';

    if (query.from && query.to) {
      const parseVnDateInput = (str: string, isEnd = false) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(str.trim())) {
          const [y, m, d] = str.trim().split('-').map(Number);
          return isEnd
            ? new Date(Date.UTC(y, m - 1, d, 16, 59, 59, 999))
            : new Date(Date.UTC(y, m - 1, d, -7, 0, 0, 0));
        }
        return new Date(str);
      };

      startDate = parseVnDateInput(query.from, false);
      endDate = parseVnDateInput(query.to, true);
      const diff = Math.max(86400000, endDate.getTime() - startDate.getTime());
      prevStartDate = new Date(startDate.getTime() - diff);
      prevEndDate = new Date(startDate.getTime());
    } else if (range === 'today') {
      startDate = new Date(Date.UTC(vnYear, vnMonth, vnDate, -7, 0, 0, 0));
      prevStartDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 1, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 1, 16, 59, 59, 999));
    } else if (range === '3d') {
      startDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 2, -7, 0, 0, 0));
      prevStartDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 5, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 3, 16, 59, 59, 999));
    } else if (range === '7d') {
      startDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 6, -7, 0, 0, 0));
      prevStartDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 13, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 7, 16, 59, 59, 999));
    } else if (range === 'month' || range === 'this_month') {
      startDate = new Date(Date.UTC(vnYear, vnMonth, 1, -7, 0, 0, 0));
      endDate = new Date(Date.UTC(vnYear, vnMonth + 1, 0, 16, 59, 59, 999));
      prevStartDate = new Date(Date.UTC(vnYear, vnMonth - 1, 1, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear, vnMonth, 0, 16, 59, 59, 999));
    } else if (range === 'last_month') {
      startDate = new Date(Date.UTC(vnYear, vnMonth - 1, 1, -7, 0, 0, 0));
      endDate = new Date(Date.UTC(vnYear, vnMonth, 0, 16, 59, 59, 999));
      prevStartDate = new Date(Date.UTC(vnYear, vnMonth - 2, 1, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear, vnMonth - 1, 0, 16, 59, 59, 999));
    } else if (range === 'year' || range === 'this_year') {
      startDate = new Date(Date.UTC(vnYear, 0, 1, -7, 0, 0, 0));
      endDate = new Date(Date.UTC(vnYear, 11, 31, 16, 59, 59, 999));
      prevStartDate = new Date(Date.UTC(vnYear - 1, 0, 1, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear - 1, 11, 31, 16, 59, 59, 999));
    } else if (range === 'last_year') {
      startDate = new Date(Date.UTC(vnYear - 1, 0, 1, -7, 0, 0, 0));
      endDate = new Date(Date.UTC(vnYear - 1, 11, 31, 16, 59, 59, 999));
      prevStartDate = new Date(Date.UTC(vnYear - 2, 0, 1, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear - 2, 11, 31, 16, 59, 59, 999));
    } else {
      startDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 29, -7, 0, 0, 0));
      prevStartDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 59, -7, 0, 0, 0));
      prevEndDate = new Date(Date.UTC(vnYear, vnMonth, vnDate - 30, 16, 59, 59, 999));
    }

    return { startDate, endDate, prevStartDate, prevEndDate, range };
  }

  async getDashboardMetrics(storeId: number, options: AnalyticsQueryOptions = {}) {
    const { startDate, endDate, prevStartDate, prevEndDate, range } = this.parseDateRange(options);
    const DAY_SPAN_MS = 24 * 60 * 60 * 1000;
    const chartMode: 'hour2' | 'day' | 'month' =
      range === 'today' ? 'hour2' : Math.round((endDate.getTime() + 1 - startDate.getTime()) / DAY_SPAN_MS) <= 62 ? 'day' : 'month';
    const OTHER_CATEGORY = 'Tiêu dùng khác';

    // 1-3. Current/previous period sales and refunds: independent reads, run together. POS orders are
    // aggregated in MySQL; imported history keeps its per-invoice shape (it has no order rows).
    const [pos, currentHistory, prevHistory, currentReturns, prevReturns] = await Promise.all([
      this.loadPosAggregates(storeId, startDate, endDate, prevStartDate, prevEndDate, chartMode, OTHER_CATEGORY),
      this.loadHistoricalOrders(storeId, startDate, endDate),
      this.loadHistoricalOrders(storeId, prevStartDate, prevEndDate, 'cost'),
      prisma.returnOrder.aggregate({
        where: {
          storeId,
          status: 'COMPLETED',
          createdAt: { gte: startDate, lte: endDate },
        },
        _sum: { totalRefundAmount: true },
        _count: { id: true },
      }),
      prisma.returnOrder.aggregate({
        where: {
          storeId,
          status: 'COMPLETED',
          createdAt: { gte: prevStartDate, lte: prevEndDate },
        },
        _sum: { totalRefundAmount: true },
      }),
    ]);

    // Only imported history is still walked order by order below; POS sales arrive pre-aggregated.
    const currentOrders = currentHistory;
    const prevOrders = prevHistory;

    // Compute financial aggregates for current period
    const grossRevenue = pos.gross + currentOrders.reduce((sum, o) => sum + toNumber(o.totalAmount), 0);
    const refundedAmount = toNumber(currentReturns?._sum?.totalRefundAmount || 0);
    const netRevenue = Math.max(0, grossRevenue - refundedAmount);
    const orderCount = pos.orderCount + currentOrders.length;
    const avgOrderValue = orderCount > 0 ? Math.round(netRevenue / orderCount) : 0;

    let totalCogs = 0;
    let totalUnitsSold = 0;
    let totalUnitsReturned = 0;
    const productSalesMap = new Map<number, {
      id: number;
      name: string;
      sku: string;
      category: string;
      soldQty: number;
      returnedQty: number;
      revenue: number;
      cost: number;
      profit: number;
    }>();

    const categoryMap = new Map<string, {
      name: string;
      revenue: number;
      cost: number;
      profit: number;
      // POS orders arrive counted; imported-history orders (negative ids) are counted here.
      posOrderCount: number;
      orderCount: Set<number>;
    }>();

    // POS lines, already summed per stock item and per category (first sale first).
    for (const it of pos.items) {
      totalCogs += it.cost;
      totalUnitsSold += it.soldQty;
      totalUnitsReturned += it.returnedQty;
      productSalesMap.set(it.stockItemId, {
        id: it.stockItemId,
        name: it.name,
        sku: it.sku,
        category: it.categoryName || 'Khác',
        soldQty: it.soldQty,
        returnedQty: it.returnedQty,
        revenue: it.revenue,
        cost: it.cost,
        profit: it.profit,
      });
    }
    for (const cat of pos.categories) {
      categoryMap.set(cat.name, {
        name: cat.name,
        revenue: cat.revenue,
        cost: cat.cost,
        profit: cat.profit,
        posOrderCount: cat.orderCount,
        orderCount: new Set<number>(),
      });
    }

    for (const order of currentOrders) {
      for (const item of order.items) {
        // Line revenue after the order discount/tax is spread over lines (same basis as the revenue card).
        const itemGross = toNumber(item.refundableAmount ?? item.subtotal);
        const itemRefunded = toNumber(item.refundedAmount || 0);
        const itemNetRevenue = Math.max(0, itemGross - itemRefunded);
        const itemQty = item.quantity || 0;
        const itemReturned = item.returnedQuantity || 0;
        const netQty = Math.max(0, itemQty - itemReturned);
        const itemCost = toNumber(item.costPriceSnapshot) * netQty;
        const itemProfit = Math.max(0, itemNetRevenue - itemCost);
        totalCogs += itemCost;
        totalUnitsSold += netQty;
        totalUnitsReturned += itemReturned;
        // Group by stockItem; imported history for a SKU not in the catalog only counts in totals.
        const sId = item.stockItemId;
        const existing = sId == null ? null : productSalesMap.get(sId) || {
          id: sId,
          name: item.nameSnapshot,
          sku: item.skuSnapshot,
          category: item.stockItem?.product?.category?.name || 'Khác',
          soldQty: 0,
          returnedQty: 0,
          revenue: 0,
          cost: 0,
          profit: 0,
        };
        if (existing && sId != null) {
          existing.soldQty += netQty;
          existing.returnedQty += itemReturned;
          existing.revenue += itemNetRevenue;
          existing.cost += itemCost;
          existing.profit += itemProfit;
          productSalesMap.set(sId, existing);
        }

        // Group by category
        const catName = item.stockItem?.product?.category?.name || OTHER_CATEGORY;
        const catData = categoryMap.get(catName) || {
          name: catName,
          revenue: 0,
          cost: 0,
          profit: 0,
          posOrderCount: 0,
          orderCount: new Set<number>(),
        };
        catData.revenue += itemNetRevenue;
        catData.cost += itemCost;
        catData.profit += itemProfit;
        catData.orderCount.add(order.id);
        categoryMap.set(catName, catData);
      }
    }

    const grossProfit = Math.max(0, netRevenue - totalCogs);
    const profitMargin = netRevenue > 0 ? Number(((grossProfit / netRevenue) * 100).toFixed(1)) : 0;

    // Previous period aggregates
    const safePrevOrders = Array.isArray(prevOrders) ? prevOrders : [];
    const prevGross = pos.prevGross + safePrevOrders.reduce((sum, o) => sum + toNumber(o.totalAmount), 0);
    const prevRefunded = toNumber(prevReturns?._sum?.totalRefundAmount || 0);
    const prevNetRevenue = Math.max(0, prevGross - prevRefunded);
    const prevOrderCount = pos.prevOrderCount + safePrevOrders.length;
    let prevCogs = pos.prevCogs;
    for (const o of safePrevOrders) {
      for (const i of (o.items || [])) {
        const netQty = Math.max(0, (i.quantity || 0) - ((i as any).returnedQuantity || 0));
        prevCogs += toNumber(i.costPriceSnapshot) * netQty;
      }
    }
    const prevProfit = Math.max(0, prevNetRevenue - prevCogs);

    // Calculate Growth percentages
    const calcGrowth = (current: number, prev: number): string => {
      if (prev === 0) return current > 0 ? '+100%' : '0%';
      const pct = Math.round(((current - prev) / prev) * 100);
      return `${pct >= 0 ? '+' : ''}${pct}%`;
    };

    const growth = {
      revenue: calcGrowth(netRevenue, prevNetRevenue),
      profit: calcGrowth(grossProfit, prevProfit),
      orders: calcGrowth(orderCount, prevOrderCount),
    };

    // Inventory Valuation & Balances
    const balances = await prisma.inventoryBalance.findMany({
      where: { storeId },
      include: {
        stockItem: {
          select: {
            id: true,
            sku: true,
            name: true,
            costPrice: true,
            sellingPrice: true,
            minStockLevel: true,
            maxStockLevel: true,
            createdAt: true,
          },
        },
      },
    });

    let totalStockQuantity = 0;
    let inventoryCostValuation = 0;
    let inventoryRetailValuation = 0;

    for (const b of balances) {
      const qty = b.quantity;
      totalStockQuantity += qty;
      inventoryCostValuation += qty * toNumber(b.stockItem.costPrice);
      inventoryRetailValuation += qty * toNumber(b.stockItem.sellingPrice);
    }

    // Top selling products (sorted by sold quantity)
    const productSalesList = Array.from(productSalesMap.values());
    const topSellers = [...productSalesList]
      .sort((a, b) => b.soldQty - a.soldQty)
      .slice(0, 10)
      .map((p, idx) => ({
        id: p.id,
        name: p.name,
        sku: p.sku,
        category: p.category,
        sold: p.soldQty,
        revenue: p.revenue,
        profit: p.profit,
        margin: p.revenue > 0 ? Number(((p.profit / p.revenue) * 100).toFixed(1)) : 0,
        trend: idx === 0 ? 'Bán chạy số 1' : 'Tăng trưởng tốt',
        tag: idx === 0 ? 'Bán chạy nhất' : 'Phát sinh đơn đều',
      }));

    // Slow moving items: in stock but not sold in this period. "Days without sale" counts from the last real
    // sale (fulfilled order or imported sales history); a SKU that never sold counts from when it was created.
    const soldItemIds = new Set(productSalesMap.keys());
    const unsoldBalances = balances.filter((b) => b.quantity > 0 && !soldItemIds.has(b.stockItemId));
    const unsoldIds = unsoldBalances.map((b) => b.stockItemId);
    const [lastOrderSales, lastImportedSales] = unsoldIds.length
      ? await Promise.all([
          prisma.orderItem?.groupBy
            ? prisma.orderItem.groupBy({
                by: ['stockItemId'],
                where: { storeId, stockItemId: { in: unsoldIds }, order: { status: 'FULFILLED' } },
                _max: { createdAt: true },
              })
            : Promise.resolve([]),
          prisma.historicalSale?.groupBy
            ? prisma.historicalSale.groupBy({
                by: ['stockItemId'],
                where: { storeId, stockItemId: { in: unsoldIds } },
                _max: { soldAt: true },
              })
            : Promise.resolve([]),
        ])
      : [[], []];
    const lastSaleAt = new Map<number, number>();
    const noteLastSale = (stockItemId: number | null, at: Date | null | undefined) => {
      if (stockItemId === null || !at) return;
      lastSaleAt.set(stockItemId, Math.max(lastSaleAt.get(stockItemId) ?? 0, at.getTime()));
    };
    ((lastOrderSales ?? []) as Array<{ stockItemId: number; _max: { createdAt: Date | null } }>).forEach((row) =>
      noteLastSale(row.stockItemId, row._max.createdAt)
    );
    ((lastImportedSales ?? []) as Array<{ stockItemId: number | null; _max: { soldAt: Date | null } }>).forEach((row) =>
      noteLastSale(row.stockItemId, row._max.soldAt)
    );

    const DAY_MS = 24 * 60 * 60 * 1000;
    const slowMovers = unsoldBalances
      .map((b) => {
        const costVal = b.quantity * toNumber(b.stockItem?.costPrice || 0);
        const lastSale = lastSaleAt.get(b.stockItemId);
        const createdAtTime = b.stockItem?.createdAt ? new Date(b.stockItem.createdAt).getTime() : Date.now();
        const daysNoSale = Math.max(0, Math.floor((Date.now() - (lastSale ?? createdAtTime)) / DAY_MS));
        return {
          id: b.stockItem.id,
          name: b.stockItem.name,
          sku: b.stockItem.sku,
          stock: b.quantity,
          capital: costVal,
          daysNoSale,
          neverSold: lastSale === undefined,
          lastSoldAt: lastSale !== undefined ? new Date(lastSale).toISOString() : null,
          suggestion: daysNoSale >= 30 ? 'Cân nhắc giảm giá kích cầu' : 'Theo dõi biến động tồn',
        };
      })
      .sort((a, b) => b.daysNoSale - a.daysNoSale || b.capital - a.capital)
      .slice(0, 10);

    // Category Stats: the store's own categories, highest revenue first.
    const categoryStats = [...categoryMap.values()]
      .map((cat) => ({
        name: cat.name,
        revenue: cat.revenue,
        profit: cat.profit,
        margin: cat.revenue > 0 ? Number(((cat.profit / cat.revenue) * 100).toFixed(1)) : 0,
        orderCount: cat.posOrderCount + cat.orderCount.size,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    // Time trend series for chart
    // If range is today or 7d -> generate daily buckets
    // If range is month or 30d -> daily buckets
    // If range is year -> monthly buckets
    const chartSeries: Array<{ label: string; date: string; revenue: number; profit: number; orderCount: number }> = [];

    if (range === 'today') {
      // Whole VN day in 2-hour buckets (sales after midnight count too).
      for (let h = 0; h <= 22; h += 2) {
        const hLabel = `${h}:00`;
        const ordersInHour = currentOrders.filter((o) => {
          const t = o.fulfilledAt ?? o.createdAt;
          const vnHour = new Date(t.getTime() + 7 * 3600000).getUTCHours();
          return vnHour >= h && vnHour < h + 2;
        });
        const rev = ordersInHour.reduce((sum, o) => {
          const itemNet = (o.items || []).reduce((s, it) => s + Math.max(0, toNumber(it.refundableAmount ?? it.subtotal) - toNumber(it.refundedAmount || 0)), 0);
          return sum + (itemNet > 0 ? itemNet : toNumber(o.totalAmount));
        }, 0);
        let cost = 0;
        ordersInHour.forEach((o) => o.items.forEach((i) => {
          const netQty = Math.max(0, (i.quantity || 0) - (i.returnedQuantity || 0));
          cost += toNumber(i.costPriceSnapshot) * netQty;
        }));
        const p = pos.buckets.get(String(h));
        chartSeries.push({
          label: hLabel,
          date: hLabel,
          revenue: rev + (p?.revenue ?? 0),
          profit: Math.max(0, rev + (p?.revenue ?? 0) - cost - (p?.cost ?? 0)),
          orderCount: ordersInHour.length + (p?.orderCount ?? 0),
        });
      }
    } else if (Math.round((endDate.getTime() + 1 - startDate.getTime()) / (24 * 60 * 60 * 1000)) <= 62) {
      // One bucket per VN day from the first day of the period to its last (a full calendar month
      // for month ranges, so the 1st of a 31-day month is not dropped).
      const daysCount = Math.max(1, Math.round((endDate.getTime() + 1 - startDate.getTime()) / (24 * 60 * 60 * 1000)));
      for (let i = daysCount - 1; i >= 0; i--) {
        const dayVn = new Date(endDate.getTime() - i * 24 * 60 * 60 * 1000 + 7 * 3600000);
        const vy = dayVn.getUTCFullYear();
        const vm = dayVn.getUTCMonth();
        const vd = dayVn.getUTCDate();
        const dateStr = `${vd}/${vm + 1}`;
        const dayStart = new Date(Date.UTC(vy, vm, vd, -7, 0, 0, 0));
        const dayEnd = new Date(Date.UTC(vy, vm, vd, 16, 59, 59, 999));

        const ordersInDay = currentOrders.filter((o) => {
          const t = o.fulfilledAt ?? o.createdAt;
          return t >= dayStart && t <= dayEnd;
        });
        const rev = ordersInDay.reduce((sum, o) => {
          const itemNet = (o.items || []).reduce((s, it) => s + Math.max(0, toNumber(it.refundableAmount ?? it.subtotal) - toNumber(it.refundedAmount || 0)), 0);
          return sum + (itemNet > 0 ? itemNet : toNumber(o.totalAmount));
        }, 0);
        let cost = 0;
        ordersInDay.forEach((o) => o.items.forEach((i) => {
          const netQty = Math.max(0, (i.quantity || 0) - (i.returnedQuantity || 0));
          cost += toNumber(i.costPriceSnapshot) * netQty;
        }));

        const dayKey = `${vy}-${String(vm + 1).padStart(2, '0')}-${String(vd).padStart(2, '0')}`;
        const p = pos.buckets.get(dayKey);
        chartSeries.push({
          label: dateStr,
          date: dayKey,
          revenue: rev + (p?.revenue ?? 0),
          profit: Math.max(0, rev + (p?.revenue ?? 0) - cost - (p?.cost ?? 0)),
          orderCount: ordersInDay.length + (p?.orderCount ?? 0),
        });
      }
    } else {
      // One bucket per VN calendar month of the period (a year, last year, or a custom multi-month span).
      const startVn = new Date(startDate.getTime() + 7 * 3600000);
      const endVn = new Date(endDate.getTime() + 7 * 3600000);
      const spansYears = startVn.getUTCFullYear() !== endVn.getUTCFullYear();
      for (
        let y = startVn.getUTCFullYear(), m = startVn.getUTCMonth();
        y < endVn.getUTCFullYear() || (y === endVn.getUTCFullYear() && m <= endVn.getUTCMonth());
        m === 11 ? (y++, (m = 0)) : m++
      ) {
        const mLabel = spansYears ? `T${m + 1}/${y}` : `Tháng ${m + 1}`;
        const ordersInMonth = currentOrders.filter((o) => {
          const t = new Date((o.fulfilledAt ?? o.createdAt).getTime() + 7 * 3600000);
          return t.getUTCFullYear() === y && t.getUTCMonth() === m;
        });
        const rev = ordersInMonth.reduce((sum, o) => {
          const itemNet = (o.items || []).reduce((s, it) => s + Math.max(0, toNumber(it.refundableAmount ?? it.subtotal) - toNumber(it.refundedAmount || 0)), 0);
          return sum + (itemNet > 0 ? itemNet : toNumber(o.totalAmount));
        }, 0);
        let cost = 0;
        ordersInMonth.forEach((o) => o.items.forEach((i) => {
          const netQty = Math.max(0, (i.quantity || 0) - (i.returnedQuantity || 0));
          cost += toNumber(i.costPriceSnapshot) * netQty;
        }));
        const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
        const p = pos.buckets.get(monthKey);
        chartSeries.push({
          label: mLabel,
          date: monthKey,
          revenue: rev + (p?.revenue ?? 0),
          profit: Math.max(0, rev + (p?.revenue ?? 0) - cost - (p?.cost ?? 0)),
          orderCount: ordersInMonth.length + (p?.orderCount ?? 0),
        });
      }
    }

    // Monthly sales per VN calendar month (POS + imported history - refunds), aggregated in SQL: three
    // grouped queries feed both the 6-month trend and the per-year table (up to 10 years).
    const nowVn = new Date(Date.now() + 7 * 3600000);
    const currYear = nowVn.getUTCFullYear();
    const currMonth = nowVn.getUTCMonth();
    const monthly = await this.loadMonthlyTotals(storeId, new Date(Date.UTC(currYear - 9, 0, 1, -7, 0, 0, 0)));

    const monthlyRevenue: Array<{ month: string; ym: string; label: string; revenue: number; orderCount: number }> = [];
    for (let i = 5; i >= 0; i--) {
      const target = new Date(Date.UTC(currYear, currMonth - i, 1));
      const mYear = target.getUTCFullYear();
      const mNum = target.getUTCMonth() + 1;
      const ym = `${mYear}-${String(mNum).padStart(2, '0')}`;
      const m = monthly.get(ym);
      monthlyRevenue.push({
        month: `T${mNum}`,
        ym,
        label: `Tháng ${mNum}/${mYear}`,
        // Net revenue, same definition as the Revenue card: sales minus refunds of the month.
        revenue: m ? Math.max(0, m.sales - m.refunds) : 0,
        orderCount: m?.orders ?? 0,
      });
    }

    // Net revenue per VN calendar year since the first year with sales, so owners can compare years.
    const yearTotals = new Map<number, { sales: number; refunds: number; orders: number }>();
    monthly.forEach((m, ym) => {
      const y = Number(ym.slice(0, 4));
      const t = yearTotals.get(y) ?? { sales: 0, refunds: 0, orders: 0 };
      t.sales += m.sales;
      t.refunds += m.refunds;
      t.orders += m.orders;
      yearTotals.set(y, t);
    });
    const yearsWithSales = [...yearTotals.entries()].filter(([, t]) => t.sales > 0 || t.orders > 0).map(([y]) => y);
    const yearlyRevenue: Array<{ year: number; revenue: number; orderCount: number }> = [];
    if (yearsWithSales.length > 0) {
      for (let y = Math.min(...yearsWithSales); y <= currYear; y++) {
        const t = yearTotals.get(y) ?? { sales: 0, refunds: 0, orders: 0 };
        yearlyRevenue.push({ year: y, revenue: Math.max(0, t.sales - t.refunds), orderCount: t.orders });
      }
    }

    // Active alerts count
    const [openAlertsCount, pendingRecsCount] = await Promise.all([
      prisma.alert?.count ? prisma.alert.count({ where: { storeId, status: { in: ['OPEN', 'ACKNOWLEDGED'] } } }) : Promise.resolve(0),
      prisma.pricingRecommendation?.count
        ? prisma.pricingRecommendation.count({ where: validPendingRecommendationWhere(storeId) })
        : Promise.resolve(0),
    ]);

    return {
      timeRange: range,
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString(),
      },
      // Core financial KPIs
      grossRevenue,
      refundedAmount,
      netRevenue,
      cogs: totalCogs,
      grossProfit,
      profitMargin,
      marginPct: profitMargin,
      orderCount,
      completedOrdersCount: orderCount,
      avgOrderValue,
      totalUnitsSold,
      grossUnitsSold: totalUnitsSold + totalUnitsReturned,
      returnedUnits: totalUnitsReturned,
      // Growth vs previous period
      growth,

      // Inventory Valuation
      totalStockQuantity,
      inventoryValuation: inventoryCostValuation,
      inventoryCostValuation,
      inventoryRetailValuation,

      // Breakdowns & Lists
      topSellers,
      slowMovers,
      // Total SKUs in stock with no sale in the period (slowMovers lists only the top 10).
      slowMoverCount: unsoldBalances.length,
      categoryStats,
      chartSeries,
      monthlyRevenue,
      yearlyRevenue,

      // System risk status
      openAlertsCount,
      pendingRecsCount,
    };
  }
}
