import { Prisma } from '@prisma/client';
import { OrderService } from '../../src/modules/orders/order.service';
import { OrderController } from '../../src/modules/orders/order.controller';
import { StockLedgerService } from '../../src/modules/inventory/stock-ledger.service';
import { AuditLogService } from '../../src/common/services/audit-log.service';
import { BusinessSyncService } from '../../src/common/services/business-sync.service';

function createOrderMockPrisma() {
  const tx: any = {
    order: {
      create: jest.fn(),
      updateMany: jest.fn(),
      findFirst: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
    payment: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    user: {
      findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]),
    },
    notification: {
      createMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
  };

  const prisma: any = {
    ...tx,
    stockItem: {
      findMany: jest.fn(),
    },
    warehouse: {
      findFirst: jest.fn().mockResolvedValue({ id: 5, storeId: 1, isDefault: true, isActive: true }),
    },
    order: {
      ...tx.order,
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: new Prisma.Decimal(0) } }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    orderItem: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: 0, returnedQuantity: 0 } }),
    },
    payment: {
      ...tx.payment,
      groupBy: jest.fn().mockResolvedValue([]),
    },
    returnOrder: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalRefundAmount: new Prisma.Decimal(0) } }),
    },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
    __tx: tx,
  };

  return prisma;
}

