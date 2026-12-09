import { PrismaClient, Prisma } from '@prisma/client';
import { prisma as defaultPrisma } from '../../config/db';
import { ValidationError } from '../../common/errors/app-error';
import { DECISION_ENGINE_VERSION, DEFAULT_ENGINE_CONFIG, ResolvedEngineConfig } from './engine-defaults';

export { DEFAULT_ENGINE_CONFIG, DECISION_ENGINE_VERSION } from './engine-defaults';
export type { ResolvedEngineConfig } from './engine-defaults';

export class EngineConfigService {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  /**
   * Ordering invariants the formulas rely on: risk bands must be increasing, and an item must become
   * slow-moving before it becomes dead stock.
   */
  static assertConsistent(config: Pick<
    ResolvedEngineConfig,
    'lowRiskThreshold' | 'highRiskThreshold' | 'criticalRiskThreshold' | 'slowMovingDays' | 'deadStockDays'
  >): void {
    const details: Array<{ field: string; message: string }> = [];
    if (!(config.lowRiskThreshold < config.highRiskThreshold && config.highRiskThreshold < config.criticalRiskThreshold)) {
      details.push({
        field: 'highRiskThreshold',
        message: 'Ngưỡng rủi ro phải tăng dần: lowRiskThreshold < highRiskThreshold < criticalRiskThreshold',
      });
    }
    if (!(config.slowMovingDays < config.deadStockDays)) {
      details.push({ field: 'deadStockDays', message: 'slowMovingDays phải nhỏ hơn deadStockDays' });
    }
    if (details.length > 0) {
      throw new ValidationError('Cấu hình Decision Engine không hợp lệ', details);
    }
  }

  async getConfig(
    storeId: number,
    db: Pick<Prisma.TransactionClient, 'engineConfig'> = this.prisma
  ): Promise<ResolvedEngineConfig> {
    const config = await db.engineConfig.findUnique({
      where: { storeId },
    });

    if (!config) {
      return { ...DEFAULT_ENGINE_CONFIG };
    }

    return {
      leadTimeDays: config.leadTimeDays,
      safetyDays: config.safetyDays,
      serviceLevel: Number(config.serviceLevel),
      targetCoverageDays: config.targetCoverageDays,
      slowMovingDays: config.slowMovingDays,
      deadStockDays: config.deadStockDays,
      minimumHistoryDays: config.minimumHistoryDays,
      minimumMarginPct: Number(config.minimumMarginPct),
      maxMarkdownPct: Number(config.maxMarkdownPct),
      maxMarkupPct: Number(config.maxMarkupPct),
      maxCostMarkupPct: Number(config.maxCostMarkupPct),
      lowRiskThreshold: config.lowRiskThreshold,
      highRiskThreshold: config.highRiskThreshold,
      criticalRiskThreshold: config.criticalRiskThreshold,
      // The formula version is a property of the running code; the stored column is legacy.
      engineVersion: DECISION_ENGINE_VERSION,
      configVersion: config.updatedAt.toISOString(),
      source: 'CUSTOM',
    };
  }

