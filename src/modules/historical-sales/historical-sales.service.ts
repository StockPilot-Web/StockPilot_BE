import crypto from 'crypto';
import { PrismaClient, Prisma } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { NotFoundError, ValidationError } from '../../common/errors/app-error';
import { HistoricalSaleRowInput } from './historical-sales.schema';
import { AuditLogService } from '../../common/services/audit-log.service';
import { BusinessSyncService } from '../../common/services/business-sync.service';
import { logger } from '../../common/logger';
import { loadImportSkuAliases } from '../import-export/sku-alias';

export class HistoricalSalesService {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  public static computeRowHash(
    storeId: number,
    source: string,
    externalOrderId: string | null | undefined,
    sku: string,
    soldAt: Date,
    quantity: number,
    unitPrice: number
  ): string {
    const raw = `${storeId}|${source.trim()}|${(externalOrderId || '').trim()}|${sku.trim()}|${soldAt.toISOString()}|${quantity}|${Number(unitPrice).toFixed(2)}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  public static computePayloadHash(payload: unknown): string {
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  async previewHistoricalSales(storeId: number, userId: number, rows: HistoricalSaleRowInput[]) {
    // 1. Fetch existing StockItems for this store to map SKU -> stockItemId (including external-SKU -> SP<n> aliases)
    const rawSkus = Array.from(new Set(rows.map((r) => r.sku.trim())));
    const skuAliases = await loadImportSkuAliases(this.prisma, storeId);
    const aliasedSkus = rawSkus
      .map((s) => skuAliases[s.toUpperCase()])
      .filter((s): s is string => Boolean(s));
    const skus = Array.from(new Set([...rawSkus, ...aliasedSkus]));
    const [existingStockItems, firstNativeFulfilledSale] = await Promise.all([
      this.prisma.stockItem.findMany({
        where: {
          storeId,
          sku: { in: skus },
        },
        select: {
          id: true,
          sku: true,
          name: true,
        },
      }),
      this.prisma.order.findFirst({
        where: {
          storeId,
          status: 'FULFILLED',
          fulfilledAt: { not: null },
        },
        orderBy: { fulfilledAt: 'asc' },
        select: { fulfilledAt: true },
      }),
    ]);

    const skuMap = new Map<string, { id: number; name: string }>();
    for (const item of existingStockItems) {
      skuMap.set(item.sku.toLowerCase(), { id: item.id, name: item.name });
    }
    for (const [extUpper, canonicalUpper] of Object.entries(skuAliases)) {
      const target = skuMap.get(canonicalUpper.toLowerCase());
      if (target && !skuMap.has(extUpper.toLowerCase())) {
        skuMap.set(extUpper.toLowerCase(), target);
      }
    }

    // 2. Compute hashes and check existing records in database to detect duplicates
    const previewItems: Array<{
      rowNumber: number;
      sku: string;
      stockItemId: number | null;
      externalOrderId?: string | null;
      quantity: number;
      unitPrice: number;
      totalAmount: number;
      costPriceSnapshot: number | null;
      soldAt: Date;
      source: string;
      sourceRowHash: string;
      status: 'VALID' | 'WARNING' | 'DUPLICATE' | 'INVALID';
      message?: string;
    }> = [];

    const rowHashes: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const hash = HistoricalSalesService.computeRowHash(
        storeId,
        row.source || 'CSV',
        row.externalOrderId,
        row.sku,
        new Date(row.soldAt),
        row.quantity,
        row.unitPrice
      );
      rowHashes.push(hash);
    }

    const existingSales = await this.prisma.historicalSale.findMany({
      where: {
        storeId,
        sourceRowHash: { in: rowHashes },
      },
      select: { sourceRowHash: true },
    });
    const existingHashSet = new Set(existingSales.map((s) => s.sourceRowHash));
    const seenHashesInFile = new Set<string>();

    let validCount = 0;
    let warningCount = 0;
    let duplicateCount = 0;
    let invalidCount = 0;
    const nativeCutoff = firstNativeFulfilledSale?.fulfilledAt ?? null;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const hash = rowHashes[i];
      const rowNumber = i + 1;
      const matched = skuMap.get(row.sku.trim().toLowerCase());
      const totalAmount = new Prisma.Decimal(row.unitPrice).mul(row.quantity).toNumber();

      let status: 'VALID' | 'WARNING' | 'DUPLICATE' | 'INVALID' = 'VALID';
      let message: string | undefined;

      if (nativeCutoff && new Date(row.soldAt) >= nativeCutoff) {
        status = 'INVALID';
        message = `HISTORICAL_SALE_OVERLAPS_NATIVE_PERIOD: Historical sales must be before first native fulfilled sale (${nativeCutoff.toISOString()})`;
        invalidCount++;
      } else if (existingHashSet.has(hash) || seenHashesInFile.has(hash)) {
        status = 'DUPLICATE';
        message = 'Dòng này đã tồn tại trong lịch sử bán hàng hoặc bị trùng lặp trong file';
        duplicateCount++;
      } else if (!matched) {
        status = 'WARNING';
        message = 'SKU chưa có trong danh mục sản phẩm (sẽ được ghi nhận tạm thời và tự động ghép lại khi mã hàng được nhập sau)';
        warningCount++;
      } else {
        validCount++;
      }

      seenHashesInFile.add(hash);

      previewItems.push({
        rowNumber,
        sku: row.sku.trim(),
        stockItemId: matched ? matched.id : null,
        externalOrderId: row.externalOrderId || null,
        quantity: row.quantity,
        unitPrice: row.unitPrice,
        totalAmount,
        costPriceSnapshot: row.costPriceSnapshot,
        soldAt: new Date(row.soldAt),
        source: row.source || 'CSV',
        sourceRowHash: hash,
        status,
        message,
      });
    }

    // 3. Create ImportJob with expiration (1 hour)
    const payloadHash = HistoricalSalesService.computePayloadHash(rows);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    const job = await this.prisma.importJob.create({
      data: {
        storeId,
        createdById: userId,
        type: 'HISTORICAL_SALES',
        payloadHash,
        payloadJson: rows as unknown as Prisma.InputJsonValue,
        status: 'PREVIEWED',
        totalRows: rows.length,
        validRows: validCount,
        warningRows: warningCount,
        invalidRows: duplicateCount + invalidCount,
        expiresAt,
        items: {
          create: previewItems.map((item) => ({
            rowNumber: item.rowNumber,
            stockItemId: item.stockItemId,
            sku: item.sku,
            status: item.status === 'DUPLICATE' || item.status === 'INVALID' ? 'SKIPPED' : 'PENDING',
            resultJson: {
              sourceRowHash: item.sourceRowHash,
              externalOrderId: item.externalOrderId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalAmount: item.totalAmount,
              costPriceSnapshot: item.costPriceSnapshot,
              soldAt: item.soldAt.toISOString(),
              source: item.source,
            },
            errorJson: item.message ? { message: item.message, status: item.status } : undefined,
          })),
        },
      },
    });

    return {
      jobId: job.id,
      totalRows: rows.length,
      validRows: validCount,
      warningRows: warningCount,
      duplicateRows: duplicateCount,
      invalidRows: invalidCount,
      expiresAt,
      previewSample: previewItems.slice(0, 50),
    };
  }

  async commitHistoricalSales(storeId: number, userId: number, jobId: string) {
    const job = await this.prisma.importJob.findUnique({
      where: { id: jobId },
      include: { items: true },
    });

    if (!job || job.storeId !== storeId) {
      throw new NotFoundError('Không tìm thấy phiên import lịch sử bán hàng');
    }

    if (job.status === 'COMPLETED') {
      return {
        jobId: job.id,
        status: 'COMPLETED',
        message: 'Job import lịch sử bán hàng đã hoàn tất trước đó',
        result: job.resultJson,
      };
    }

    if (job.status !== 'PREVIEWED') {
      throw new ValidationError(`Không thể commit job ở trạng thái ${job.status}`);
    }

    if (new Date() > job.expiresAt) {
      await this.prisma.importJob.update({
        where: { id: jobId },
        data: { status: 'EXPIRED' },
      });
      throw new ValidationError('Phiên preview import đã hết hạn (quá 60 phút). Vui lòng preview lại');
    }

    // Filter items to import: PENDING items (skipping DUPLICATE / INVALID)
    const itemsToInsert = job.items.filter((item) => item.status === 'PENDING' && item.resultJson);

    if (itemsToInsert.length === 0) {
      throw new ValidationError('Không có dòng hợp lệ nào để import');
    }

    const committedStockItemIds = new Set<number>();

    // Execute in transaction
    const result = await this.prisma.$transaction(async (tx) => {
      // Mark job COMMITTING
      await tx.importJob.update({
        where: { id: jobId },
        data: { status: 'COMMITTING' },
      });

      // Re-check the POS cutoff: a first POS sale may have happened after the preview, and history
      // overlapping it would be counted twice in reports.
      const firstNativeSale = await tx.order.findFirst({
        where: { storeId, status: 'FULFILLED', fulfilledAt: { not: null } },
        orderBy: { fulfilledAt: 'asc' },
        select: { fulfilledAt: true },
      });
      const cutoff = firstNativeSale?.fulfilledAt;
      if (cutoff && itemsToInsert.some((item) => new Date((item.resultJson as { soldAt: string }).soldAt) >= cutoff)) {
        throw new ValidationError(
          `HISTORICAL_SALE_OVERLAPS_NATIVE_PERIOD: Cửa hàng đã có đơn bán trên StockPilot từ ${cutoff.toISOString()}. Vui lòng kiểm tra lại file`
        );
      }

      const rawCurrentSkus = Array.from(new Set(itemsToInsert.map((item) => item.sku.trim())));
      const skuAliases = await loadImportSkuAliases(this.prisma, storeId);
      const aliasedCurrentSkus = rawCurrentSkus
        .map((s) => skuAliases[s.toUpperCase()])
        .filter((s): s is string => Boolean(s));
      const currentSkus = Array.from(new Set([...rawCurrentSkus, ...aliasedCurrentSkus]));
      const currentStockItems = (await tx.stockItem.findMany({
        where: { storeId, sku: { in: currentSkus } },
        select: { id: true, sku: true },
      })) ?? [];
      const currentSkuMap = new Map(currentStockItems.map((item) => [item.sku.trim().toLowerCase(), item.id]));
      for (const [extUpper, canonicalUpper] of Object.entries(skuAliases)) {
        const id = currentSkuMap.get(canonicalUpper.toLowerCase());
        if (id !== undefined && !currentSkuMap.has(extUpper.toLowerCase())) {
          currentSkuMap.set(extUpper.toLowerCase(), id);
        }
      }

      const recordsData = itemsToInsert.map((item) => {
        const data = item.resultJson as {
          sourceRowHash: string;
          externalOrderId?: string | null;
          quantity: number;
          unitPrice: number;
          totalAmount: number;
          costPriceSnapshot?: number | null;
          soldAt: string;
          source: string;
        };

        // Current catalog only: a SKU deleted since the preview becomes an unmatched row (relinked later).
        const resolvedStockItemId = currentSkuMap.get(item.sku.trim().toLowerCase()) ?? null;
        if (typeof resolvedStockItemId === 'number') {
          committedStockItemIds.add(resolvedStockItemId);
        }

        return {
          storeId,
          stockItemId: resolvedStockItemId,
          externalSku: item.sku,
          quantity: data.quantity,
          unitPrice: new Prisma.Decimal(data.unitPrice),
          totalAmount: new Prisma.Decimal(data.totalAmount),
          costPriceSnapshot:
            data.costPriceSnapshot === null || data.costPriceSnapshot === undefined
              ? null
              : new Prisma.Decimal(data.costPriceSnapshot),
          soldAt: new Date(data.soldAt),
          source: data.source,
          externalOrderId: data.externalOrderId || null,
          sourceRowHash: data.sourceRowHash,
        };
      });

      // Insert HistoricalSales using createMany with skipDuplicates
      const insertResult = await tx.historicalSale.createMany({
        data: recordsData,
        skipDuplicates: true,
      });

      // Update ImportJobItems to COMPLETED
      await tx.importJobItem.updateMany({
        where: {
          importJobId: jobId,
          status: 'PENDING',
        },
        data: { status: 'COMPLETED' },
      });

      const summaryResult = {
        insertedCount: insertResult.count,
        totalItemsProcessed: itemsToInsert.length,
        committedAt: new Date().toISOString(),
      };

      await tx.importJob.update({
        where: { id: jobId },
        data: {
          status: 'COMPLETED',
          resultJson: summaryResult,
        },
      });

      await AuditLogService.create(tx, {
        storeId,
        userId,
        action: 'HISTORICAL_SALES_IMPORT_COMMITTED',
        entityType: 'IMPORT_JOB',
        entityId: jobId,
        afterJson: {
          jobId,
          summary: summaryResult,
        },
      });

      return summaryResult;
    });

    // Post-commit: imported history changes demand metrics; rebuild the imported summary range first.
    const importedSoldAt = itemsToInsert.map((item) => new Date((item.resultJson as { soldAt: string }).soldAt).getTime());
    // A product may have been imported after the sales preview was created. Relink any
    // previously unmatched historical rows before rebuilding summaries and demand metrics.
    // The import has committed: a relink failure must not fail it (the nightly job retries).
    try {
      const relinked = await this.relinkUnmatchedHistoricalSales(storeId, Array.from(committedStockItemIds));
      relinked.stockItemIds.forEach((id) => committedStockItemIds.add(id));
      // Rows from earlier files may sit outside this file's dates: rebuild their days too.
      if (relinked.from && relinked.to) importedSoldAt.push(relinked.from.getTime(), relinked.to.getTime());
    } catch (error) {
      logger.warn('historical_sales_relink_failed', { storeId, jobId, error });
    }
    BusinessSyncService.fireAndForget(this.prisma, (sync) =>
      sync.syncAfterHistoricalImport(storeId, Array.from(committedStockItemIds), {
        from: new Date(Math.min(...importedSoldAt)),
        to: new Date(Math.max(...importedSoldAt)),
      })
    );

    return {
      jobId,
      status: 'COMPLETED',
      message: `Import thành công ${result.insertedCount} bản ghi lịch sử bán hàng`,
      result,
    };
  }

  /**
   * Links historical rows that were imported before their SKU existed in StockPilot.
   * Matching is store-scoped and case-insensitive, and only NULL stockItemId rows can change.
   */
  async relinkUnmatchedHistoricalSales(storeId: number, stockItemIds: number[] = []) {
    const none = { relinkedCount: 0, stockItemIds: [] as number[], from: null as Date | null, to: null as Date | null };
    // Unmatched rows first: usually none, so the nightly sweep over every store stays one indexed query.
    const unmatched = await this.prisma.historicalSale.findMany({
      where: { storeId, stockItemId: null },
      select: { id: true, externalSku: true, soldAt: true },
    });
    if (unmatched.length === 0) {
      return none;
    }

    // MySQL collation (utf8mb4_unicode_ci) matches case-insensitively; the JS map below re-checks.
    const skuAliases = await loadImportSkuAliases(this.prisma, storeId);
    const unmatchedRawSkus = Array.from(new Set(unmatched.map((row) => row.externalSku.trim())));
    const unmatchedAliasedSkus = unmatchedRawSkus
      .map((s) => skuAliases[s.toUpperCase()])
      .filter((s): s is string => Boolean(s));
    const stockItems = await this.prisma.stockItem.findMany({
      where: {
        storeId,
        ...(stockItemIds.length > 0
          ? { id: { in: Array.from(new Set(stockItemIds)) } }
          : { sku: { in: Array.from(new Set([...unmatchedRawSkus, ...unmatchedAliasedSkus])) } }),
      },
      select: { id: true, sku: true },
    });

    if (stockItems.length === 0) {
      return none;
    }

    const stockItemBySku = new Map(stockItems.map((item) => [item.sku.trim().toLowerCase(), item.id]));
    for (const [extUpper, canonicalUpper] of Object.entries(skuAliases)) {
      const id = stockItemBySku.get(canonicalUpper.toLowerCase());
      if (id !== undefined && !stockItemBySku.has(extUpper.toLowerCase())) {
        stockItemBySku.set(extUpper.toLowerCase(), id);
      }
    }
    const rowsByStockItem = new Map<number, Array<{ id: number; soldAt: Date }>>();

    for (const row of unmatched) {
      const stockItemId = stockItemBySku.get(row.externalSku.trim().toLowerCase());
      if (stockItemId === undefined) continue;
      const rows = rowsByStockItem.get(stockItemId) ?? [];
      rows.push(row);
      rowsByStockItem.set(stockItemId, rows);
    }

    if (rowsByStockItem.size === 0) {
      return none;
    }

    await this.prisma.$transaction(async (tx) => {
      for (const [stockItemId, rows] of rowsByStockItem) {
        await tx.historicalSale.updateMany({
          where: {
            storeId,
            stockItemId: null,
            id: { in: rows.map((row) => row.id) },
          },
          data: { stockItemId },
        });
      }
    }, { timeout: 30_000 });

    // reduce, not Math.min(...rows): a large backlog would overflow the argument limit.
    const times = Array.from(rowsByStockItem.values()).flat().map((row) => row.soldAt.getTime());
    return {
      relinkedCount: times.length,
      stockItemIds: Array.from(rowsByStockItem.keys()),
      from: new Date(times.reduce((a, b) => Math.min(a, b))),
      to: new Date(times.reduce((a, b) => Math.max(a, b))),
    };
  }

  async listHistoricalSales(
    storeId: number,
    query: {
      sku?: string;
      stockItemId?: number;
      source?: string;
      from?: Date;
      to?: Date;
      page: number;
      limit: number;
    }
  ) {
    const where: Prisma.HistoricalSaleWhereInput = {
      storeId,
      ...(query.stockItemId ? { stockItemId: query.stockItemId } : {}),
      ...(query.sku ? { externalSku: { contains: query.sku } } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...(query.from || query.to
        ? {
            soldAt: {
              ...(query.from ? { gte: query.from } : {}),
              ...(query.to ? { lte: query.to } : {}),
            },
          }
        : {}),
    };

    const [total, items] = await Promise.all([
      this.prisma.historicalSale.count({ where }),
      this.prisma.historicalSale.findMany({
        where,
        orderBy: { soldAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          stockItem: {
            select: {
              id: true,
              sku: true,
              name: true,
            },
          },
        },
      }),
    ]);

    return {
      items,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }
}
