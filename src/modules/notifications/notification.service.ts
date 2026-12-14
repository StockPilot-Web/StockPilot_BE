import { Prisma, PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { NotFoundError } from '../../common/errors/app-error';
import { logger } from '../../common/logger';
import { NotificationListQuery } from './notification.schema';
import { validPendingRecommendationWhere } from '../pricing/pending-recommendation';

export interface NotificationViewerOptions {
  /** D9: pricing recommendation notifications are owner-only. Defaults to true for backward compatibility. */
  includePricing?: boolean;
}

function getVietnamStartOfToday(now: Date = new Date()): Date {
  const vnNow = new Date(now.getTime() + 7 * 3600000);
  return new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate(), -7, 0, 0, 0));
}

const SYNC_THROTTLE_MS = 30_000;
const lastSyncByViewer = new Map<string, number>();

export class NotificationService {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  async syncRealNotifications(storeId: number, userId: number, options: NotificationViewerOptions = {}) {
    const includePricing = options.includePricing !== false;
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    try {
      // 1. Đồng bộ cảnh báo rủi ro thực tế (Alerts) — ẩn PRICE_ANOMALY với nhân viên không có quyền xem giá vốn (D9)
      const activeAlerts = await this.prisma.alert.findMany({
        where: {
          storeId,
          status: 'OPEN',
          ...(includePricing ? {} : { type: { not: 'PRICE_ANOMALY' } }),
        },
        orderBy: { riskScore: 'desc' },
        take: 8,
        include: { stockItem: { include: { product: true } } },
      });

      for (const alert of activeAlerts) {
        const existing = await this.prisma.notification.findFirst({
          where: { storeId, userId, entityType: 'ALERT', entityId: String(alert.id) },
        });

        if (!existing) {
          await this.prisma.notification.create({
            data: {
              storeId,
              userId,
              type: 'alert',
              title: alert.title,
              message: alert.message,
              entityType: 'ALERT',
              entityId: String(alert.id),
              isRead: false,
              createdAt: alert.openedAt || alert.createdAt,
            },
          });
        }
      }

      // 2. Đồng bộ đề xuất giá AI thực tế (Pricing Recommendations) - chỉ dành cho Chủ cửa hàng (D9)
      const pendingPricing = includePricing
        ? await this.prisma.pricingRecommendation.findMany({
            where: validPendingRecommendationWhere(storeId),
            orderBy: { id: 'asc' },
            take: 4,
            include: { stockItem: { include: { product: true } } },
          })
        : [];

      for (const rec of pendingPricing) {
        const existing = await this.prisma.notification.findFirst({
          where: { storeId, userId, entityType: 'PRICING', entityId: String(rec.id) },
        });

        if (!existing) {
          const prodName = rec.stockItem?.product?.name || `Sản phẩm SP${rec.stockItemId}`;
          const currentFmt = Number(rec.currentPrice).toLocaleString('vi-VN') + ' đ';
          const recFmt = Number(rec.recommendedPrice).toLocaleString('vi-VN') + ' đ';
          const actionText = rec.action === 'INCREASE' ? 'Đề xuất tăng giá' : rec.action === 'DECREASE' ? 'Đề xuất giảm giá' : 'Gợi ý giá mới';

          await this.prisma.notification.create({
            data: {
              storeId,
              userId,
              type: 'pricing',
              title: `${actionText}: ${prodName}`,
              message: `AI đề xuất điều chỉnh giá từ ${currentFmt} lên ${recFmt} để bảo toàn biên lợi nhuận mục tiêu.`,
              entityType: 'PRICING',
              entityId: String(rec.id),
              isRead: false,
              createdAt: rec.createdAt,
            },
          });
        }
      }

      // 3. Đồng bộ hóa đơn bán lẻ gần đây (Orders — chỉ đồng bộ đơn đã xác nhận/hoàn tất, bỏ qua DRAFT chưa thanh toán và CANCELED)
      // Nhân viên kho chỉ nhận thông báo đơn trong ca trực hôm nay (giờ VN) hoặc đơn do chính mình tạo.
      const startOfToday = getVietnamStartOfToday();
      const recentOrders = await this.prisma.order.findMany({
        where: {
          storeId,
          status: { in: ['CONFIRMED', 'FULFILLED'] },
          ...(includePricing
            ? {}
            : {
                OR: [
                  { createdAt: { gte: startOfToday } },
                  { createdById: userId },
                ],
              }),
        },
        orderBy: { createdAt: 'desc' },
        take: 4,
      });

      for (const order of recentOrders) {
        const existing = await this.prisma.notification.findFirst({
          where: { storeId, userId, entityType: 'ORDER', entityId: String(order.id) },
        });

        if (!existing) {
          const totalFmt = Number(order.totalAmount).toLocaleString('vi-VN') + ' đ';
          await this.prisma.notification.create({
            data: {
              storeId,
              userId,
              type: 'order',
              title: `Đơn hàng mới: ${order.orderNumber}`,
              message: `Hóa đơn bán lẻ trị giá ${totalFmt} đã được thanh toán thành công lúc ${new Date(order.createdAt).toLocaleTimeString('vi-VN')}.`,
              entityType: 'ORDER',
              entityId: String(order.id),
              isRead: false,
              createdAt: order.createdAt,
            },
          });
        }
      }

      // 4. Thông báo đồng bộ hệ thống thực tế
      const sysSync = await this.prisma.notification.findFirst({
        where: { storeId, userId, entityType: 'SYSTEM' },
      });
      if (!sysSync) {
        await this.prisma.notification.create({
          data: {
            storeId,
            userId,
            type: 'system',
            title: 'Hệ thống đồng bộ thành công',
            message: 'Dữ liệu tồn kho và số liệu kinh doanh đã được đồng bộ với máy chủ.',
            entityType: 'SYSTEM',
            entityId: 'sync-ready',
            isRead: true,
            createdAt: new Date(Date.now() - 30 * 60 * 1000),
          },
        });
      }
    } catch (err) {
      logger.error('sync_real_notifications_failed', { storeId, userId, error: err });
    }
  }

