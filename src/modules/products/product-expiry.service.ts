import crypto from 'crypto';
import { Prisma, PrismaClient, AlertSeverity } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { businessDateKeyToDate, toBusinessDateKey } from '../../common/utils/business-date';
import { DECISION_ENGINE_VERSION } from '../decision-engine/engine-defaults';
import { PushNotificationService } from '../../common/services/push-notification.service';
import { logger } from '../../common/logger';
import { readAlertLifecycle, type AlertLifecycleMeta } from '../alerts/alert.service';

const EXPIRY_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const READ_SYNC_THROTTLE_MS = 15_000;

export type ExpiryStage = 'WARNING_5D' | 'CRITICAL_3D';

export interface ExpiryEvaluation {
  shouldAlert: boolean;
  daysToExpiry: number;
  severity?: AlertSeverity;
  stage?: ExpiryStage;
  riskScore?: number;
}

type DbLike = Prisma.TransactionClient | PrismaClient;

const lastReadSyncByStore = new Map<number, number>();

function settingKeyForStore(storeId: number): string {
  return `product_expiry_dates_store_${storeId}`;
}

function formatDateVN(dateKey: string): string {
  const [y, m, d] = dateKey.split('-');
  return y && m && d ? `${d}/${m}/${y}` : dateKey;
}

function withLifecycle(
  reasonJson: Record<string, unknown>,
  lifecycle: AlertLifecycleMeta
): Prisma.InputJsonValue {
  return { ...reasonJson, lifecycle } as unknown as Prisma.InputJsonValue;
}

export class ProductExpiryService {
  public static computeExpiryFingerprint(storeId: number, stockItemId: number): string {
    return crypto.createHash('sha256').update(`${storeId}|${stockItemId}|EXPIRY`).digest('hex');
  }

