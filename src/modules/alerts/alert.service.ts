import crypto from 'crypto';
import { PrismaClient, Prisma, AlertType, AlertSeverity, AlertStatus, Role } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { ConflictError, ForbiddenError, NotFoundError } from '../../common/errors/app-error';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PushNotificationService } from '../../common/services/push-notification.service';
import { canViewFinancials } from '../../common/utils/role-access';
import { logger } from '../../common/logger';
import { classifyRisk } from '../decision-engine/risk-classification';
import type { OverstockDetail } from '../decision-engine/risk-evaluator';
import { ProductExpiryService } from '../products/product-expiry.service';

export interface AlertEvaluationInput {
  storeId: number;
  stockItemId: number;
  sku: string;
  productName: string;
  availableStock: number;
  reorderPoint: number;
  stockoutScore: number;
  stockoutSeverity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  overstockScore: number;
  overstockSeverity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  /** Score components; when present, the overstock alert names the actual cause. */
  overstockDetail?: OverstockDetail;
  isSlowMoving: boolean;
  isDeadStock: boolean;
  deadStockSeverity: 'NONE' | 'WARNING' | 'CRITICAL';
  daysSinceLastSale: number | null;
  confidenceScore: number;
  /** Additional engine evidence shown in the alert detail view. */
  historyDays?: number;
  dataStatus?: 'OK' | 'INSUFFICIENT_DATA';
  daysOfCover?: number | null;
  safetyStock?: number;
  confidenceLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
  calculatedAt?: string;
  engineVersion?: string;
  unusualDemand: {
    isAnomaly: boolean;
    type: 'NONE' | 'CRITICAL_SPIKE' | 'HIGH_SPIKE' | 'DEMAND_DROP' | 'NEW_DEMAND_SPIKE';
    zScore: number;
  };
  /** Store risk bands (engine config); defaults match DEFAULT_ENGINE_CONFIG. */
  lowRiskThreshold?: number;
  highRiskThreshold?: number;
  criticalRiskThreshold?: number;
  slowMovingDays?: number;
  deadStockDays?: number;
  priceAnomaly?: {
    isAnomaly: boolean;
    severity: 'WARNING' | 'CRITICAL' | null;
    markupPct: number | null;
    thresholdPrice: number | null;
    costPrice: number;
    sellingPrice: number;
    maxCostMarkupPct: number;
  };
}

/**
 * Human lifecycle metadata stored under `reasonJson.lifecycle`. The engine rewrites the rest of
 * reasonJson on every evaluation, so this key must be carried over explicitly.
 */
export interface AlertLifecycleMeta {
  acknowledgedById?: number | null;
  acknowledgedAt?: string;
  acknowledgementNote?: string | null;
  resolvedBy?: 'USER' | 'ENGINE';
  resolvedById?: number | null;
}

export interface AcknowledgeAlertOptions {
  note?: string;
  actorRole?: Role;
}

export function readAlertLifecycle(reasonJson: Prisma.JsonValue | null | undefined): AlertLifecycleMeta {
  if (reasonJson && typeof reasonJson === 'object' && !Array.isArray(reasonJson)) {
    const lifecycle = (reasonJson as Record<string, unknown>).lifecycle;
    if (lifecycle && typeof lifecycle === 'object' && !Array.isArray(lifecycle)) {
      return lifecycle as AlertLifecycleMeta;
    }
  }
  return {};
}

function withAlertLifecycle(reasonJson: Prisma.JsonValue | null | undefined, lifecycle: AlertLifecycleMeta): Prisma.InputJsonValue {
  const base =
    reasonJson && typeof reasonJson === 'object' && !Array.isArray(reasonJson)
      ? (reasonJson as Record<string, unknown>)
      : {};
  return { ...base, lifecycle } as unknown as Prisma.InputJsonValue;
}