  async upsertConfig(
    storeId: number,
    data: {
      leadTimeDays?: number;
      safetyDays?: number;
      serviceLevel?: number;
      targetCoverageDays?: number;
      slowMovingDays?: number;
      deadStockDays?: number;
      minimumHistoryDays?: number;
      minimumMarginPct?: number;
      maxMarkdownPct?: number;
      maxMarkupPct?: number;
      maxCostMarkupPct?: number;
      lowRiskThreshold?: number;
      highRiskThreshold?: number;
      criticalRiskThreshold?: number;
    }
  ): Promise<ResolvedEngineConfig> {
    // Cross-field invariants are checked on the merged result because updates are partial.
    const merged = { ...(await this.getConfig(storeId)), ...data };
    EngineConfigService.assertConsistent(merged);

    const updated = await this.prisma.engineConfig.upsert({
      where: { storeId },
      update: {
        ...(data.leadTimeDays !== undefined ? { leadTimeDays: data.leadTimeDays } : {}),
        ...(data.safetyDays !== undefined ? { safetyDays: data.safetyDays } : {}),
        ...(data.serviceLevel !== undefined ? { serviceLevel: new Prisma.Decimal(data.serviceLevel) } : {}),
        ...(data.targetCoverageDays !== undefined ? { targetCoverageDays: data.targetCoverageDays } : {}),
        ...(data.slowMovingDays !== undefined ? { slowMovingDays: data.slowMovingDays } : {}),
        ...(data.deadStockDays !== undefined ? { deadStockDays: data.deadStockDays } : {}),
        ...(data.minimumHistoryDays !== undefined ? { minimumHistoryDays: data.minimumHistoryDays } : {}),
        ...(data.minimumMarginPct !== undefined ? { minimumMarginPct: new Prisma.Decimal(data.minimumMarginPct) } : {}),
        ...(data.maxMarkdownPct !== undefined ? { maxMarkdownPct: new Prisma.Decimal(data.maxMarkdownPct) } : {}),
        ...(data.maxMarkupPct !== undefined ? { maxMarkupPct: new Prisma.Decimal(data.maxMarkupPct) } : {}),
        ...(data.maxCostMarkupPct !== undefined ? { maxCostMarkupPct: new Prisma.Decimal(data.maxCostMarkupPct) } : {}),
        ...(data.lowRiskThreshold !== undefined ? { lowRiskThreshold: data.lowRiskThreshold } : {}),
        ...(data.highRiskThreshold !== undefined ? { highRiskThreshold: data.highRiskThreshold } : {}),
        ...(data.criticalRiskThreshold !== undefined ? { criticalRiskThreshold: data.criticalRiskThreshold } : {}),
      },
      create: {
        storeId,
        leadTimeDays: data.leadTimeDays ?? DEFAULT_ENGINE_CONFIG.leadTimeDays,
        safetyDays: data.safetyDays ?? DEFAULT_ENGINE_CONFIG.safetyDays,
        serviceLevel: new Prisma.Decimal(data.serviceLevel ?? DEFAULT_ENGINE_CONFIG.serviceLevel),
        targetCoverageDays: data.targetCoverageDays ?? DEFAULT_ENGINE_CONFIG.targetCoverageDays,
        slowMovingDays: data.slowMovingDays ?? DEFAULT_ENGINE_CONFIG.slowMovingDays,
        deadStockDays: data.deadStockDays ?? DEFAULT_ENGINE_CONFIG.deadStockDays,
        minimumHistoryDays: data.minimumHistoryDays ?? DEFAULT_ENGINE_CONFIG.minimumHistoryDays,
        minimumMarginPct: new Prisma.Decimal(data.minimumMarginPct ?? DEFAULT_ENGINE_CONFIG.minimumMarginPct),
        maxMarkdownPct: new Prisma.Decimal(data.maxMarkdownPct ?? DEFAULT_ENGINE_CONFIG.maxMarkdownPct),
        maxMarkupPct: new Prisma.Decimal(data.maxMarkupPct ?? DEFAULT_ENGINE_CONFIG.maxMarkupPct),
        maxCostMarkupPct: new Prisma.Decimal(data.maxCostMarkupPct ?? DEFAULT_ENGINE_CONFIG.maxCostMarkupPct),
        lowRiskThreshold: data.lowRiskThreshold ?? DEFAULT_ENGINE_CONFIG.lowRiskThreshold,
        highRiskThreshold: data.highRiskThreshold ?? DEFAULT_ENGINE_CONFIG.highRiskThreshold,
        criticalRiskThreshold: data.criticalRiskThreshold ?? DEFAULT_ENGINE_CONFIG.criticalRiskThreshold,
        engineVersion: DEFAULT_ENGINE_CONFIG.engineVersion,
      },
    });

    return {
      leadTimeDays: updated.leadTimeDays,
      safetyDays: updated.safetyDays,
      serviceLevel: Number(updated.serviceLevel),
      targetCoverageDays: updated.targetCoverageDays,
      slowMovingDays: updated.slowMovingDays,
      deadStockDays: updated.deadStockDays,
      minimumHistoryDays: updated.minimumHistoryDays,
      minimumMarginPct: Number(updated.minimumMarginPct),
      maxMarkdownPct: Number(updated.maxMarkdownPct),
      maxMarkupPct: Number(updated.maxMarkupPct),
      maxCostMarkupPct: Number(updated.maxCostMarkupPct),
      lowRiskThreshold: updated.lowRiskThreshold,
      highRiskThreshold: updated.highRiskThreshold,
      criticalRiskThreshold: updated.criticalRiskThreshold,
      engineVersion: DECISION_ENGINE_VERSION,
      configVersion: updated.updatedAt.toISOString(),
      source: 'CUSTOM',
    };
  }
}
