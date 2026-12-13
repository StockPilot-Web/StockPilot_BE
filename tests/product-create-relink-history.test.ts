import { describe, it, expect, jest } from '@jest/globals';

const relink = jest.fn(async (..._args: unknown[]) => ({
  relinkedCount: 3,
  stockItemIds: [77],
  from: new Date('2026-11-01T00:00:00Z'),
  to: new Date('2026-11-30T00:00:00Z'),
}));
const syncAfterHistoricalImport = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('../src/modules/historical-sales/historical-sales.service', () => ({
  HistoricalSalesService: jest.fn().mockImplementation(() => ({ relinkUnmatchedHistoricalSales: relink })),
}));
jest.mock('../src/common/services/business-sync.service', () => ({
  BusinessSyncService: {
    fireAndForget: (_prisma: unknown, trigger: (sync: unknown) => Promise<unknown>) => trigger({ syncAfterHistoricalImport }),
  },
}));
jest.mock('../src/config/db', () => {
  const tx = {
    product: { create: jest.fn(async () => ({ id: 5, code: 'SP1', isActive: true })), findUnique: jest.fn(async () => ({ id: 5, stockItems: [{ id: 77 }] })) },
    stockItem: { create: jest.fn(async () => ({ id: 77 })) },
    inventoryBalance: { create: jest.fn(async () => ({})) },
    auditLog: { create: jest.fn(async () => ({})) },
  };
  return {
    prisma: {
      product: { findUnique: jest.fn(async () => null) },
      stockItem: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
      warehouse: { findFirst: jest.fn(async () => ({ id: 1 })) },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});

import { ProductService } from '../src/modules/products/product.service';

describe('createProduct links sales history imported before the product', () => {
  it('relinks the new SKU and rebuilds the relinked date range for the same store', async () => {
    await new ProductService().createProduct(9, {
      name: 'Sữa',
      code: 'SP1',
      items: [{ sku: 'sp1', name: 'Sữa', costPrice: 1, sellingPrice: 2, minStockLevel: 0, maxStockLevel: 10 }],
    } as any);
    await new Promise((resolve) => setImmediate(resolve));

    expect(relink).toHaveBeenCalledWith(9, [77]);
    expect(syncAfterHistoricalImport).toHaveBeenCalledWith(9, [77], {
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-11-30T00:00:00Z'),
    });
  });
});
