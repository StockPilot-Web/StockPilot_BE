import crypto from 'crypto';
import { ImportExportService, sanitizeCsvCell, canonicalJsonStringify } from '../src/modules/import-export/import-export.service';
import { prisma } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  prisma: {
    warehouse: { findFirst: jest.fn() },
    category: { upsert: jest.fn() },
    product: { upsert: jest.fn(), findMany: jest.fn() },
    stockItem: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), findFirst: jest.fn() },
    importJob: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
    importJobItem: { createMany: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    inventoryBalance: { upsert: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    stockMovement: { create: jest.fn() },
    auditLog: { create: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn((callback) => callback(prisma)),
  },
}));

describe('ImportExportService - Production-Grade Bulk Data Processing', () => {
  let service: ImportExportService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ImportExportService();
  });

  describe('Formula Injection Prevention (CWE-1236)', () => {
    it('Prefixes dangerous formula triggers (=, +, -, @) with a single quote', () => {
      expect(sanitizeCsvCell('=SUM(A1:A10)')).toBe("'=SUM(A1:A10)");
      expect(sanitizeCsvCell('+123456')).toBe("'+123456");
      expect(sanitizeCsvCell('-5000')).toBe("'-5000");
      expect(sanitizeCsvCell('@cmd')).toBe("'@cmd");
      expect(sanitizeCsvCell('Safe Text')).toBe('Safe Text');
    });

    it('Correctly escapes strings containing commas and quotes', () => {
      expect(sanitizeCsvCell('Product, with comma')).toBe('"Product, with comma"');
      expect(sanitizeCsvCell('Product "quoted"')).toBe('"Product ""quoted"""');
    });
  });

  describe('Step 1: Dry-Run Import Preview with ImportJob', () => {
    it('Detects duplicate SKUs within the upload batch and creates PREVIEWED ImportJob', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([{ sku: 'SKU-EXISTING' }]);
      (prisma as any).importJob.create.mockResolvedValue({ id: 'job_test_123', status: 'PREVIEWED' });
      (prisma as any).importJobItem.createMany.mockResolvedValue({ count: 3 });

      const result = await service.previewImport(1, 100, {
        items: [
          {
            categoryName: 'Thời trang',
            categoryCode: 'TT',
            productName: 'Áo thun 1',
            productCode: 'AT1',
            sku: 'SKU-01',
            costPrice: 50000,
            sellingPrice: 100000,
            initialQuantity: 10,
            minStockLevel: 5,
            maxStockLevel: 500,
          },
          {
            categoryName: 'Thời trang',
            categoryCode: 'TT',
            productName: 'Áo thun 2',
            productCode: 'AT2',
            sku: 'SKU-01', // Trùng SKU với dòng 1
            costPrice: 50000,
            sellingPrice: 100000,
            initialQuantity: 10,
            minStockLevel: 5,
            maxStockLevel: 500,
          },
          {
            categoryName: 'Thời trang',
            categoryCode: 'TT',
            productName: 'Áo thun 3',
            productCode: 'AT3',
            sku: 'SKU-EXISTING',
            costPrice: 50000,
            sellingPrice: 100000,
            initialQuantity: 10,
            minStockLevel: 5,
            maxStockLevel: 500,
          },
        ],
      });

      expect(result.jobId).toBe('job_test_123');
      expect(result.totalRows).toBe(3);
      expect(result.invalidRows).toBe(1);
      expect(result.validRows).toBe(2);
      expect(result.issues[0].message).toContain('bị trùng lặp');
      expect(result.previewItems[2].isExistingInDb).toBe(true);
      expect((prisma as any).importJob.create).toHaveBeenCalled();
    });

    it('Rejects ADJUST_STOCK without stockAdjustment and REPLACE_STOCK without countedQuantity', async () => {
      const baseItem = {
        categoryName: 'Category',
        categoryCode: 'CAT',
        productName: 'Product',
        productCode: 'PRD',
        sku: 'SKU-STRICT',
        costPrice: 50000,
        sellingPrice: 100000,
        minStockLevel: 5,
        maxStockLevel: 500,
      };

      await expect(
        service.previewImport(1, 100, {
          mode: 'ADJUST_STOCK',
          items: [{ ...baseItem }],
        })
      ).rejects.toThrow('ADJUST_STOCK requires stockAdjustment');

      await expect(
        service.previewImport(1, 100, {
          mode: 'REPLACE_STOCK',
          items: [{ ...baseItem }],
        })
      ).rejects.toThrow('REPLACE_STOCK requires countedQuantity');
    });

    it('Rejects stock mutation modes for new SKUs during preview', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma as any).importJob.create.mockResolvedValue({ id: 'job_adjust_new_sku', status: 'PREVIEWED' });
      (prisma as any).importJobItem.createMany.mockResolvedValue({ count: 1 });

      const result = await service.previewImport(1, 100, {
        mode: 'ADJUST_STOCK',
        items: [
          {
            categoryName: 'Category',
            categoryCode: 'CAT',
            productName: 'Product',
            productCode: 'PRD',
            sku: 'SKU-NEW',
            costPrice: 50000,
            sellingPrice: 100000,
            stockAdjustment: 5,
            minStockLevel: 5,
            maxStockLevel: 500,
          },
        ],
      });

      expect(result.invalidRows).toBe(1);
      expect(result.issues[0].message).toContain('requires an existing SKU');
    });

    it('Assigns sequential SP1, SP2... on empty store, fills missing gaps (SP4, SP5), and continues at SP11 after SP10', async () => {
      (prisma as any).importJob.create.mockResolvedValue({ id: 'job_sp_seq', status: 'PREVIEWED' });
      (prisma as any).importJobItem.createMany.mockResolvedValue({ count: 4 });

      // Case 1: Web UI upload with autoAssignSpCodes -> empty store gets SP1, SP2, SP3 even for KiotViet / blank codes
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValueOnce([]);
      (prisma.product.findMany as jest.Mock).mockResolvedValueOnce([]);
      const emptyRes = await service.previewImport(1, 100, {
        mode: 'CREATE_ONLY',
        autoAssignSpCodes: true,
        items: [
          { categoryName: 'Đồ uống', categoryCode: 'DU', productName: 'Trà xanh', productCode: 'KV01', sku: 'KV01', costPrice: 6000, sellingPrice: 10000, initialQuantity: 5, minStockLevel: 2, maxStockLevel: 100 },
          { categoryName: 'Đồ uống', categoryCode: 'DU', productName: 'Nước suối', productCode: '', sku: '', costPrice: 3000, sellingPrice: 6000, initialQuantity: 10, minStockLevel: 2, maxStockLevel: 100 },
          { categoryName: 'Đồ uống', categoryCode: 'DU', productName: 'Sữa tươi', productCode: 'KV03', sku: 'KV03', costPrice: 7000, sellingPrice: 12000, initialQuantity: 8, minStockLevel: 2, maxStockLevel: 100 },
        ],
      });
      expect(emptyRes.validRows).toBe(3);
      expect(emptyRes.previewItems.map((i) => i.sku)).toEqual(['SP1', 'SP2', 'SP3']);
      expect(emptyRes.previewItems.map((i) => i.productCode)).toEqual(['SP1', 'SP2', 'SP3']);

      // Case 2: Store has SP1..SP10 EXCEPT SP4 and SP5 are empty -> fills SP4, SP5 first, then SP11, SP12
      const existing1To10Minus4And5 = [1, 2, 3, 6, 7, 8, 9, 10].map((n) => ({
        id: n,
        sku: `SP${n}`,
        name: `Sản phẩm cũ ${n}`,
        isActive: true,
        product: { code: `SP${n}`, name: `Sản phẩm cũ ${n}` },
      }));
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValueOnce(existing1To10Minus4And5);
      (prisma.product.findMany as jest.Mock).mockResolvedValueOnce(
        existing1To10Minus4And5.map((x) => ({ code: x.sku, name: x.name }))
      );

      const gapRes = await service.previewImport(1, 100, {
        mode: 'CREATE_ONLY',
        items: [
          // Even when the imported Excel file numbered rows starting from SP1..SP4, new products fill SP4, SP5, SP11, SP12!
          { categoryName: 'Bánh kẹo', categoryCode: 'BK', productName: 'Bánh Oreo Mới', productCode: 'SP1', sku: 'SP1', costPrice: 10000, sellingPrice: 15000, initialQuantity: 12, minStockLevel: 3, maxStockLevel: 100 },
          { categoryName: 'Bánh kẹo', categoryCode: 'BK', productName: 'Kẹo Dẻo Mới', productCode: 'SP2', sku: 'SP2', costPrice: 8000, sellingPrice: 13000, initialQuantity: 20, minStockLevel: 3, maxStockLevel: 100 },
          { categoryName: 'Bánh kẹo', categoryCode: 'BK', productName: 'Snack Khoai Tây', productCode: 'SP3', sku: 'SP3', costPrice: 5000, sellingPrice: 9000, initialQuantity: 15, minStockLevel: 3, maxStockLevel: 100 },
          { categoryName: 'Bánh kẹo', categoryCode: 'BK', productName: 'Socola Hạnh Nhân', productCode: 'SP4', sku: 'SP4', costPrice: 20000, sellingPrice: 32000, initialQuantity: 6, minStockLevel: 2, maxStockLevel: 100 },
        ],
      });

      expect(gapRes.validRows).toBe(4);
      expect(gapRes.invalidRows).toBe(0);
      expect(gapRes.previewItems.map((i) => i.sku)).toEqual(['SP4', 'SP5', 'SP11', 'SP12']);
      expect(gapRes.previewItems.map((i) => i.productCode)).toEqual(['SP4', 'SP5', 'SP11', 'SP12']);

      // Case 3: Direct API caller passing an explicit custom SKU without autoAssignSpCodes preserves custom SKU & productCode
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValueOnce(existing1To10Minus4And5);
      (prisma.product.findMany as jest.Mock).mockResolvedValueOnce([]);
      const customSkuRes = await service.previewImport(1, 100, {
        mode: 'CREATE_ONLY',
        items: [
          { categoryName: 'Import Cat', categoryCode: 'CAT_IMP', productName: 'Import Prod', productCode: 'PROD_IMP_999', sku: 'SKU_IMPORT_JOB_999', costPrice: 30000, sellingPrice: 60000, initialQuantity: 8, minStockLevel: 2, maxStockLevel: 50 },
          { categoryName: 'Import Cat', categoryCode: 'CAT_IMP', productName: 'Blank SKU Prod', productCode: '', sku: '', costPrice: 10000, sellingPrice: 20000, initialQuantity: 3, minStockLevel: 1, maxStockLevel: 20 },
        ],
      });
      expect(customSkuRes.previewItems[0].sku).toBe('SKU_IMPORT_JOB_999');
      expect(customSkuRes.previewItems[0].productCode).toBe('PROD_IMP_999');
      expect(customSkuRes.previewItems[0].autoAssignedSp).toBe(false);
      expect(customSkuRes.previewItems[1].sku).toBe('SP4');
      expect(customSkuRes.previewItems[1].autoAssignedSp).toBe(true);
    });
  });

  describe('Step 2: Batch Commit Execution via Job ID', () => {
    it('Processes import items in transactions and marks ImportJob as COMPLETED', async () => {
      const testItems = [
        {
          categoryName: 'Điện tử',
          categoryCode: 'DT',
          productName: 'Tai nghe Bluetooth',
          productCode: 'TN-BT',
          sku: 'SKU-TN01',
          costPrice: 150000,
          sellingPrice: 300000,
          initialQuantity: 50,
          minStockLevel: 10,
          maxStockLevel: 200,
        },
      ];

      const payloadJson = {
        items: testItems.map((i) => ({
          ...i,
          sku: i.sku.trim(),
          productCode: i.productCode.trim(),
          categoryCode: i.categoryCode.trim(),
        })),
        mode: 'CREATE_ONLY',
        warehouseId: null,
      };

      const payloadHash = crypto
        .createHash('sha256')
        .update(canonicalJsonStringify(payloadJson))
        .digest('hex');

      (prisma as any).importJob.findFirst.mockResolvedValue({
        id: 'job_test_123',
        storeId: 1,
        status: 'PREVIEWED',
        invalidRows: 0,
        payloadHash,
        expiresAt: new Date(Date.now() + 60000),
        payloadJson,
      });

      (prisma as any).importJobItem.findMany.mockResolvedValue([
        {
          id: 1,
          importJobId: 'job_test_123',
          rowNumber: 1,
          sku: 'SKU-TN01',
          status: 'PENDING',
          resultJson: testItems[0],
        },
      ]);
      (prisma as any).importJobItem.update.mockResolvedValue({});

      (prisma as any).importJob.updateMany.mockResolvedValue({ count: 1 });
      (prisma as any).importJob.update.mockResolvedValue({ id: 'job_test_123', status: 'COMPLETED' });

      (prisma.warehouse.findFirst as jest.Mock).mockResolvedValue({ id: 1, storeId: 1, isDefault: true, isActive: true });
      (prisma.category.upsert as jest.Mock).mockResolvedValue({ id: 10 });
      (prisma.product.upsert as jest.Mock).mockResolvedValue({ id: 20 });
      (prisma.stockItem.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.stockItem.create as jest.Mock).mockResolvedValue({ id: 30 });
      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({ id: 30, storeId: 1, isActive: true });
      (prisma.inventoryBalance.upsert as jest.Mock).mockResolvedValue({ id: 40, quantity: 50 });

      const result = await service.commitImport(1, 100, {
        jobId: 'job_test_123',
      });

      expect(result.success).toBe(true);
      expect(result.summary.createdSkus).toBe(1);
      expect(prisma.category.upsert).toHaveBeenCalled();
      expect(prisma.product.upsert).toHaveBeenCalled();
      expect(prisma.stockItem.create).toHaveBeenCalled();
      expect(prisma.stockMovement.create).toHaveBeenCalled();
      expect((prisma as any).importJob.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'COMPLETED' }),
        })
      );
    });

    it('Persists failed checkpoint diagnostics after business transaction rollback', async () => {
      const testItem = {
        categoryName: 'Category',
        categoryCode: 'CAT',
        productName: 'Product',
        productCode: 'PRD',
        sku: 'SKU-FAIL',
        costPrice: 50000,
        sellingPrice: 100000,
        initialQuantity: 10,
        minStockLevel: 5,
        maxStockLevel: 500,
      };
      const payloadJson = {
        items: [testItem],
        mode: 'CREATE_ONLY',
        warehouseId: null,
      };
      const payloadHash = crypto
        .createHash('sha256')
        .update(canonicalJsonStringify(payloadJson))
        .digest('hex');

      (prisma as any).importJob.findFirst.mockResolvedValue({
        id: 'job_fail_123',
        storeId: 1,
        status: 'PREVIEWED',
        invalidRows: 0,
        payloadHash,
        expiresAt: new Date(Date.now() + 60000),
        payloadJson,
      });
      (prisma as any).importJobItem.findMany.mockResolvedValue([
        {
          id: 1,
          importJobId: 'job_fail_123',
          rowNumber: 1,
          sku: 'SKU-FAIL',
          status: 'PENDING',
          resultJson: testItem,
        },
      ]);
      (prisma as any).importJob.updateMany.mockResolvedValue({ count: 1 });
      (prisma.warehouse.findFirst as jest.Mock).mockResolvedValue({ id: 1, storeId: 1, isDefault: true, isActive: true });
      (prisma.stockItem.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.category.upsert as jest.Mock).mockRejectedValue(new Error('category rollback test'));
      (prisma as any).importJob.update.mockResolvedValue({ id: 'job_fail_123', status: 'FAILED' });

      await expect(service.commitImport(1, 100, { jobId: 'job_fail_123' })).rejects.toThrow('category rollback test');

      expect((prisma as any).importJobItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: 'PROCESSING' },
        })
      );
      expect((prisma as any).importJobItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'FAILED',
            errorJson: expect.objectContaining({ message: 'category rollback test' }),
          }),
        })
      );
      expect((prisma as any).importJob.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: 'FAILED' },
        })
      );
    });
  });

  describe('REPLACE_STOCK: stocktake file onto existing SKUs', () => {
    // A stocktake export (e.g. KiotViet "Kiểm kho") has counts but no prices: price fields arrive as 0.
    const countedItem = (sku: string, countedQuantity: number) => ({
      categoryName: 'Nguyên liệu',
      categoryCode: 'NGUYENLIEU',
      productName: `Hàng ${sku}`,
      productCode: sku,
      sku,
      costPrice: 0,
      sellingPrice: 0,
      initialQuantity: 0,
      countedQuantity,
      minStockLevel: 0,
      maxStockLevel: 1000,
    });

    it('previews the current quantity, ignores product-code and price checks, and rejects inactive SKUs', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([
        { id: 1, sku: 'SP-A', isActive: true, product: { code: 'OTHER-PRODUCT' } },
        { id: 2, sku: 'SP-OFF', isActive: false, product: { code: 'SP-OFF' } },
      ]);
      (prisma.warehouse.findFirst as jest.Mock).mockResolvedValue({ id: 7, storeId: 1, isDefault: true, isActive: true });
      (prisma.inventoryBalance.findMany as jest.Mock).mockResolvedValue([{ stockItemId: 1, quantity: 29 }]);
      (prisma as any).importJob.create.mockResolvedValue({ id: 'job_count', status: 'PREVIEWED' });
      (prisma as any).importJobItem.createMany.mockResolvedValue({ count: 3 });

      const result = await service.previewImport(1, 100, {
        mode: 'REPLACE_STOCK',
        items: [countedItem('SP-A', 11), countedItem('SP-OFF', 3), countedItem('SP-NEW', 5)],
      });

      expect(prisma.inventoryBalance.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ storeId: 1, warehouseId: 7 }) })
      );
      expect(result.previewItems[0]).toMatchObject({ sku: 'SP-A', currentQuantity: 29, countedQuantity: 11 });
      expect(result.issues.map((i) => [i.row, i.severity])).toEqual([
        [2, 'ERROR'],
        [3, 'ERROR'],
      ]);
      expect(result.issues[0].message).toContain('ngừng kinh doanh');
      expect(result.issues[1].message).toContain('requires an existing SKU');
      expect(result.validRows).toBe(1);
    });

    it('commits only the counted quantity and never rewrites name, price, category or thresholds', async () => {
      const item = countedItem('SP-A', 11);
      const payloadJson = { items: [item], mode: 'REPLACE_STOCK', warehouseId: null };
      const payloadHash = crypto.createHash('sha256').update(canonicalJsonStringify(payloadJson)).digest('hex');

      (prisma as any).importJob.findFirst.mockResolvedValue({
        id: 'job_count_commit',
        storeId: 1,
        status: 'PREVIEWED',
        invalidRows: 0,
        payloadHash,
        expiresAt: new Date(Date.now() + 60000),
        payloadJson,
      });
      (prisma as any).importJobItem.findMany.mockResolvedValue([
        { id: 1, importJobId: 'job_count_commit', rowNumber: 1, sku: 'SP-A', status: 'PENDING', resultJson: item },
      ]);
      (prisma as any).importJob.updateMany.mockResolvedValue({ count: 1 });
      (prisma as any).importJob.update.mockResolvedValue({});
      (prisma.warehouse.findFirst as jest.Mock).mockResolvedValue({ id: 7, storeId: 1, isDefault: true, isActive: true });
      (prisma.stockItem.findUnique as jest.Mock).mockResolvedValue({ id: 1, sku: 'SP-A', costPrice: 65000, sellingPrice: 110000 });
      (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({ id: 1, storeId: 1, isActive: true });
      (prisma.inventoryBalance.upsert as jest.Mock).mockResolvedValue({});
      ((prisma as any).$queryRaw as jest.Mock).mockResolvedValue([{ id: 40, quantity: 29 }]);
      (prisma.inventoryBalance.update as jest.Mock).mockResolvedValue({});
      (prisma.stockMovement.create as jest.Mock).mockResolvedValue({ id: 99 });

      const result = await service.commitImport(1, 100, { jobId: 'job_count_commit' });

      expect(result.summary).toMatchObject({ updatedSkus: 1, createdSkus: 0, createdProducts: 0 });
      expect(prisma.category.upsert).not.toHaveBeenCalled();
      expect(prisma.product.upsert).not.toHaveBeenCalled();
      expect(prisma.stockItem.update).not.toHaveBeenCalled();
      expect(prisma.stockItem.create).not.toHaveBeenCalled();
      expect(prisma.stockMovement.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ stockItemId: 1, beforeQuantity: 29, afterQuantity: 11, delta: -18 }),
        })
      );
    });
  });

  describe('CSV Exports', () => {
    it('Exports products CSV and hides costPrice for WAREHOUSE_STAFF', async () => {
      (prisma.product.findMany as jest.Mock).mockResolvedValue([
        {
          code: 'P01',
          name: 'Sản phẩm 1',
          category: { code: 'CAT1', name: 'Danh mục 1' },
          stockItems: [
            {
              sku: 'SKU01',
              barcode: '123456',
              costPrice: 50000,
              sellingPrice: 100000,
              minStockLevel: 5,
              maxStockLevel: 100,
              isActive: true,
            },
          ],
        },
      ]);

      const staffCsv = await service.exportProductsCsv(1, 'WAREHOUSE_STAFF');
      expect(staffCsv).not.toContain('Cost Price');
      expect(staffCsv).not.toContain('50000');

      const ownerCsv = await service.exportProductsCsv(1, 'SHOP_OWNER');
      expect(ownerCsv).toContain('Cost Price');
      expect(ownerCsv).toContain('50000');
    });
  });

  describe('Price & Cost Cap (1,000,000,000 đ)', () => {
    it('Flags rows with costPrice or sellingPrice > 1,000,000,000 as ERROR in previewImport', async () => {
      (prisma.stockItem.findMany as jest.Mock).mockResolvedValue([]);
      (prisma as any).importJob.create.mockResolvedValue({ id: 'job_price_cap', status: 'PREVIEWED' });
      (prisma as any).importJobItem.createMany.mockResolvedValue({ count: 2 });

      const result = await service.previewImport(1, 100, {
        items: [
          {
            categoryName: 'Đồ uống',
            categoryCode: 'DO-UONG',
            productName: 'Nước suối (lệch cột mã vạch sang giá vốn)',
            productCode: 'SP901',
            sku: 'SP901',
            costPrice: 8934563000011,
            sellingPrice: 12000,
            initialQuantity: 10,
            minStockLevel: 0,
            maxStockLevel: 1000,
          },
          {
            categoryName: 'Đồ uống',
            categoryCode: 'DO-UONG',
            productName: 'Nước ngọt (lệch cột mã vạch sang giá bán)',
            productCode: 'SP902',
            sku: 'SP902',
            costPrice: 10000,
            sellingPrice: 8934563000012,
            initialQuantity: 10,
            minStockLevel: 0,
            maxStockLevel: 1000,
          },
        ],
      });

      expect(result.invalidRows).toBe(2);
      expect(result.validRows).toBe(0);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ row: 1, field: 'costPrice', severity: 'ERROR' }),
          expect.objectContaining({ row: 2, field: 'sellingPrice', severity: 'ERROR' }),
        ])
      );
    });
  });
});
