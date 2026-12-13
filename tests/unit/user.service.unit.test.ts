import { UserService } from '../../src/modules/users/user.service';
import { prisma } from '../../src/config/db';

jest.mock('../../src/config/db', () => ({
  prisma: {
    user: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    order: {
      groupBy: jest.fn(),
    },
    returnOrder: {
      findMany: jest.fn(),
    },
  },
}));

describe('UserService.listStoreUsers — Net Sales After Returns', () => {
  let service: UserService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new UserService();
  });

  it('subtracts COMPLETED ReturnOrder refunds from original order creator sales', async () => {
    (prisma.user.findMany as jest.Mock).mockResolvedValue([
      {
        id: 47,
        email: 'hieunu333@gmail.com',
        fullName: 'trần minh hiếu',
        role: 'SHOP_OWNER',
        isActive: true,
        createdAt: new Date('2026-12-13T03:00:00.000Z'),
      },
      {
        id: 48,
        email: 'nv@stockpilot.vn',
        fullName: 'Trần Thu Ngân',
        role: 'WAREHOUSE_STAFF',
        isActive: true,
        createdAt: new Date('2026-12-13T03:10:00.000Z'),
      },
    ]);
    (prisma.user.count as jest.Mock).mockResolvedValue(2);

    (prisma.order.groupBy as jest.Mock).mockResolvedValue([
      { createdById: 47, _count: { id: 1 }, _sum: { totalAmount: 456000 } },
      { createdById: 48, _count: { id: 2 }, _sum: { totalAmount: 200000 } },
    ]);

    // Case 1: Owner (47) has 1 partial return (-12,000) -> 444,000
    // Case 2: Staff (48) has two returns processed by anyone totaling (-50,000) -> 150,000
    (prisma.returnOrder.findMany as jest.Mock).mockResolvedValue([
      { totalRefundAmount: 12000, order: { createdById: 47 } },
      { totalRefundAmount: 30000, order: { createdById: 48 } },
      { totalRefundAmount: 20000, order: { createdById: 48 } },
    ]);

    const res = await service.listStoreUsers(10, { page: 1, limit: 50 });

    expect(prisma.returnOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          storeId: 10,
          status: 'COMPLETED',
          order: expect.objectContaining({
            storeId: 10,
            createdById: { in: [47, 48] },
            status: { in: ['CONFIRMED', 'FULFILLED'] },
          }),
        }),
      })
    );

    expect(res.items[0]).toMatchObject({
      id: 47,
      completedOrdersCount: 1,
      totalAmountPaid: 444000,
    });
    expect(res.items[1]).toMatchObject({
      id: 48,
      completedOrdersCount: 2,
      totalAmountPaid: 150000,
    });
  });

  it('clamps net sales to 0 if refunded amount exceeds gross totalAmount', async () => {
    (prisma.user.findMany as jest.Mock).mockResolvedValue([
      {
        id: 5,
        email: 'staff@stockpilot.vn',
        fullName: 'Nhân viên A',
        role: 'WAREHOUSE_STAFF',
        isActive: true,
        createdAt: new Date(),
      },
    ]);
    (prisma.user.count as jest.Mock).mockResolvedValue(1);
    (prisma.order.groupBy as jest.Mock).mockResolvedValue([
      { createdById: 5, _count: { id: 1 }, _sum: { totalAmount: 50000 } },
    ]);
    (prisma.returnOrder.findMany as jest.Mock).mockResolvedValue([
      { totalRefundAmount: 60000, order: { createdById: 5 } },
    ]);

    const res = await service.listStoreUsers(1, {});
    expect(res.items[0].totalAmountPaid).toBe(0);
  });
});
