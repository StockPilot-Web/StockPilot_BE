import { Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { ConflictError, NotFoundError, ValidationError } from '../../common/errors/app-error';
import { z } from 'zod';
import { createProductSchema, updateProductSchema } from './product.schema';
import { toDecimal } from '../../common/utils/decimal';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PricingService } from '../pricing/pricing.service';
import { BusinessSyncService } from '../../common/services/business-sync.service';
import { HistoricalSalesService } from '../historical-sales/historical-sales.service';
import { uploadImageBuffer } from '../upload/upload.service';
import { logger } from '../../common/logger';
import { toBusinessDateKey } from '../../common/utils/business-date';
import { ProductExpiryService } from './product-expiry.service';

export class ProductService {
  async listProducts(storeId: number, query?: any) {
    const page = Number(query?.page) || 1;
    const limit = Number(query?.limit) || 20;
    const skip = (page - 1) * limit;

    const where: any = { storeId };

    if (query?.categoryId) {
      where.categoryId = Number(query.categoryId);
    }

    if (typeof query?.isActive === 'boolean') {
      where.isActive = query.isActive;
    } else if (query?.all === true) {
      // Include both active and inactive products
    } else {
      where.isActive = true;
    }

    const rawKeyword = query?.q || query?.search;
    if (rawKeyword && typeof rawKeyword === 'string' && rawKeyword.trim().length > 0) {
      const keyword = rawKeyword.trim();
      where.OR = [
        { name: { contains: keyword } },
        { code: { contains: keyword } },
        { stockItems: { some: { sku: { contains: keyword } } } },
        { stockItems: { some: { barcode: { contains: keyword } } } },
      ];
    }

    const sortField = ['createdAt', 'name', 'code', 'updatedAt', 'id'].includes(query?.sort)
      ? query.sort
      : 'id';
    const sortOrder = query?.order === 'desc' ? 'desc' : 'asc';

    const [items, total, expiryMap] = await Promise.all([
      prisma.product.findMany({
        where,
        include: {
          category: true,
          stockItems: {
            include: {
              balances: {
                include: {
                  warehouse: true,
                },
              },
            },
          },
        },
        orderBy: { [sortField]: sortOrder },
        skip,
        take: limit,
      }),
      prisma.product.count({ where }),
      ProductExpiryService.getStoreExpiryMap(storeId, prisma),
    ]);

    const enrichedItems = items.map((item) => ({
      ...item,
      expiryDate: expiryMap[String(item.id)] ?? null,
    }));

    return {
      items: enrichedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getProductById(storeId: number, id: number) {
    const product = await prisma.product.findFirst({
      where: { id, storeId },
      include: {
        category: true,
        stockItems: {
          include: {
            balances: {
              include: {
                warehouse: true,
              },
            },
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundError('Không tìm thấy sản phẩm trong cửa hàng');
    }

    const expiryMap = await ProductExpiryService.getStoreExpiryMap(storeId, prisma);
    return {
      ...product,
      expiryDate: expiryMap[String(product.id)] ?? null,
    };
  }

  private async resolveCategoryId(
    storeId: number,
    input: { categoryId?: number | null; categoryCode?: string; categoryName?: string }
  ): Promise<number | null | undefined> {
    if (input.categoryId !== undefined && input.categoryId !== null) {
      const category = await prisma.category.findFirst({
        where: { id: input.categoryId, storeId },
      });
      if (!category) {
        throw new NotFoundError('Danh mục đã chọn không tồn tại');
      }
      return category.id;
    }

    if (input.categoryCode || input.categoryName) {
      const codeCandidate = (input.categoryCode || input.categoryName || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
      const nameCandidate = (input.categoryName || input.categoryCode || '').trim();
      const existingCat = await prisma.category.findFirst({
        where: {
          storeId,
          OR: [
            ...(codeCandidate ? [{ code: codeCandidate }] : []),
            ...(nameCandidate ? [{ name: nameCandidate }] : []),
          ],
        },
      });
      if (existingCat) return existingCat.id;

      if (codeCandidate && nameCandidate) {
        try {
          const createdCat = await prisma.category.create({
            data: { storeId, code: codeCandidate, name: nameCandidate },
          });
          return createdCat.id;
        } catch {
          const fallbackCat = await prisma.category.findFirst({ where: { storeId, code: codeCandidate } });
          if (fallbackCat) return fallbackCat.id;
        }
      }
    }

    return input.categoryId;
  }

  async createProduct(storeId: number, input: z.infer<typeof createProductSchema>, userId?: number) {
    const cleanCode = input.code.toUpperCase().trim();
    if (!/^SP[0-9]+$/.test(cleanCode)) {
      throw new ValidationError('Mã sản phẩm chỉ được có định dạng SP kèm số (VD: SP1, SP2...)');
    }

    const existingCode = await prisma.product.findUnique({
      where: {
        storeId_code: {
          storeId,
          code: cleanCode,
        },
      },
    });

    if (existingCode) {
      throw new ConflictError('Mã sản phẩm này đã tồn tại trong cửa hàng');
    }

    const resolvedCategoryId = await this.resolveCategoryId(storeId, input);

    // Check SKU duplicates within store
    const skus = input.items.map((i) => i.sku.toUpperCase().trim());
    if (new Set(skus).size !== skus.length) {
      throw new ValidationError('Duplicate SKU in the same product request');
    }

    for (const sku of skus) {
      if (!/^SP[0-9]+$/.test(sku)) {
        throw new ValidationError('Mã SP chỉ được có định dạng SP kèm số (VD: SP1, SP2...)');
      }
    }

    const invalidThreshold = input.items.find((i) => i.minStockLevel > i.maxStockLevel);
    if (invalidThreshold) {
      throw new ValidationError(`minStockLevel must be less than or equal to maxStockLevel for SKU ${invalidThreshold.sku}`);
    }

    const normalizedCreateExpiry = ProductExpiryService.normalizeExpiryDate(input.expiryDate);
    if (normalizedCreateExpiry && normalizedCreateExpiry < toBusinessDateKey(new Date())) {
      throw new ValidationError('Không được chọn ngày hết hạn trước ngày hôm nay');
    }

    const existingSKUs = await prisma.stockItem.findMany({
      where: {
        storeId,
        sku: { in: skus },
      },
    });

    if (existingSKUs.length > 0) {
      throw new ConflictError(`Mã SP '${existingSKUs[0].sku}' đã tồn tại trong cửa hàng`);
    }

    const barcodes = input.items
      .map((i) => i.barcode?.trim())
      .filter((b): b is string => Boolean(b && b.length > 0));

    if (barcodes.length > 0) {
      const existingBarcode = await prisma.stockItem.findFirst({
        where: {
          storeId,
          barcode: { in: barcodes },
        },
        include: {
          product: { select: { name: true } },
        },
      });

      if (existingBarcode) {
        throw new ConflictError(
          `Mã vạch '${existingBarcode.barcode}' đã tồn tại trên sản phẩm '${existingBarcode.product?.name || existingBarcode.name}'`
        );
      }
    }

    // Find default warehouse to initialize balance row with 0 quantity
    const defaultWarehouse = await prisma.warehouse.findFirst({
      where: { storeId, isDefault: true, isActive: true },
    });

    if (!defaultWarehouse) {
      throw new NotFoundError('No active default warehouse exists for this store');
    }

    let finalImageUrl = (input as any).imageUrl;
    if (typeof finalImageUrl === 'string' && finalImageUrl.startsWith('data:image/')) {
      try {
        const base64Data = finalImageUrl.replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        const uploaded = await uploadImageBuffer(buffer, 'stockpilot');
        finalImageUrl = uploaded.secureUrl || uploaded.url;
      } catch (err) {
        logger.warn('cloudinary_upload_failed', { error: err });
        finalImageUrl = null;
      }
    }

    return prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          storeId,
          categoryId: resolvedCategoryId,
          name: input.name.trim(),
          code: input.code.toUpperCase().trim(),
          description: input.description,
          imageUrl: finalImageUrl || null,
        },
      });

      for (const item of input.items) {
        const stockItem = await tx.stockItem.create({
          data: {
            storeId,
            productId: product.id,
            sku: item.sku.toUpperCase().trim(),
            name: item.name.trim(),
            barcode: item.barcode,
            costPrice: toDecimal(item.costPrice),
            sellingPrice: toDecimal(item.sellingPrice),
            minStockLevel: item.minStockLevel,
            maxStockLevel: item.maxStockLevel,
          },
        });

        // Initialize balance with 0
        await tx.inventoryBalance.create({
          data: {
            storeId,
            warehouseId: defaultWarehouse.id,
            stockItemId: stockItem.id,
            quantity: 0,
            reservedQuantity: 0,
          },
        });
      }

      const created = await tx.product.findUnique({
        where: { id: product.id },
        include: {
          category: true,
          stockItems: {
            include: {
              balances: true,
            },
          },
        },
      });

      const savedExpiry =
        input.expiryDate !== undefined
          ? await ProductExpiryService.setProductExpiry(storeId, product.id, input.expiryDate, tx)
          : null;

      await AuditLogService.create(tx, {
        storeId,
        userId: userId ?? null,
        action: 'PRODUCT_CREATED',
        entityType: 'PRODUCT',
        entityId: product.id,
        afterJson: {
          id: product.id,
          code: product.code,
          isActive: product.isActive,
          expiryDate: savedExpiry ?? null,
          stockItemIds: created?.stockItems.map((item) => item.id) ?? [],
        },
      });

      return created ? { ...created, expiryDate: savedExpiry ?? null } : created;
    }).then((created) => {
      // Post-commit: history imported before this SKU existed must be linked and summarized now.
      const stockItemIds = created?.stockItems.map((item) => item.id) ?? [];
      BusinessSyncService.fireAndForget(prisma, async (sync) => {
        const relinked = await new HistoricalSalesService(prisma).relinkUnmatchedHistoricalSales(storeId, stockItemIds);
        if (relinked.relinkedCount > 0 && relinked.from && relinked.to) {
          await sync.syncAfterHistoricalImport(storeId, relinked.stockItemIds, { from: relinked.from, to: relinked.to });
        }
      });
      return created;
    });
  }

  async updateProduct(storeId: number, id: number, input: z.infer<typeof updateProductSchema>, userId?: number) {
    const existingProduct = await this.getProductById(storeId, id);

    const normalizedUpdateExpiry = ProductExpiryService.normalizeExpiryDate(input.expiryDate);
    if (
      normalizedUpdateExpiry &&
      normalizedUpdateExpiry < toBusinessDateKey(new Date()) &&
      normalizedUpdateExpiry !== existingProduct.expiryDate
    ) {
      throw new ValidationError('Không được chọn ngày hết hạn trước ngày hôm nay');
    }

    const resolvedCategoryId = await this.resolveCategoryId(storeId, input);

    const normalizedSku = input.sku ? input.sku.trim().toUpperCase() : undefined;
    if (normalizedSku !== undefined) {
      if (!/^SP[0-9]+$/.test(normalizedSku)) {
        throw new ValidationError('Mã SP chỉ được có định dạng SP kèm số (VD: SP1, SP2...)');
      }
      const dupProductCode = await prisma.product.findFirst({
        where: { storeId, code: normalizedSku, id: { not: id } },
      });
      if (dupProductCode) {
        throw new ConflictError(`Mã sản phẩm '${normalizedSku}' đã tồn tại trong cửa hàng`);
      }
      const dupSku = await prisma.stockItem.findFirst({
        where: { storeId, sku: normalizedSku, productId: { not: id } },
      });
      if (dupSku) {
        throw new ConflictError(`Mã SP '${normalizedSku}' đã tồn tại trong cửa hàng`);
      }
    }

    const normalizedBarcode = input.barcode !== undefined
      ? (input.barcode && input.barcode.trim() !== '' ? input.barcode.trim() : null)
      : undefined;
    if (normalizedBarcode) {
      const dupBarcode = await prisma.stockItem.findFirst({
        where: { storeId, barcode: normalizedBarcode, productId: { not: id } },
        include: { product: { select: { name: true } } },
      });
      if (dupBarcode) {
        throw new ConflictError(
          `Mã vạch '${normalizedBarcode}' đã tồn tại trên sản phẩm '${dupBarcode.product?.name || dupBarcode.name}'`
        );
      }
    }

    let finalImageUrl = (input as any).imageUrl;
    if (typeof finalImageUrl === 'string' && finalImageUrl.startsWith('data:image/')) {
      try {
        const base64Data = finalImageUrl.replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        const uploaded = await uploadImageBuffer(buffer, 'stockpilot');
        finalImageUrl = uploaded.secureUrl || uploaded.url;
      } catch (err) {
        logger.warn('cloudinary_upload_failed', { error: err });
        finalImageUrl = null;
      }
    }

    return prisma.$transaction(async (tx) => {
      const newSellingPrice = input.sellingPrice !== undefined ? input.sellingPrice : input.salePrice;
      const newCostPrice = input.costPrice;
      const newMinStock = input.minStockLevel !== undefined ? input.minStockLevel : input.alertThreshold;
      const stockItemIds = existingProduct.stockItems.map((item) => item.id);

      if (
        input.name !== undefined ||
        newSellingPrice !== undefined ||
        newCostPrice !== undefined ||
        normalizedSku !== undefined ||
        normalizedBarcode !== undefined ||
        newMinStock !== undefined
      ) {
        const primaryItem = existingProduct.stockItems[0];
        const trimmedName = input.name !== undefined ? input.name.trim() : undefined;
        await tx.stockItem.updateMany({
          where: { productId: id, storeId },
          data: {
            ...(newSellingPrice !== undefined ? { sellingPrice: newSellingPrice } : {}),
            ...(newCostPrice !== undefined ? { costPrice: newCostPrice } : {}),
            ...(newMinStock !== undefined ? { minStockLevel: newMinStock } : {}),
            ...(newMinStock !== undefined && primaryItem && newMinStock > primaryItem.maxStockLevel
              ? { maxStockLevel: Math.max(100, newMinStock * 10) }
              : {}),
          },
        });
        if (trimmedName !== undefined && existingProduct.stockItems.length > 0) {
          // Keep StockItem.name synchronized with Product.name for single-variant products or matching-name variants
          // so receipts, AI assistant, decision engine, alerts, and CSV exports show the updated product name.
          if (existingProduct.stockItems.length === 1) {
            await tx.stockItem.update({
              where: { id: primaryItem.id },
              data: { name: trimmedName },
            });
          } else {
            await tx.stockItem.updateMany({
              where: { productId: id, storeId, name: existingProduct.name },
              data: { name: trimmedName },
            });
          }
        }
        if (primaryItem && (normalizedSku !== undefined || normalizedBarcode !== undefined)) {
          await tx.stockItem.update({
            where: { id: primaryItem.id },
            data: {
              ...(normalizedSku !== undefined ? { sku: normalizedSku } : {}),
              ...(normalizedBarcode !== undefined ? { barcode: normalizedBarcode } : {}),
            },
          });
        }

        // Pricing recommendations computed on the old price/cost basis must not be acceptable anymore,
        // and manual selling-price changes are recorded in PriceHistory (same transaction).
        await PricingService.expirePendingRecommendations(tx, storeId, stockItemIds);
        if (newSellingPrice !== undefined) {
          const changed = existingProduct.stockItems.filter(
            (item) => !new Prisma.Decimal(item.sellingPrice).equals(new Prisma.Decimal(newSellingPrice))
          );
          if (changed.length > 0) {
            await tx.priceHistory.createMany({
              data: changed.map((item) => ({
                storeId,
                stockItemId: item.id,
                oldPrice: item.sellingPrice,
                newPrice: new Prisma.Decimal(newSellingPrice),
                source: 'MANUAL_UPDATE',
                changedById: userId ?? null,
                reason: 'Selling price updated from product management',
              })),
            });
          }
        }
      }

      if (input.isActive !== undefined) {
        if (stockItemIds.length > 0) {
          await tx.$queryRaw`
            SELECT id
            FROM stock_items
            WHERE storeId = ${storeId} AND id IN (${Prisma.join(stockItemIds)})
            FOR UPDATE
          `;
        }
        await PricingService.expirePendingRecommendations(tx, storeId, stockItemIds);
      }

      const updated = await tx.product.update({
        where: { id },
        data: {
          ...(input.name ? { name: input.name.trim() } : {}),
          ...(normalizedSku !== undefined ? { code: normalizedSku } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(resolvedCategoryId !== undefined ? { categoryId: resolvedCategoryId } : {}),
          ...(input.imageUrl !== undefined ? { imageUrl: finalImageUrl || null } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
        include: {
          category: true,
          stockItems: {
            include: {
              balances: {
                include: {
                  warehouse: true,
                },
              },
            },
          },
        },
      });

      if (input.isActive !== undefined) {
        await tx.stockItem.updateMany({
          where: { productId: id, storeId },
          data: { isActive: input.isActive },
        });
      }

      let nextExpiry: string | null = existingProduct.expiryDate ?? null;
      if (input.expiryDate !== undefined) {
        const updatedExpiry = await ProductExpiryService.setProductExpiry(storeId, id, input.expiryDate, tx);
        nextExpiry = updatedExpiry ?? null;
      }

      const action =
        input.isActive === false && existingProduct.isActive
          ? 'PRODUCT_DEACTIVATED'
          : input.isActive === true && !existingProduct.isActive
          ? 'PRODUCT_REACTIVATED'
          : 'PRODUCT_UPDATED';

      await AuditLogService.create(tx, {
        storeId,
        userId: userId ?? null,
        action,
        entityType: 'PRODUCT',
        entityId: id,
        beforeJson: {
          id: existingProduct.id,
          name: existingProduct.name,
          categoryId: existingProduct.categoryId,
          description: existingProduct.description,
          isActive: existingProduct.isActive,
        },
        afterJson: {
          id: updated.id,
          name: updated.name,
          categoryId: updated.categoryId,
          description: updated.description,
          isActive: updated.isActive,
        },
      });

      return { ...updated, expiryDate: nextExpiry };
    }).then(async (updated) => {
      // Post-commit: sync expiry alerts immediately when expiry date or active state changes.
      if (input.expiryDate !== undefined || input.isActive !== undefined) {
        await ProductExpiryService.syncStoreExpiryAlerts(storeId, { prisma, force: true });
      }
      // Post-commit: price/cost or active-state changes alter pricing and risk evaluation.
      const priceChanged =
        input.sellingPrice !== undefined || input.salePrice !== undefined || input.costPrice !== undefined;
      if (priceChanged || input.isActive !== undefined) {
        BusinessSyncService.fireAndForget(prisma, (sync) =>
          sync.syncAfterPriceChange(storeId, updated.stockItems.map((item) => item.id))
        );
      }
      return updated;
    });
  }

  async deleteProduct(storeId: number, id: number, userId?: number) {
    const existingProduct = await this.getProductById(storeId, id);
    const stockItemIds = existingProduct.stockItems.map((si) => si.id);

    const [orderItemCount, returnItemCount, stockTakeItemCount] = stockItemIds.length
      ? await Promise.all([
          prisma.orderItem.count({ where: { stockItemId: { in: stockItemIds } } }),
          prisma.returnItem.count({ where: { stockItemId: { in: stockItemIds } } }),
          prisma.stockTakeItem.count({ where: { stockItemId: { in: stockItemIds } } }),
        ])
      : [0, 0, 0];

    const hasTransactionHistory = orderItemCount + returnItemCount + stockTakeItemCount > 0;

    return prisma.$transaction(async (tx) => {
      if (!hasTransactionHistory) {
        await AuditLogService.create(tx, {
          storeId,
          userId: userId ?? null,
          action: 'PRODUCT_DELETED',
          entityType: 'PRODUCT',
          entityId: id,
          beforeJson: {
            id: existingProduct.id,
            name: existingProduct.name,
            isActive: existingProduct.isActive,
          },
          afterJson: {
            id,
            name: existingProduct.name,
            hardDeleted: true,
          },
        });

        if (stockItemIds.length > 0) {
          await tx.alert.deleteMany({ where: { stockItemId: { in: stockItemIds }, storeId } });
          await tx.pricingRecommendation.deleteMany({ where: { stockItemId: { in: stockItemIds }, storeId } });
          await tx.priceHistory.deleteMany({ where: { stockItemId: { in: stockItemIds }, storeId } });
          await tx.decisionSnapshot.deleteMany({ where: { stockItemId: { in: stockItemIds }, storeId } });
          await tx.stockMovement.deleteMany({ where: { stockItemId: { in: stockItemIds }, storeId } });
          await tx.inventoryBalance.deleteMany({ where: { stockItemId: { in: stockItemIds } } });
          await tx.stockItem.deleteMany({ where: { id: { in: stockItemIds }, storeId } });
        }

        await ProductExpiryService.setProductExpiry(storeId, id, null, tx);
        await tx.product.delete({ where: { id } });
        return { ...existingProduct, hardDeleted: true };
      }

      const updated = await tx.product.update({
        where: { id },
        data: { isActive: false },
        include: { stockItems: true },
      });

      await tx.stockItem.updateMany({
        where: { productId: id, storeId },
        data: { isActive: false },
      });

      await AuditLogService.create(tx, {
        storeId,
        userId: userId ?? null,
        action: 'PRODUCT_DELETED',
        entityType: 'PRODUCT',
        entityId: id,
        beforeJson: {
          id: existingProduct.id,
          name: existingProduct.name,
          isActive: existingProduct.isActive,
        },
        afterJson: {
          id: updated.id,
          name: updated.name,
          isActive: false,
        },
      });

      return updated;
    }).then(async (res) => {
      await ProductExpiryService.syncStoreExpiryAlerts(storeId, { prisma, force: true });
      return res;
    });
  }
}