/** States the real cause of an overstock alert (above the max level, excess coverage, falling demand). */
export function describeOverstock(sku: string, availableStock: number, detail?: OverstockDetail): string {
  if (!detail || detail.drivers.length === 0) {
    return `Sản phẩm ${sku} có mức tồn kho vượt ngưỡng an toàn so với tốc độ tiêu thụ hiện tại.`;
  }
  const parts: string[] = [];
  if (detail.drivers.includes('ABOVE_MAX_LEVEL')) {
    parts.push(`tồn khả dụng ${availableStock} vượt mức tối đa ${detail.maxStockLevel} (dư ${detail.unitsAboveMax})`);
  }
  if (detail.drivers.includes('EXCESS_COVERAGE') && detail.daysOfCover !== null) {
    parts.push(
      `đủ bán khoảng ${Math.round(detail.daysOfCover)} ngày, gấp ${detail.coverageMultiple} lần mục tiêu ${detail.targetCoverageDays} ngày ` +
        `(dư khoảng ${detail.unitsBeyondTargetCover} đơn vị)`
    );
  }
  if (detail.drivers.includes('FALLING_DEMAND')) {
    parts.push(`sức bán 7 ngày gần đây chỉ bằng ${Math.round(detail.trendRatio * 100)}% trung bình 30 ngày`);
  }
  return `Sản phẩm ${sku}: ${parts.join('; ')}.`;
}

/**
 * Maps days without a sale to the shared 0-100 alert risk scale.
 * Slow-moving starts at 50, dead stock at 75, and critical dead stock at 100.
 */
export function calculateSlowMovingRiskScore(
  daysSinceLastSale: number | null,
  slowMovingDays: number,
  deadStockDays: number
): number {
  if (daysSinceLastSale === null || daysSinceLastSale < slowMovingDays) return 0;
  if (daysSinceLastSale >= deadStockDays * 2) return 100;
  if (daysSinceLastSale >= deadStockDays) {
    return Math.min(100, Math.round(75 + ((daysSinceLastSale - deadStockDays) / deadStockDays) * 25));
  }
  const range = Math.max(1, deadStockDays - slowMovingDays);
  return Math.min(75, Math.round(50 + ((daysSinceLastSale - slowMovingDays) / range) * 25));
}