describe('OrderService & OrderController comprehensive coverage', () => {
  beforeEach(() => {
    jest.spyOn(AuditLogService, 'create').mockResolvedValue(undefined as any);
    jest.spyOn(BusinessSyncService, 'getInstance').mockReturnValue({
      syncAfterSale: jest.fn().mockResolvedValue(undefined),
      syncAfterCancelOrReturn: jest.fn().mockResolvedValue(undefined),
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('createDraftOrder, confirmOrder, fulfillOrder, and cancelOrder', () => {
    it('validates items/discount and allocates pro-rata refundable amounts in createDraftOrder', async () => {
      const prisma = createOrderMockPrisma();
      const svc = new OrderService(prisma);

      // Missing stock item -> 404
      prisma.stockItem.findMany.mockResolvedValueOnce([]);
      await expect(
        svc.createDraftOrder(1, 10, { items: [{ stockItemId: 1, quantity: 2 }] } as any)
      ).rejects.toMatchObject({ statusCode: 404 });

      // Discount exceeds subtotal -> 400
      prisma.stockItem.findMany.mockResolvedValueOnce([
        { id: 1, sku: 'SP1', name: 'Milk', sellingPrice: new Prisma.Decimal(50_000), costPrice: new Prisma.Decimal(30_000) },
      ]);
      await expect(
        svc.createDraftOrder(1, 10, { discountAmount: 120_000, items: [{ stockItemId: 1, quantity: 2 }] } as any)
      ).rejects.toMatchObject({ statusCode: 400 });

      // Multi-line pro-rata allocation + notification dispatch
      prisma.stockItem.findMany.mockResolvedValueOnce([
        { id: 1, sku: 'SP1', name: 'Milk', sellingPrice: new Prisma.Decimal(50_000), costPrice: new Prisma.Decimal(30_000) },
        { id: 2, sku: 'SP2', name: 'Bread', sellingPrice: new Prisma.Decimal(30_000), costPrice: new Prisma.Decimal(18_000) },
      ]);
      prisma.__tx.order.create.mockImplementationOnce(async ({ data }: any) => ({
        id: 101,
        orderNumber: data.orderNumber,
        status: 'DRAFT',
        totalAmount: data.totalAmount,
        items: data.items.create,
      }));

      const created = await svc.createDraftOrder(
        1,
        10,
        {
          customerName: 'Khách lẻ',
          discountAmount: 10_000,
          taxAmount: 4_000,
          items: [
            { stockItemId: 1, quantity: 2 },
            { stockItemId: 2, quantity: 1 },
          ],
        } as any,
        'idem-key-1'
      );
      expect(created.id).toBe(101);
      expect(prisma.__tx.notification.createMany).toHaveBeenCalled();
    });

    it('covers confirmOrder and fulfillOrder guards and happy paths', async () => {
      const prisma = createOrderMockPrisma();
      jest.spyOn(StockLedgerService, 'atomicDeduct').mockResolvedValue([{ id: 901 }] as any);
      const svc = new OrderService(prisma);

      // No default warehouse -> 404
      prisma.warehouse.findFirst.mockResolvedValueOnce(null);
      await expect(svc.confirmOrder(1, 10, 101)).rejects.toMatchObject({ statusCode: 404 });

      // Order missing -> 404
      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.__tx.order.findFirst.mockResolvedValueOnce(null);
      await expect(svc.confirmOrder(1, 10, 101)).rejects.toMatchObject({ statusCode: 404 });

      // Order not DRAFT -> 409
      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.__tx.order.findFirst.mockResolvedValueOnce({ id: 101, status: 'CONFIRMED' });
      await expect(svc.confirmOrder(1, 10, 101)).rejects.toMatchObject({ statusCode: 409 });

      // Pending PayOS QR payment -> 409
      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.__tx.payment.findFirst.mockResolvedValueOnce({ id: 77 });
      await expect(svc.confirmOrder(1, 10, 101)).rejects.toMatchObject({ statusCode: 409 });

      // Happy confirmOrder
      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.__tx.payment.findFirst.mockResolvedValueOnce(null);
      prisma.__tx.order.findUniqueOrThrow.mockResolvedValueOnce({
        id: 101,
        orderNumber: 'ORD-101',
        status: 'CONFIRMED',
        items: [{ stockItemId: 1, quantity: 2 }],
      });
      const confirmed = await svc.confirmOrder(1, 10, 101);
      expect(confirmed.status).toBe('CONFIRMED');

      // fulfillOrder: missing (404), wrong state (409), happy path
      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.__tx.order.findFirst.mockResolvedValueOnce(null);
      await expect(svc.fulfillOrder(1, 101, 10)).rejects.toMatchObject({ statusCode: 404 });

      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.__tx.order.findFirst.mockResolvedValueOnce({ id: 101, status: 'DRAFT' });
      await expect(svc.fulfillOrder(1, 101, 10)).rejects.toMatchObject({ statusCode: 409 });

      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.__tx.order.findUniqueOrThrow.mockResolvedValueOnce({
        id: 101,
        orderNumber: 'ORD-101',
        status: 'FULFILLED',
        fulfilledAt: new Date(),
        items: [{ stockItemId: 1, quantity: 2 }],
      });
      const fulfilled = await svc.fulfillOrder(1, 101, 10);
      expect(fulfilled.status).toBe('FULFILLED');
    });

    it('enforces US15 WAREHOUSE_STAFF same-day/creator rules and restocks FULFILLED cancellations', async () => {
      const prisma = createOrderMockPrisma();
      const addSpy = jest.spyOn(StockLedgerService, 'atomicAdd').mockResolvedValue([{ id: 501 }] as any);
      const svc = new OrderService(prisma);

      const yesterday = new Date(Date.now() - 36 * 3600 * 1000);
      const now = new Date();

      // Missing order -> 404
      prisma.__tx.order.findFirst.mockResolvedValueOnce(null);
      await expect(svc.cancelOrder(1, 20, 101, { cancelReason: 'Khách đổi ý' }, 'WAREHOUSE_STAFF')).rejects.toMatchObject({
        statusCode: 404,
      });

      // Staff cancelling yesterday's order -> 403
      prisma.__tx.order.findFirst.mockResolvedValueOnce({
        id: 101,
        status: 'FULFILLED',
        createdAt: yesterday,
        createdById: 20,
        items: [],
      });
      await expect(svc.cancelOrder(1, 20, 101, { cancelReason: 'Khách đổi ý' }, 'WAREHOUSE_STAFF')).rejects.toMatchObject({
        statusCode: 403,
      });

      // Staff cancelling another user's same-day order -> 403
      prisma.__tx.order.findFirst.mockResolvedValueOnce({
        id: 101,
        status: 'FULFILLED',
        createdAt: now,
        createdById: 99,
        items: [],
      });
      await expect(svc.cancelOrder(1, 20, 101, { cancelReason: 'Khách đổi ý' }, 'WAREHOUSE_STAFF')).rejects.toMatchObject({
        statusCode: 403,
      });

      // Already CANCELED -> 409
      prisma.__tx.order.findFirst.mockResolvedValueOnce({
        id: 101,
        status: 'CANCELED',
        createdAt: now,
        createdById: 20,
        items: [],
      });
      await expect(svc.cancelOrder(1, 20, 101, { cancelReason: 'Khách đổi ý' }, 'SHOP_OWNER')).rejects.toMatchObject({
        statusCode: 409,
      });

      // FULFILLED order cancelled by SHOP_OWNER -> restocks remaining non-returned quantity
      prisma.__tx.order.findFirst.mockResolvedValueOnce({
        id: 101,
        orderNumber: 'ORD-101',
        status: 'FULFILLED',
        createdAt: yesterday,
        createdById: 20,
        items: [{ stockItemId: 1, quantity: 5, returnedQuantity: 2 }],
      });
      prisma.__tx.order.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.__tx.order.findUniqueOrThrow.mockResolvedValueOnce({
        id: 101,
        orderNumber: 'ORD-101',
        status: 'CANCELED',
        items: [{ stockItemId: 1, quantity: 5, returnedQuantity: 2 }],
      });

      const canceled = await svc.cancelOrder(1, 1, 101, { cancelReason: 'Hủy đơn hoàn kho' }, 'SHOP_OWNER');
      expect(canceled.status).toBe('CANCELED');
      expect(addSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ referenceType: 'ORDER_CANCEL' }),
        'ORDER_CANCEL_RESTOCK',
        [{ stockItemId: 1, quantity: 3 }]
      );
    });
  });

  describe('listOrders, getOrderById, and OrderController', () => {
    it('computes KPIs, search modes (return, cancel, amount), date filters, and staff visibility in listOrders & getOrderById', async () => {
      const prisma = createOrderMockPrisma();
      const svc = new OrderService(prisma);

      prisma.order.findMany.mockResolvedValue([
        {
          id: 1,
          orderNumber: 'ORD-1',
          status: 'FULFILLED',
          totalAmount: new Prisma.Decimal(200_000),
          createdAt: new Date(),
          createdById: 20,
          items: [{ quantity: 4, returnedQuantity: 1, refundedAmount: new Prisma.Decimal(50_000) }],
          returns: [{ status: 'COMPLETED', totalRefundAmount: new Prisma.Decimal(50_000) }],
          payments: [{ method: 'CASH', status: 'PAID', amount: new Prisma.Decimal(200_000) }],
        },
      ]);
      prisma.order.count.mockResolvedValue(1);
      prisma.order.aggregate.mockResolvedValue({ _sum: { totalAmount: new Prisma.Decimal(200_000) } });
      prisma.orderItem.aggregate.mockResolvedValue({ _sum: { quantity: 4, returnedQuantity: 1 } });
      prisma.payment.groupBy.mockResolvedValue([
        { method: 'CASH', _count: { _all: 1 }, _sum: { amount: new Prisma.Decimal(120_000) } },
        { method: 'PAYOS', _count: { _all: 1 }, _sum: { amount: new Prisma.Decimal(80_000) } },
      ]);
      prisma.order.groupBy.mockResolvedValue([
        { status: 'FULFILLED', _count: { _all: 1 }, _sum: { totalAmount: new Prisma.Decimal(200_000) } },
        { status: 'CONFIRMED', _count: { _all: 1 }, _sum: { totalAmount: new Prisma.Decimal(50_000) } },
        { status: 'DRAFT', _count: { _all: 1 }, _sum: { totalAmount: new Prisma.Decimal(30_000) } },
      ]);
      prisma.returnOrder.aggregate.mockResolvedValue({ _sum: { totalRefundAmount: new Prisma.Decimal(50_000) } });

      // 1. Numeric/text search + date range + staff scoping
      const listRes = await svc.listOrders(
        1,
        'FULFILLED',
        { search: '200000', from: '2026-12-01', to: '2026-12-06', sort: 'totalAmount', order: 'asc' },
        'WAREHOUSE_STAFF',
        20
      );
      expect(listRes.metrics.netRevenue).toBe(150_000);
      expect(listRes.items[0].netAmount).toBe(150_000);

      // 2. Pure return search & pure cancel search
      await svc.listOrders(1, 'ALL', { search: 'trả hàng' }, 'SHOP_OWNER', 1);
      await svc.listOrders(1, 'ALL', { search: 'đã hủy' }, 'SHOP_OWNER', 1);

      // 3. getOrderById: missing (404), staff blocked on old other-creator order (404), happy path
      prisma.order.findFirst.mockResolvedValueOnce(null);
      await expect(svc.getOrderById(1, 999, 'SHOP_OWNER', 1)).rejects.toMatchObject({ statusCode: 404 });

      prisma.order.findFirst.mockResolvedValueOnce({
        id: 2,
        createdAt: new Date(Date.now() - 48 * 3600 * 1000),
        createdById: 99,
        totalAmount: new Prisma.Decimal(100_000),
        items: [],
        returns: [],
      });
      await expect(svc.getOrderById(1, 2, 'WAREHOUSE_STAFF', 20)).rejects.toMatchObject({ statusCode: 404 });

      prisma.order.findFirst.mockResolvedValueOnce({
        id: 3,
        createdAt: new Date(),
        createdById: 20,
        totalAmount: new Prisma.Decimal(100_000),
        items: [{ quantity: 2, returnedQuantity: 0, refundedAmount: new Prisma.Decimal(0) }],
        returns: [],
      });
      const detail = await svc.getOrderById(1, 3, 'WAREHOUSE_STAFF', 20);
      expect(detail.netAmount).toBe(100_000);
    });

    it('exercises OrderController endpoints and error forwarding', async () => {
      jest.spyOn(OrderService.prototype, 'listOrders').mockResolvedValue({
        items: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 1 },
        metrics: {} as any,
        timeframeCounts: { all: 0, today: 0, threeDays: 0, sevenDays: 0, thirtyDays: 0 },
      });
      jest.spyOn(OrderService.prototype, 'getOrderById').mockResolvedValue({ id: 1 } as any);
      jest.spyOn(OrderService.prototype, 'createDraftOrder').mockResolvedValue({ id: 1 } as any);
      jest.spyOn(OrderService.prototype, 'confirmOrder').mockResolvedValue({ id: 1 } as any);
      jest.spyOn(OrderService.prototype, 'fulfillOrder').mockResolvedValue({ id: 1 } as any);
      jest.spyOn(OrderService.prototype, 'cancelOrder').mockResolvedValue({ id: 1 } as any);

      const controller = new OrderController();
      const makeRes = () => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        return res;
      };
      const req: any = {
        user: { userId: 1, storeId: 1, role: 'SHOP_OWNER' },
        params: { id: '1' },
        query: { status: 'ALL' },
        body: { cancelReason: 'Test' },
      };
      const next = jest.fn();

      await controller.list(req, makeRes(), next);
      await controller.getById(req, makeRes(), next);
      await controller.create(req, makeRes(), next);
      await controller.confirm(req, makeRes(), next);
      await controller.fulfill(req, makeRes(), next);
      await controller.cancel(req, makeRes(), next);
      expect(next).not.toHaveBeenCalled();

      const err = new Error('order_fail');
      jest.spyOn(OrderService.prototype, 'cancelOrder').mockRejectedValueOnce(err);
      await controller.cancel(req, makeRes(), next);
      expect(next).toHaveBeenCalledWith(err);
    });
  });
});
