import { describe, it, expect, jest } from '@jest/globals';
import { DecisionJobsService } from '../../src/modules/decision-engine/decision-jobs.service';

describe('nightly job sweeps history rows whose post-commit relink was lost', () => {
  const build = (relinkResult: unknown) => {
    const prisma = { store: { findMany: jest.fn(async () => [{ id: 3 }]) } };
    const engine = { recomputeStorePage: jest.fn(async () => ({ processed: 0, failedStockItemIds: [], nextCursor: null })) };
    const summaries = { rebuildDailySalesSummary: jest.fn(async () => ({ processedCount: 0, updatedDays: 0 })) };
    const history = { relinkUnmatchedHistoricalSales: jest.fn(async () => relinkResult) };
    const jobs = new DecisionJobsService(prisma as any, engine as any, summaries as any, {} as any, history as any);
    jest.spyOn(jobs as any, 'expireOverdueRecommendations').mockResolvedValue(0 as never);
    jest.spyOn(jobs as any, 'pruneSnapshots').mockResolvedValue(0 as never);
    return { jobs, summaries, history };
  };

  it('rebuilds only the relinked SKUs over the relinked date range', async () => {
    const from = new Date('2026-10-01T03:00:00Z');
    const to = new Date('2026-10-30T03:00:00Z');
    const { jobs, summaries, history } = build({ relinkedCount: 5, stockItemIds: [8, 9], from, to });

    await (jobs as any).reconcileAllStores(new Date('2026-12-03T20:00:00Z'), '2026-12-04');

    expect(history.relinkUnmatchedHistoricalSales).toHaveBeenCalledWith(3);
    expect(summaries.rebuildDailySalesSummary).toHaveBeenCalledWith(3, from, to, [8, 9]);
  });

  it('skips the extra rebuild when nothing was relinked and survives relink failures', async () => {
    const { jobs, summaries } = build({ relinkedCount: 0, stockItemIds: [], from: null, to: null });
    await (jobs as any).reconcileAllStores(new Date('2026-12-03T20:00:00Z'), '2026-12-04');
    expect(summaries.rebuildDailySalesSummary).toHaveBeenCalledTimes(1); // the usual 3-day rebuild only

    const failing = build(null);
    (failing.history.relinkUnmatchedHistoricalSales as jest.Mock).mockImplementation(async () => {
      throw new Error('db down');
    });
    await expect((failing.jobs as any).reconcileAllStores(new Date(), '2026-12-04')).resolves.toBeDefined();
  });
});