  public static normalizeExpiryDate(raw: string | null | undefined): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!EXPIRY_DATE_REGEX.test(trimmed)) return null;
    return trimmed;
  }

  public static calculateDaysToExpiry(expiryDate: string, now: Date = new Date()): number {
    const todayKey = toBusinessDateKey(now);
    const todayMs = businessDateKeyToDate(todayKey).getTime();
    const expiryMs = businessDateKeyToDate(expiryDate).getTime();
    return Math.round((expiryMs - todayMs) / DAY_MS);
  }

  /**
   * Pure deterministic evaluation matching business rules:
   * - Remaining > 5 days (or out of stock): no alert.
   * - Remaining 4..5 days: WARNING ("độ rủi ro / cảnh báo"), notified once.
   * - Remaining <= 3 days (including 0 or expired < 0): CRITICAL ("nghiêm trọng"), notified once on escalation.
   */
  public static evaluateExpiry(
    expiryDate: string | null | undefined,
    availableStock: number,
    now: Date = new Date()
  ): ExpiryEvaluation {
    if (!expiryDate || !EXPIRY_DATE_REGEX.test(expiryDate)) {
      return { shouldAlert: false, daysToExpiry: Number.POSITIVE_INFINITY };
    }

    const daysToExpiry = this.calculateDaysToExpiry(expiryDate, now);
    if (availableStock <= 0 || daysToExpiry > 5) {
      return { shouldAlert: false, daysToExpiry };
    }

    if (daysToExpiry <= 3) {
      const riskScore =
        daysToExpiry < 0
          ? 100
          : daysToExpiry === 0
          ? 98
          : daysToExpiry === 1
          ? 95
          : daysToExpiry === 2
          ? 90
          : 85;
      return {
        shouldAlert: true,
        daysToExpiry,
        severity: 'CRITICAL',
        stage: 'CRITICAL_3D',
        riskScore,
      };
    }

    // 4 <= daysToExpiry <= 5
    const riskScore = daysToExpiry === 4 ? 72 : 65;
    return {
      shouldAlert: true,
      daysToExpiry,
      severity: 'WARNING',
      stage: 'WARNING_5D',
      riskScore,
    };
  }

  public static async getStoreExpiryMap(
    storeId: number,
    db: DbLike = defaultPrisma
  ): Promise<Record<string, string>> {
    const settingDelegate = (db as any)?.systemSetting;
    if (!settingDelegate?.findUnique) {
      return {};
    }

    const row = await settingDelegate.findUnique({
      where: { key: settingKeyForStore(storeId) },
    });

    if (!row || !row.valueJson || typeof row.valueJson !== 'object' || Array.isArray(row.valueJson)) {
      return {};
    }

    const clean: Record<string, string> = {};
    for (const [productId, dateVal] of Object.entries(row.valueJson as Record<string, unknown>)) {
      if (typeof dateVal === 'string' && EXPIRY_DATE_REGEX.test(dateVal)) {
        clean[productId] = dateVal;
      }
    }
    return clean;
  }

  public static async setProductExpiry(
    storeId: number,
    productId: number,
    expiryDate: string | null | undefined,
    db: DbLike = defaultPrisma
  ): Promise<string | null | undefined> {
    const normalized = this.normalizeExpiryDate(expiryDate);
    if (normalized === undefined) {
      return undefined;
    }

    const settingDelegate = (db as any)?.systemSetting;
    if (!settingDelegate?.upsert) {
      return normalized;
    }

    const current = await this.getStoreExpiryMap(storeId, db);
    const key = String(productId);

    if (normalized === null) {
      if (!(key in current)) {
        return null;
      }
      delete current[key];
    } else {
      current[key] = normalized;
    }

    const settingKey = settingKeyForStore(storeId);
    await settingDelegate.upsert({
      where: { key: settingKey },
      create: {
        key: settingKey,
        valueJson: current as unknown as Prisma.InputJsonValue,
        description: `Product expiry dates (YYYY-MM-DD) for store ${storeId}`,
      },
      update: {
        valueJson: current as unknown as Prisma.InputJsonValue,
      },
    });
    lastReadSyncByStore.delete(storeId);

    return normalized;
  }

  /**
   * Evaluates all products with configured expiry dates in the store (plus resolves any stale
   * open expiry alerts whose product was cleared, sold out, or extended > 5 days).
   */
  public static async syncStoreExpiryAlerts(
    storeId: number,
    options: { prisma?: PrismaClient; force?: boolean; now?: Date } = {}
  ): Promise<void> {
    const db = options.prisma ?? defaultPrisma;
    if (
      !(db as any)?.systemSetting?.findUnique ||
      !(db as any)?.product?.findMany ||
      !(db as any)?.alert?.findMany
    ) {
      return;
    }

    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    if (!options.force) {
      const last = lastReadSyncByStore.get(storeId) ?? 0;
      if (nowMs - last < READ_SYNC_THROTTLE_MS) {
        return;
      }
    }
    lastReadSyncByStore.set(storeId, nowMs);

    try {
      const expiryMap = await this.getStoreExpiryMap(storeId, db);
      const trackedProductIds = Object.keys(expiryMap)
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0);

      const products =
        trackedProductIds.length > 0
          ? await db.product.findMany({
              where: { storeId, id: { in: trackedProductIds } },
              include: {
                stockItems: {
                  include: { balances: true },
                },
              },
            })
          : [];

      const activeFingerprints = new Set<string>();

      for (const product of products) {
        const expiryDate = expiryMap[String(product.id)];
        if (!expiryDate) continue;

        for (const stockItem of product.stockItems) {
          const availableStock = stockItem.balances.reduce(
            (sum, b) => sum + Math.max(0, b.quantity - b.reservedQuantity),
            0
          );

          const isItemActive = product.isActive && stockItem.isActive;
          const evalResult = isItemActive
            ? this.evaluateExpiry(expiryDate, availableStock, now)
            : { shouldAlert: false, daysToExpiry: 999 };

          if (!evalResult.shouldAlert || !evalResult.severity || !evalResult.stage) {
            continue;
          }

          const fingerprint = this.computeExpiryFingerprint(storeId, stockItem.id);
          activeFingerprints.add(fingerprint);

          const fmtVN = formatDateVN(expiryDate);
          const days = evalResult.daysToExpiry;
          const sku = stockItem.sku;
          const pName = stockItem.name || product.name;

          let title: string;
          let message: string;
          if (days < 0) {
            title = `Đã quá hạn sử dụng: ${pName} (${sku})`;
            message = `Sản phẩm ${sku} (HSD: ${fmtVN}) đã quá hạn ${Math.abs(days)} ngày, còn tồn ${availableStock} đơn vị trong kho. Cần thu hồi và xuất hủy ngay.`;
          } else if (days === 0) {
            title = `Hết hạn sử dụng hôm nay: ${pName} (${sku})`;
            message = `Sản phẩm ${sku} hết hạn sử dụng ngay hôm nay (${fmtVN}), còn tồn ${availableStock} đơn vị trong kho. Cần kiểm tra và xử lý khẩn cấp.`;
          } else if (days <= 3) {
            title = `Cận hạn khẩn cấp (${days} ngày): ${pName} (${sku})`;
            message = `Sản phẩm ${sku} chỉ còn ${days} ngày nữa là hết hạn sử dụng (${fmtVN}), tồn khả dụng ${availableStock} đơn vị. Cần xả hàng hoặc xử lý ngay.`;
          } else {
            title = `Sắp hết hạn (${days} ngày): ${pName} (${sku})`;
            message = `Sản phẩm ${sku} còn ${days} ngày nữa đến hạn sử dụng (${fmtVN}), tồn khả dụng ${availableStock} đơn vị. Cần theo dõi và ưu tiên đẩy bán.`;
          }

          const reasonPayload: Record<string, unknown> = {
            alertSubType: 'EXPIRY',
            expiryStage: evalResult.stage,
            expiryDate,
            daysToExpiry: days,
            availableStock,
            calculatedAt: now.toISOString(),
            engineVersion: DECISION_ENGINE_VERSION,
          };

          const existing = await db.alert.findUnique({
            where: { storeId_fingerprint: { storeId, fingerprint } },
          });

          if (!existing) {
            const created = await db.alert.create({
              data: {
                storeId,
                stockItemId: stockItem.id,
                type: 'DEAD_STOCK',
                severity: evalResult.severity,
                status: 'OPEN',
                riskScore: new Prisma.Decimal(evalResult.riskScore ?? 65),
                confidence: new Prisma.Decimal(100),
                title,
                message,
                reasonJson: reasonPayload as Prisma.InputJsonValue,
                fingerprint,
                engineVersion: DECISION_ENGINE_VERSION,
                openedAt: now,
              },
            });
            await this.notifyExpiryAlert(db, storeId, created.id, title, message);
            continue;
          }

          const prevReason =
            existing.reasonJson && typeof existing.reasonJson === 'object' && !Array.isArray(existing.reasonJson)
              ? (existing.reasonJson as Record<string, unknown>)
              : {};
          const prevStage = prevReason.expiryStage as string | undefined;
          const prevExpiryDate = prevReason.expiryDate as string | undefined;
          const prevLifecycle = readAlertLifecycle(existing.reasonJson);

          const escalatedToCritical =
            evalResult.stage === 'CRITICAL_3D' && prevStage !== 'CRITICAL_3D';
          const expiryDateChanged = prevExpiryDate !== expiryDate;
          const reopenedFromEngineClear =
            existing.status === 'RESOLVED' && prevLifecycle.resolvedBy !== 'USER';

          const shouldNotifyNewStage =
            escalatedToCritical || expiryDateChanged || reopenedFromEngineClear;

          if (!shouldNotifyNewStage && existing.status === 'RESOLVED' && prevLifecycle.resolvedBy === 'USER') {
            // User manually resolved this stage (e.g. acknowledged 5-day warning); stay quiet until
            // it escalates to <= 3 days (CRITICAL_3D) or the expiry date is changed.
            continue;
          }

          const shouldResetOpen = shouldNotifyNewStage && existing.status !== 'OPEN';
          const nextLifecycle: AlertLifecycleMeta = shouldNotifyNewStage ? {} : prevLifecycle;

          await db.alert.update({
            where: { id: existing.id },
            data: {
              severity: evalResult.severity,
              riskScore: new Prisma.Decimal(evalResult.riskScore ?? 65),
              confidence: new Prisma.Decimal(100),
              title,
              message,
              reasonJson: withLifecycle(reasonPayload, nextLifecycle),
              engineVersion: DECISION_ENGINE_VERSION,
              ...(shouldResetOpen || (shouldNotifyNewStage && escalatedToCritical)
                ? { status: 'OPEN', openedAt: now, resolvedAt: null }
                : {}),
            },
          });

          if (shouldNotifyNewStage) {
            await this.notifyExpiryAlert(db, storeId, existing.id, title, message);
          }
        }
      }

      // Auto-resolve any open/acknowledged EXPIRY alerts that are no longer active
      const openCandidates = await db.alert.findMany({
        where: {
          storeId,
          type: 'DEAD_STOCK',
          status: { in: ['OPEN', 'ACKNOWLEDGED'] },
        },
        select: { id: true, fingerprint: true, reasonJson: true },
      });

      const staleIds: number[] = [];
      for (const candidate of openCandidates) {
        const r =
          candidate.reasonJson && typeof candidate.reasonJson === 'object' && !Array.isArray(candidate.reasonJson)
            ? (candidate.reasonJson as Record<string, unknown>)
            : null;
        if (r?.alertSubType === 'EXPIRY' && !activeFingerprints.has(candidate.fingerprint)) {
          staleIds.push(candidate.id);
        }
      }

      if (staleIds.length > 0) {
        for (const alertId of staleIds) {
          const found = openCandidates.find((c) => c.id === alertId);
          const r =
            found?.reasonJson && typeof found.reasonJson === 'object' && !Array.isArray(found.reasonJson)
              ? (found.reasonJson as Record<string, unknown>)
              : {};
          await db.alert.update({
            where: { id: alertId },
            data: {
              status: 'RESOLVED',
              resolvedAt: now,
              reasonJson: withLifecycle(r, {
                ...readAlertLifecycle(found?.reasonJson),
                resolvedBy: 'ENGINE',
              }),
            },
          });
        }
      }
    } catch (error) {
      logger.warn('sync_store_expiry_alerts_failed', { storeId, error });
    }
  }

  private static async notifyExpiryAlert(
    db: PrismaClient,
    storeId: number,
    alertId: number,
    title: string,
    message: string
  ): Promise<void> {
    try {
      const storeUsers = await db.user.findMany({
        where: {
          storeId,
          isActive: true,
          role: { in: ['SHOP_OWNER', 'WAREHOUSE_STAFF'] },
        },
        select: { id: true },
      });
      if (storeUsers.length > 0) {
        await db.notification.createMany({
          data: storeUsers.map((u) => ({
            storeId,
            userId: u.id,
            type: 'alert',
            title,
            message,
            entityType: 'ALERT',
            entityId: String(alertId),
            isRead: false,
          })),
        });
      }

      if (process.env.NODE_ENV !== 'test') {
        PushNotificationService.getInstance(db)
          .sendToOwners(storeId, {
            title,
            body: message,
            priority: 'high',
            sound: 'default',
            data: { type: 'STOCK_ALERT', alertType: 'EXPIRY', alertId },
          })
          .catch(() => {});
      }
    } catch (err) {
      logger.warn('expiry_alert_notification_failed', { storeId, alertId, err });
    }
  }
}