  async list(storeId: number, userId: number, query: NotificationListQuery, options: NotificationViewerOptions = {}) {
    const includePricing = options.includePricing !== false;

    // Tự động đồng bộ các sự kiện thực tế trong kho và cửa hàng (bỏ qua khi test, throttle 30s/user tránh ghi DB dày đặc khi polling)
    if (process.env.NODE_ENV !== 'test') {
      const syncKey = `${storeId}:${userId}:${includePricing ? 1 : 0}`;
      const nowMs = Date.now();
      const lastSync = lastSyncByViewer.get(syncKey) || 0;
      if (nowMs - lastSync >= SYNC_THROTTLE_MS) {
        lastSyncByViewer.set(syncKey, nowMs);
        await this.syncRealNotifications(storeId, userId, { includePricing });
      }
    }

    const page = query.page || 1;
    const limit = query.limit || 20;
    const validPricingIds = includePricing && this.prisma.pricingRecommendation?.findMany
      ? (await this.prisma.pricingRecommendation.findMany({
          where: validPendingRecommendationWhere(storeId),
          select: { id: true },
        })).map((recommendation) => String(recommendation.id))
      : null;
    const hiddenPriceAnomalyAlertIds =
      !includePricing && this.prisma.alert?.findMany
        ? (
            (await this.prisma.alert.findMany({
              where: { storeId, type: 'PRICE_ANOMALY' },
              select: { id: true },
            })) || []
          ).map((alert) => String(alert.id))
        : [];

    let restrictedOrderIds: string[] = [];
    if (!includePricing && this.prisma.notification?.findMany && this.prisma.order?.findMany) {
      const userOrderNotifs =
        (await this.prisma.notification.findMany({
          where: { storeId, userId, entityType: 'ORDER' },
          select: { entityId: true },
        })) || [];
      const candidateOrderIds = userOrderNotifs
        .map((n) => Number(n.entityId))
        .filter((id) => Number.isInteger(id) && id > 0);
      if (candidateOrderIds.length > 0) {
        const startOfToday = getVietnamStartOfToday();
        const forbiddenOrders =
          (await this.prisma.order.findMany({
            where: {
              storeId,
              id: { in: candidateOrderIds },
              createdAt: { lt: startOfToday },
              OR: [{ createdById: null }, { createdById: { not: userId } }],
            },
            select: { id: true },
          })) || [];
        restrictedOrderIds = forbiddenOrders.map((o) => String(o.id));
      }
    }

    const notClauses: Prisma.NotificationWhereInput[] = [];
    if (hiddenPriceAnomalyAlertIds.length > 0) {
      notClauses.push({ entityType: 'ALERT', entityId: { in: hiddenPriceAnomalyAlertIds } });
    }
    if (restrictedOrderIds.length > 0) {
      notClauses.push({ entityType: 'ORDER', entityId: { in: restrictedOrderIds } });
    }

    const where: Prisma.NotificationWhereInput = {
      storeId,
      userId,
      ...(query.isRead !== undefined ? { isRead: query.isRead } : {}),
      ...(notClauses.length === 1
        ? { NOT: notClauses[0] }
        : notClauses.length > 1
        ? { AND: notClauses.map((clause) => ({ NOT: clause })) }
        : {}),
      // Pricing notifications remain visible only while their recommendation is actionable.
      ...(validPricingIds
        ? {
            OR: [
              { entityType: null },
              { entityType: { not: 'PRICING' } },
              { entityType: 'PRICING', entityId: { in: validPricingIds } },
            ],
          }
        : includePricing
        ? {}
        : { OR: [{ entityType: null }, { entityType: { not: 'PRICING' } }] }),
    };

    const [items, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.notification.count({ where }),
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async markRead(storeId: number, userId: number, id: number) {
    const notification = await this.prisma.notification.findFirst({
      where: { id, storeId, userId },
    });

    if (!notification) {
      throw new NotFoundError('Notification not found');
    }

    if (notification.isRead) {
      return notification;
    }

    const now = new Date();
    await this.prisma.notification.updateMany({
      where: { id, storeId, userId, isRead: false },
      data: {
        isRead: true,
        readAt: now,
      },
    });

    return this.prisma.notification.findFirstOrThrow({
      where: { id, storeId, userId },
    });
  }

  async markAllRead(storeId: number, userId: number) {
    const result = await this.prisma.notification.updateMany({
      where: {
        storeId,
        userId,
        isRead: false,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });

    return { updatedCount: result.count };
  }
}