export class AlertService {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  public static computeFingerprint(storeId: number, stockItemId: number, type: AlertType): string {
    const raw = `${storeId}|${stockItemId}|${type}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  /**
   * Evaluates analysis result and syncs deduplicated Alert records.
   * Pass the caller's transaction client so alerts, notifications, recommendations, and the
   * decision snapshot of one recomputation commit atomically (see DecisionEngineService.recomputeSku).
   */
  async syncAlertsForSku(input: AlertEvaluationInput, db: Prisma.TransactionClient | PrismaClient = this.prisma): Promise<void> {
    const {
      storeId,
      stockItemId,
      sku,
      productName,
      availableStock,
      reorderPoint,
      stockoutScore,
      stockoutSeverity,
      overstockScore,
      overstockDetail,
      isSlowMoving,
      isDeadStock,
      deadStockSeverity,
      daysSinceLastSale,
      confidenceScore,
      historyDays,
      dataStatus,
      daysOfCover,
      safetyStock,
      confidenceLevel,
      calculatedAt,
      engineVersion = 'DECISION_ENGINE_V1',
      lowRiskThreshold = 25,
      unusualDemand,
      highRiskThreshold = 50,
      criticalRiskThreshold = 75,
      slowMovingDays = 60,
      deadStockDays = 90,
      priceAnomaly,
    } = input;

    // Same categories as the Decision Engine overview (see risk-classification.ts).
    const classification = classifyRisk({
      availableStock,
      reorderPoint,
      stockoutScore,
      overstockScore,
      isDeadStock,
      highRiskThreshold,
    });

    // Keep the evidence that produced the alert with the alert itself. This prevents the UI from
    // guessing from a stale or incomplete reasonJson and makes every score explainable to the user.
    const analysisEvidence = {
      availableStock,
      reorderPoint,
      stockoutScore,
      overstockScore,
      confidenceScore,
      ...(historyDays !== undefined ? { historyDays } : {}),
      ...(dataStatus !== undefined ? { dataStatus } : {}),
      ...(daysOfCover !== undefined ? { daysOfCover } : {}),
      ...(safetyStock !== undefined ? { safetyStock } : {}),
      ...(confidenceLevel !== undefined ? { confidenceLevel } : {}),
      ...(calculatedAt !== undefined ? { calculatedAt } : {}),
      engineVersion,
      lowRiskThreshold,
      highRiskThreshold,
      criticalRiskThreshold,
    };

    // 1. Determine active alert triggers
    // Priority: STOCKOUT supersedes LOW_STOCK (mutually exclusive)
    let stockoutTrigger: {
      type: AlertType;
      severity: AlertSeverity;
      riskScore: number;
      title: string;
      message: string;
      reasonJson: Record<string, unknown>;
    } | null = null;

    if (classification.outOfStock) {
      stockoutTrigger = {
        type: 'STOCKOUT',
        severity: 'CRITICAL',
        riskScore: 100,
        title: `Hết hàng: ${sku} (${productName})`,
        message: `Sản phẩm ${sku} hiện có sẵn 0 sản phẩm trong kho. Cần nhập hàng khẩn cấp.`,
        reasonJson: { ...analysisEvidence, stockoutScore: 100 },
      };
    } else if (classification.stockoutRisk) {
      const sev: AlertSeverity =
        stockoutSeverity === 'CRITICAL' ? 'CRITICAL' : stockoutSeverity === 'HIGH' ? 'WARNING' : 'INFO';
      stockoutTrigger = {
        type: 'LOW_STOCK',
        severity: sev,
        riskScore: stockoutScore,
        title: `Cảnh báo tồn kho thấp: ${sku}`,
        message: `Sản phẩm ${sku} chỉ còn ${availableStock} đơn vị khả dụng, dưới điểm đặt hàng ${reorderPoint}.`,
        reasonJson: analysisEvidence,
      };
    }

    // Overstock / Deadstock Trigger
    let overstockTrigger: {
      type: AlertType;
      severity: AlertSeverity;
      riskScore: number;
      title: string;
      message: string;
      reasonJson: Record<string, unknown>;
    } | null = null;

    if (isDeadStock) {
      const sev: AlertSeverity = deadStockSeverity === 'CRITICAL' ? 'CRITICAL' : 'WARNING';
      const deadStockRiskScore = Math.max(
        overstockScore,
        calculateSlowMovingRiskScore(daysSinceLastSale, slowMovingDays, deadStockDays)
      );
      overstockTrigger = {
        type: 'DEAD_STOCK',
        severity: sev,
        riskScore: deadStockRiskScore,
        title: `Hàng tồn kho ứ đọng: ${sku}`,
        message: `Sản phẩm ${sku} không có giao dịch bán hàng trong ${daysSinceLastSale ?? 90} ngày qua. Cần xem xét giảm giá xả hàng.`,
        reasonJson: { ...analysisEvidence, daysSinceLastSale, deadStockSeverity },
      };
    } else if (classification.overstockRisk) {
      overstockTrigger = {
        type: 'OVERSTOCK',
        severity: overstockScore >= criticalRiskThreshold ? 'WARNING' : 'INFO',
        riskScore: overstockScore,
        title: `Cảnh báo thừa hàng: ${sku}`,
        message: describeOverstock(sku, availableStock, overstockDetail),
        reasonJson: { ...analysisEvidence, ...(overstockDetail ? { overstock: overstockDetail } : {}) },
      };
    }

    let slowMovingTrigger: {
      type: AlertType;
      severity: AlertSeverity;
      riskScore: number;
      title: string;
      message: string;
      reasonJson: Record<string, unknown>;
    } | null = null;

    if (!isDeadStock && isSlowMoving) {
      const slowMovingRiskScore = calculateSlowMovingRiskScore(daysSinceLastSale, slowMovingDays, deadStockDays);
      slowMovingTrigger = {
        type: 'SLOW_MOVING',
        severity: 'WARNING',
        riskScore: slowMovingRiskScore,
        title: `Hàng bán chậm: ${sku}`,
        message: `Sản phẩm ${sku} không ghi nhận doanh số bán trong ${daysSinceLastSale ?? 'nhiều'} ngày.`,
        reasonJson: { ...analysisEvidence, isSlowMoving, daysSinceLastSale, slowMovingRiskScore, slowMovingDays, deadStockDays },
      };
    }

    // Unusual Demand Trigger
    let anomalyTrigger: {
      type: AlertType;
      severity: AlertSeverity;
      riskScore: number;
      title: string;
      message: string;
      reasonJson: Record<string, unknown>;
    } | null = null;

    if (unusualDemand.isAnomaly) {
      const sev: AlertSeverity = unusualDemand.type === 'CRITICAL_SPIKE' ? 'CRITICAL' : 'WARNING';
      anomalyTrigger = {
        type: 'UNUSUAL_DEMAND',
        severity: sev,
        riskScore: Math.min(100, Math.round(Math.abs(unusualDemand.zScore) * 20)),
        title: `Nhu cầu bất thường: ${sku}`,
        message:
          unusualDemand.type === 'NEW_DEMAND_SPIKE'
            ? `Sản phẩm ${sku} bất ngờ phát sinh lượt bán mới sau thời gian dài không có nhu cầu.`
            : `Sản phẩm ${sku} có biến động nhu cầu đột biến (Độ lệch chuẩn Z: ${unusualDemand.zScore}).`,
        reasonJson: { ...analysisEvidence, ...unusualDemand },
      };
    }

    let priceAnomalyTrigger: {
      type: AlertType;
      severity: AlertSeverity;
      riskScore: number;
      title: string;
      message: string;
      reasonJson: Record<string, unknown>;
    } | null = null;

    if (priceAnomaly?.isAnomaly && priceAnomaly.severity) {
      priceAnomalyTrigger = {
        type: 'PRICE_ANOMALY',
        severity: priceAnomaly.severity,
        riskScore: priceAnomaly.severity === 'CRITICAL' ? 100 : 75,
        title: `Giá bán bất thường: ${sku}`,
        message: `Giá bán ${priceAnomaly.sellingPrice.toLocaleString('vi-VN')} đ cao hơn đáng kể so với giá nhập ${priceAnomaly.costPrice.toLocaleString('vi-VN')} đ. Cần kiểm tra lại dữ liệu hoặc xác nhận chiến lược giá.`,
        reasonJson: {
          ...analysisEvidence,
          costPrice: priceAnomaly.costPrice,
          sellingPrice: priceAnomaly.sellingPrice,
          markupPct: priceAnomaly.markupPct === null ? null : Number(priceAnomaly.markupPct.toFixed(1)),
          thresholdPrice: priceAnomaly.thresholdPrice,
          maxCostMarkupPct: priceAnomaly.maxCostMarkupPct,
          reviewOnly: true,
        },
      };
    }

    const triggers = [stockoutTrigger, overstockTrigger, slowMovingTrigger, anomalyTrigger, priceAnomalyTrigger].filter(Boolean) as Array<
      NonNullable<typeof stockoutTrigger>
    >;

    const activeTriggerTypes = new Set<AlertType>(triggers.map((t) => t.type));

    // Upsert or reopen triggers
    for (const trigger of triggers) {
      const fingerprint = AlertService.computeFingerprint(storeId, stockItemId, trigger.type);
      const existing = await db.alert.findUnique({
        where: { storeId_fingerprint: { storeId, fingerprint } },
      });

      if (!existing) {
        const createdAlert = await db.alert.create({
          data: {
            storeId,
            stockItemId,
            type: trigger.type,
            severity: trigger.severity,
            status: 'OPEN',
            riskScore: new Prisma.Decimal(trigger.riskScore),
            confidence: new Prisma.Decimal(confidenceScore),
            title: trigger.title,
            message: trigger.message,
            reasonJson: trigger.reasonJson as Prisma.InputJsonValue,
            fingerprint,
            engineVersion,
            openedAt: new Date(),
          },
        });

        await this.notifyStoreUsers(db, storeId, createdAlert.id, trigger.type, trigger.title, trigger.message);
      } else {
        // Edge-triggered: an alert the owner resolved by hand stays resolved while its condition
        // persists; it reopens only after the engine has seen the condition clear (resolvedBy ENGINE).
        if (existing.status === 'RESOLVED' && readAlertLifecycle(existing.reasonJson).resolvedBy === 'USER') {
          continue;
        }

        const shouldReopen = existing.status === 'RESOLVED';
        await db.alert.update({
          where: { id: existing.id },
          data: {
            severity: trigger.severity,
            riskScore: new Prisma.Decimal(trigger.riskScore),
            confidence: new Prisma.Decimal(confidenceScore),
            title: trigger.title,
            message: trigger.message,
            reasonJson: withAlertLifecycle(
              trigger.reasonJson as Prisma.JsonValue,
              shouldReopen ? {} : readAlertLifecycle(existing.reasonJson)
            ),
            engineVersion,
            ...(shouldReopen ? { status: 'OPEN', openedAt: new Date(), resolvedAt: null } : {}),
          },
        });

        if (shouldReopen) {
          await this.notifyStoreUsers(db, storeId, existing.id, trigger.type, trigger.title, trigger.message);
        }
      }
    }

    // Auto-resolve alerts of types that are no longer active
    const allPossibleTypes: AlertType[] = [
      'LOW_STOCK',
      'STOCKOUT',
      'OVERSTOCK',
      'SLOW_MOVING',
      'DEAD_STOCK',
      'UNUSUAL_DEMAND',
      'PRICE_ANOMALY',
    ];
    for (const type of allPossibleTypes) {
      // If STOCKOUT is active, make sure LOW_STOCK is resolved
      if (type === 'LOW_STOCK' && activeTriggerTypes.has('STOCKOUT')) {
        const fp = AlertService.computeFingerprint(storeId, stockItemId, 'LOW_STOCK');
        await db.alert.updateMany({
          where: { storeId, fingerprint: fp, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
          data: { status: 'RESOLVED', resolvedAt: new Date() },
        });
      } else if (!activeTriggerTypes.has(type)) {
        const fp = AlertService.computeFingerprint(storeId, stockItemId, type);
        await db.alert.updateMany({
          where: { storeId, fingerprint: fp, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
          data: { status: 'RESOLVED', resolvedAt: new Date() },
        });
      }
    }

    // The condition of every inactive type has cleared: hand user-resolved alerts back to the engine
    // so a future occurrence reopens them.
    const inactiveFingerprints = allPossibleTypes
      .filter((type) => !activeTriggerTypes.has(type))
      .map((type) => AlertService.computeFingerprint(storeId, stockItemId, type));
    if (inactiveFingerprints.length > 0) {
      await db.$executeRaw`
        UPDATE alerts
        SET reasonJson = JSON_SET(reasonJson, '$.lifecycle.resolvedBy', 'ENGINE')
        WHERE storeId = ${storeId}
          AND fingerprint IN (${Prisma.join(inactiveFingerprints)})
          AND status = 'RESOLVED'
          AND JSON_UNQUOTE(JSON_EXTRACT(reasonJson, '$.lifecycle.resolvedBy')) = 'USER'`;
    }
  }

  /**
   * Notifies this store's operators about a new or reopened alert. Tenant isolation: alert content
   * (SKU, product name) never goes to platform ADMIN accounts. A dispatch failure is logged and does
   * not block the alert itself.
   */
  private async notifyStoreUsers(
    db: Prisma.TransactionClient | PrismaClient,
    storeId: number,
    alertId: number,
    alertType: AlertType,
    title: string,
    message: string
  ) {
    try {
      const storeUsers = await db.user.findMany({
        where: {
          storeId,
          isActive: true,
          role: alertType === 'PRICE_ANOMALY' ? 'SHOP_OWNER' : { in: ['SHOP_OWNER', 'WAREHOUSE_STAFF'] },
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

      // Send real-time Expo Push to logged-in Shop Owners for engine alerts
      // (STOCKOUT & LOW_STOCK are already pushed immediately by BusinessSyncService.checkAndPushStockAlerts)
      if (alertType !== 'STOCKOUT' && alertType !== 'LOW_STOCK' && process.env.NODE_ENV !== 'test') {
        PushNotificationService.getInstance(this.prisma)
          .sendToOwners(storeId, {
            title,
            body: message,
            priority: 'high',
            sound: 'default',
            data: { type: 'STOCK_ALERT', alertType, alertId },
          })
          .catch(() => {});
      }
    } catch (err) {
      // Ignore notification dispatch error so alert creation is not blocked
      logger.warn('alert_notification_dispatch_failed', { storeId, alertId, error: err });
    }
  }

  async listAlerts(
    storeId: number,
    query: {
      status?: AlertStatus;
      type?: AlertType;
      severity?: AlertSeverity;
      stockItemId?: number;
      page: number;
      limit: number;
    },
    role?: Role
  ) {
    await ProductExpiryService.syncStoreExpiryAlerts(storeId, { prisma: this.prisma });

    const hidePriceAnomaly = role !== undefined && !canViewFinancials(role);
    if (hidePriceAnomaly && query.type === 'PRICE_ANOMALY') {
      return {
        items: [],
        pagination: {
          page: query.page,
          limit: query.limit,
          total: 0,
          totalPages: 0,
        },
      };
    }

    const where: Prisma.AlertWhereInput = {
      storeId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.type
        ? { type: query.type }
        : hidePriceAnomaly
        ? { type: { not: 'PRICE_ANOMALY' } }
        : {}),
      ...(query.severity ? { severity: query.severity } : {}),
      ...(query.stockItemId ? { stockItemId: query.stockItemId } : {}),
    };

    const [total, items] = await Promise.all([
      this.prisma.alert.count({ where }),
      this.prisma.alert.findMany({
        where,
        orderBy: [{ openedAt: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          stockItem: {
            select: {
              id: true,
              sku: true,
              name: true,
              // D9: cost is not even read for staff; the response middleware is only a second layer.
              costPrice: canViewFinancials(role),
              sellingPrice: true,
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

  async getStats(storeId: number, role?: Role) {
    await ProductExpiryService.syncStoreExpiryAlerts(storeId, { prisma: this.prisma });

    const priceTypeFilter =
      role !== undefined && !canViewFinancials(role) ? { type: { not: 'PRICE_ANOMALY' as const } } : {};
    const [criticalCount, warningCount, infoCount, openCount, acknowledgedCount, resolvedCount, totalCount] =
      await Promise.all([
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter, status: { in: ['OPEN', 'ACKNOWLEDGED'] }, severity: 'CRITICAL' } }),
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter, status: { in: ['OPEN', 'ACKNOWLEDGED'] }, severity: 'WARNING' } }),
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter, status: { in: ['OPEN', 'ACKNOWLEDGED'] }, severity: 'INFO' } }),
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter, status: 'OPEN' } }),
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter, status: 'ACKNOWLEDGED' } }),
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter, status: 'RESOLVED' } }),
        this.prisma.alert.count({ where: { storeId, ...priceTypeFilter } }),
      ]);

    return {
      criticalCount,
      warningCount,
      infoCount,
      openCount,
      acknowledgedCount,
      resolvedCount,
      totalCount,
      activeCount: openCount + acknowledgedCount,
    };
  }

  async getAlertStats(storeId: number) {
    return this.getStats(storeId);
  }

  /**
   * Store operators (owner or staff) acknowledge an alert to report "seen / escalated".
   * When staff acknowledge, every active owner of the store is notified in the same transaction.
   * Allowed transitions: OPEN -> ACKNOWLEDGED; repeating on ACKNOWLEDGED is a no-op.
   */
  async acknowledgeAlert(storeId: number, alertId: number, userId?: number, options: AcknowledgeAlertOptions = {}) {
    return this.prisma.$transaction(async (tx) => {
      const alert = await tx.alert.findFirst({
        where: { id: alertId, storeId },
      });

      if (!alert) {
        throw new NotFoundError('Không tìm thấy cảnh báo');
      }
      if (alert.type === 'PRICE_ANOMALY' && options.actorRole !== 'SHOP_OWNER') {
        throw new ForbiddenError('Chỉ chủ shop được xử lý cảnh báo giá bán bất thường');
      }

      if (alert.status === 'RESOLVED') {
        throw new ConflictError('ALERT_ALREADY_RESOLVED');
      }

      if (alert.status === 'ACKNOWLEDGED' && !options.note) {
        return alert;
      }

      const note = options.note?.trim() || null;
      const lifecycle: AlertLifecycleMeta = {
        ...readAlertLifecycle(alert.reasonJson),
        acknowledgedById: userId ?? null,
        acknowledgedAt: new Date().toISOString(),
        acknowledgementNote: note,
      };

      const updated = await tx.alert.update({
        where: { id: alert.id },
        data: {
          status: 'ACKNOWLEDGED',
          reasonJson: withAlertLifecycle(alert.reasonJson, lifecycle),
        },
      });

      await AuditLogService.create(tx, {
        storeId,
        userId: userId ?? null,
        action: 'ALERT_ACKNOWLEDGED',
        entityType: 'ALERT',
        entityId: alertId,
        beforeJson: { status: alert.status },
        afterJson: {
          status: updated.status,
          type: updated.type,
          stockItemId: updated.stockItemId,
          note,
        },
      });

      if (options.actorRole === 'WAREHOUSE_STAFF') {
        await this.notifyOwnersOfAcknowledgement(tx, storeId, updated, userId, note);
      }

      return updated;
    });
  }

  /**
   * Owner-only manual resolution. The engine will not immediately reopen a user-resolved alert
   * while its condition persists. Resolving an already resolved alert is an idempotent no-op.
   */
  async resolveAlert(storeId: number, alertId: number, userId?: number) {
    return this.prisma.$transaction(async (tx) => {
      const alert = await tx.alert.findFirst({
        where: { id: alertId, storeId },
      });

      if (!alert) {
        throw new NotFoundError('Không tìm thấy cảnh báo');
      }

      if (alert.status === 'RESOLVED') {
        return alert;
      }

      const updated = await tx.alert.update({
        where: { id: alert.id },
        data: {
          status: 'RESOLVED',
          resolvedAt: new Date(),
          reasonJson: withAlertLifecycle(alert.reasonJson, {
            ...readAlertLifecycle(alert.reasonJson),
            resolvedBy: 'USER',
            resolvedById: userId ?? null,
          }),
        },
      });

      await AuditLogService.create(tx, {
        storeId,
        userId: userId ?? null,
        action: 'ALERT_RESOLVED',
        entityType: 'ALERT',
        entityId: alertId,
        beforeJson: { status: alert.status },
        afterJson: {
          status: updated.status,
          type: updated.type,
          stockItemId: updated.stockItemId,
          resolvedAt: updated.resolvedAt,
        },
      });

      return updated;
    });
  }

  private async notifyOwnersOfAcknowledgement(
    tx: Prisma.TransactionClient,
    storeId: number,
    alert: { id: number; title: string },
    userId: number | undefined,
    note: string | null
  ) {
    const [owners, actor] = await Promise.all([
      tx.user.findMany({
        where: { storeId, role: 'SHOP_OWNER', isActive: true },
        select: { id: true },
      }),
      userId
        ? tx.user.findFirst({ where: { id: userId, storeId }, select: { fullName: true, email: true } })
        : Promise.resolve(null),
    ]);

    if (owners.length === 0) {
      return;
    }

    const actorName = actor?.fullName || actor?.email || 'Nhân viên kho';
    const ackTitle = `${actorName} đã xác nhận cảnh báo`;
    const ackMessage = note ? `${alert.title}. Ghi chú: ${note}` : alert.title;

    await tx.notification.createMany({
      data: owners.map((owner) => ({
        storeId,
        userId: owner.id,
        type: 'alert_ack',
        title: ackTitle,
        message: ackMessage,
        entityType: 'ALERT',
        entityId: String(alert.id),
        isRead: false,
      })),
    });

    if (process.env.NODE_ENV !== 'test') {
      PushNotificationService.getInstance(this.prisma)
        .sendToOwners(storeId, {
          title: ackTitle,
          body: ackMessage,
          priority: 'high',
          sound: 'default',
          data: { type: 'ALERT_ACK', alertId: alert.id },
        })
        .catch(() => {});
    }
  }
}
