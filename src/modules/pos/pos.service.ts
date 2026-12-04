import { PaymentMethod, PaymentProvider, PaymentStatus, Prisma, PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../common/errors/app-error';
import { AuditLogEntry, AuditLogService } from '../../common/services/audit-log.service';
import { StockLedgerService } from '../inventory/stock-ledger.service';
import { BusinessSyncService } from '../../common/services/business-sync.service';
import { createPosSaleSchema } from './pos.schema';
import { z } from 'zod';

type CreatePosSaleOutput = z.output<typeof createPosSaleSchema>;
type CreatePosSaleInput = Omit<CreatePosSaleOutput, 'discountAmount' | 'taxAmount'>
  & Partial<Pick<CreatePosSaleOutput, 'discountAmount' | 'taxAmount'>>;

export class PosService {
  constructor(private readonly db: PrismaClient = defaultPrisma) {}

  async createCashSale(
    storeId: number,
    userId: number,
    input: CreatePosSaleInput,
    clientRequestKey?: string,
    /** Caller's role; only SHOP_OWNER may sell at a price other than the catalog price. */
    role?: string
  ) {
    const now = new Date();
    const aggregatedItems = StockLedgerService.normalizeItems(input.items);

    return this.db.$transaction(async (tx) => {
      // Audit entries are written in one INSERT at the end: shorter transaction under load.
      const audit: AuditLogEntry[] = [];
      const warehouse = input.warehouseId
        ? await tx.warehouse.findFirst({ where: { id: input.warehouseId, storeId, isActive: true } })
        : await tx.warehouse.findFirst({ where: { storeId, isDefault: true, isActive: true } });

      if (!warehouse) {
        throw new NotFoundError('Active POS warehouse was not found');
      }

      const store = await tx.store.findFirst({
        where: { id: storeId, isActive: true },
        select: { id: true, name: true, code: true, phone: true, address: true },
      });
      if (!store) {
        throw new NotFoundError('Store was not found or inactive');
      }

      const itemIds = aggregatedItems.map((item) => item.stockItemId);
      const stockItems = await tx.stockItem.findMany({
        where: {
          storeId,
          id: { in: itemIds },
          isActive: true,
          product: { isActive: true },
        },
      });

      if (stockItems.length !== itemIds.length) {
        throw new NotFoundError('One or more POS sale items do not exist in this store or are inactive');
      }

      const customPriceMap = new Map<number, number>();
      for (const item of input.items) {
        const p = (item as any).price !== undefined ? (item as any).price : (item as any).unitPrice;
        if (p !== undefined && p !== null && !isNaN(Number(p)) && Number(p) >= 0) {
          customPriceMap.set(item.stockItemId, Number(p));
        }
      }

      const itemMap = new Map(stockItems.map((stockItem) => [stockItem.id, stockItem]));
      let subtotalAmount = new Prisma.Decimal(0);
      const rawLines = aggregatedItems.map((item) => {
        const stockItem = itemMap.get(item.stockItemId)!;
        const customPrice = customPriceMap.get(item.stockItemId);
        const unitPrice = customPrice !== undefined
          ? new Prisma.Decimal(customPrice)
          : new Prisma.Decimal(stockItem.sellingPrice);
        const costPrice = new Prisma.Decimal(stockItem.costPrice);
        const subtotal = unitPrice.mul(item.quantity).toDecimalPlaces(2);
        subtotalAmount = subtotalAmount.plus(subtotal);

        return { item, stockItem, unitPrice, costPrice, subtotal };
      });

      const priceOverrides = rawLines
        .filter((line) => !line.unitPrice.equals(new Prisma.Decimal(line.stockItem.sellingPrice)))
        .map((line) => ({
          stockItemId: line.stockItem.id,
          sku: line.stockItem.sku,
          catalogPrice: Number(line.stockItem.sellingPrice),
          soldPrice: Number(line.unitPrice),
        }));
      if (role && role !== 'SHOP_OWNER' && priceOverrides.length > 0) {
        throw new ForbiddenError('Chỉ chủ cửa hàng được bán khác giá niêm yết. Vui lòng dùng giá bán của sản phẩm');
      }

      const discountAmount = new Prisma.Decimal(Number(input.discountAmount || 0)).toDecimalPlaces(2);
      const taxAmount = new Prisma.Decimal(Number(input.taxAmount || 0)).toDecimalPlaces(2);
      if (discountAmount.gt(subtotalAmount)) {
        throw new ValidationError('POS sale discount cannot exceed subtotal');
      }
      const totalAmount = subtotalAmount.minus(discountAmount).plus(taxAmount).toDecimalPlaces(2);
      if (input.totalAmount !== undefined && !new Prisma.Decimal(Number(input.totalAmount)).equals(totalAmount)) {
        throw new ValidationError('Tổng tiền thanh toán không khớp với tính toán của hệ thống');
      }
      const orderItemsData: Prisma.OrderItemUncheckedCreateWithoutOrderInput[] = [];
      let allocatedRefundableSum = new Prisma.Decimal(0);

      for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        const isLastLine = i === rawLines.length - 1;
        let refundableAmount: Prisma.Decimal;

        if (isLastLine) {
          refundableAmount = totalAmount.minus(allocatedRefundableSum).toDecimalPlaces(2);
        } else {
          const lineDiscount = discountAmount.mul(line.subtotal).div(subtotalAmount).toDecimalPlaces(2);
          const lineTax = taxAmount.mul(line.subtotal).div(subtotalAmount).toDecimalPlaces(2);
          refundableAmount = line.subtotal.minus(lineDiscount).plus(lineTax).toDecimalPlaces(2);
          allocatedRefundableSum = allocatedRefundableSum.plus(refundableAmount);
        }

        orderItemsData.push({
          storeId,
          stockItemId: line.stockItem.id,
          skuSnapshot: line.stockItem.sku,
          nameSnapshot: line.stockItem.name,
          unitPriceSnapshot: line.unitPrice,
          costPriceSnapshot: line.costPrice,
          quantity: line.item.quantity,
          refundableAmount,
          refundedAmount: new Prisma.Decimal(0),
          returnedQuantity: 0,
          subtotal: line.subtotal,
        });
      }

      const orderNumber = `POS-${Date.now()}-${Math.floor(Math.random() * 10000)}`;

      const order = await tx.order.create({
        data: {
          storeId,
          orderNumber,
          status: 'DRAFT',
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          subtotalAmount,
          discountAmount,
          taxAmount,
          totalAmount,
          note: input.note,
          clientRequestKey,
          createdById: userId,
          items: {
            create: orderItemsData,
          },
        },
        include: { items: true },
      });

      // Endpoint này chỉ bán tiền mặt; thanh toán PayOS phải đi qua create-link + webhook/polling.
      const paymentMethod = PaymentMethod.CASH;
      const paymentProvider = PaymentProvider.CASH;

      const payment = await tx.payment.create({
        data: {
          storeId,
          orderId: order.id,
          provider: paymentProvider,
          method: paymentMethod,
          amount: totalAmount,
          currency: 'VND',
          status: PaymentStatus.PAID,
          providerReference: `${paymentMethod}-${order.orderNumber}`,
          clientRequestKey: clientRequestKey ? `${clientRequestKey}:PAYMENT` : undefined,
          paidAt: now,
          metadataJson: {
            source: 'POS',
            orderNumber: order.orderNumber,
          },
        },
      });

      audit.push({
        storeId,
        userId,
        action: 'ORDER_CREATED',
        entityType: 'ORDER',
        entityId: order.id,
        afterJson: {
          orderNumber: order.orderNumber,
          status: order.status,
          totalAmount: order.totalAmount,
          itemCount: order.items.length,
          source: 'POS',
        },
      });
      audit.push({
        storeId,
        userId,
        action: 'POS_SALE_CREATED',
        entityType: 'ORDER',
        entityId: order.id,
        afterJson: {
          orderNumber: order.orderNumber,
          status: order.status,
          totalAmount: order.totalAmount,
          paymentId: payment.id,
          ...(priceOverrides.length > 0 ? { priceOverrides } : {}),
        },
      });
      audit.push({
        storeId,
        userId,
        action: 'PAYMENT_CREATED',
        entityType: 'PAYMENT',
        entityId: payment.id,
        afterJson: {
          orderId: order.id,
          provider: payment.provider,
          method: payment.method,
          status: payment.status,
          amount: payment.amount,
        },
      });
      audit.push({
        storeId,
        userId,
        action: 'PAYMENT_PAID',
        entityType: 'PAYMENT',
        entityId: payment.id,
        beforeJson: { status: PaymentStatus.PENDING },
        afterJson: {
          status: payment.status,
          paidAt: payment.paidAt,
          providerReference: payment.providerReference,
        },
      });

      await tx.order.update({
        where: { id: order.id },
        data: { status: 'CONFIRMED', confirmedAt: now },
      });

      const movements = await StockLedgerService.atomicDeduct(
        tx,
        {
          storeId,
          warehouseId: warehouse.id,
          userId,
          referenceType: 'POS_SALE',
          referenceId: order.orderNumber,
          idempotencyKey: clientRequestKey ? `${clientRequestKey}:STOCK` : undefined,
          note: `POS sale ${order.orderNumber}`,
        },
        'ORDER_FULFILL',
        aggregatedItems
      );

      audit.push({
        storeId,
        userId,
        action: 'ORDER_CONFIRMED',
        entityType: 'ORDER',
        entityId: order.id,
        beforeJson: { status: 'DRAFT' },
        afterJson: {
          status: 'CONFIRMED',
          orderNumber: order.orderNumber,
          movementIds: movements.map((movement) => movement.id),
          source: 'POS',
        },
      });

      const fulfilledOrder = await tx.order.update({
        where: { id: order.id },
        data: { status: 'FULFILLED', fulfilledAt: now },
        include: { items: true },
      });

      audit.push({
        storeId,
        userId,
        action: 'ORDER_FULFILLED',
        entityType: 'ORDER',
        entityId: order.id,
        beforeJson: { status: 'CONFIRMED' },
        afterJson: {
          status: fulfilledOrder.status,
          orderNumber: fulfilledOrder.orderNumber,
          fulfilledAt: fulfilledOrder.fulfilledAt,
          source: 'POS',
        },
      });

      await AuditLogService.createMany(tx, audit);

      return {
        order: fulfilledOrder,
        payment,
        warehouse,
        receipt: {
          orderId: fulfilledOrder.id,
          orderNumber: fulfilledOrder.orderNumber,
          store,
          soldAt: fulfilledOrder.fulfilledAt,
          items: fulfilledOrder.items.map((item) => ({
            stockItemId: item.stockItemId,
            sku: item.skuSnapshot,
            name: item.nameSnapshot,
            quantity: item.quantity,
            unitPrice: item.unitPriceSnapshot,
            subtotal: item.subtotal,
          })),
          subtotal: fulfilledOrder.subtotalAmount,
          discount: fulfilledOrder.discountAmount,
          tax: fulfilledOrder.taxAmount,
          total: fulfilledOrder.totalAmount,
          payment: {
            id: payment.id,
            method: payment.method,
            status: payment.status,
            amount: payment.amount,
            currency: payment.currency,
            paidAt: payment.paidAt,
          },
        },
      };
    }, {
      maxWait: 10_000,
      timeout: 30_000,
    }).then((result) => {
      // Trigger background sync for sold items (alerts, summaries, decision engine)
      BusinessSyncService.getInstance(this.db)
        .syncAfterSale(storeId, aggregatedItems.map((item) => item.stockItemId))
        .catch(() => {});
      return result;
    }).catch((error) => {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError('POS sale was already processed for this idempotency key or payment reference');
      }
      throw error;
    });
  }
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError
    ? error.code === 'P2002'
    : (error as { code?: unknown })?.code === 'P2002';
}
