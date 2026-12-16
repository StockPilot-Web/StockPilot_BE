import { ProductExpiryService } from '../../src/modules/products/product-expiry.service';
import { DecisionJobsService } from '../../src/modules/decision-engine/decision-jobs.service';
import { BusinessSyncService } from '../../src/common/services/business-sync.service';

describe('ProductExpiryService — 5-day WARNING & 3-day CRITICAL alert lifecycle (no DB column change)', () => {
  const baseNow = new Date('2026-12-16T03:00:00.000Z'); // 2026-12-16 10:00 +07:00

  describe('evaluateExpiry (pure rules)', () => {
    it('does not alert when > 5 days remain or stock is 0', () => {
      expect(ProductExpiryService.evaluateExpiry('2026-12-22', 20, baseNow).shouldAlert).toBe(false);
      expect(ProductExpiryService.evaluateExpiry('2026-12-18', 0, baseNow).shouldAlert).toBe(false);
      expect(ProductExpiryService.evaluateExpiry(null, 20, baseNow).shouldAlert).toBe(false);
    });

    it('raises WARNING at 5 and 4 days remaining', () => {
      const d5 = ProductExpiryService.evaluateExpiry('2026-12-21', 15, baseNow);
      expect(d5).toMatchObject({
        shouldAlert: true,
        daysToExpiry: 5,
        severity: 'WARNING',
        stage: 'WARNING_5D',
      });

      const d4 = ProductExpiryService.evaluateExpiry('2026-12-20', 15, baseNow);
      expect(d4).toMatchObject({
        shouldAlert: true,
        daysToExpiry: 4,
        severity: 'WARNING',
        stage: 'WARNING_5D',
      });
    });

    it('raises CRITICAL at <= 3 days remaining and when already expired', () => {
      const d3 = ProductExpiryService.evaluateExpiry('2026-12-19', 15, baseNow);
      expect(d3).toMatchObject({
        shouldAlert: true,
        daysToExpiry: 3,
        severity: 'CRITICAL',
        stage: 'CRITICAL_3D',
      });

      const d0 = ProductExpiryService.evaluateExpiry('2026-12-16', 15, baseNow);
      expect(d0).toMatchObject({
        shouldAlert: true,
        daysToExpiry: 0,
        severity: 'CRITICAL',
        stage: 'CRITICAL_3D',
      });

      const expired = ProductExpiryService.evaluateExpiry('2026-12-14', 15, baseNow);
      expect(expired).toMatchObject({
        shouldAlert: true,
        daysToExpiry: -2,
        severity: 'CRITICAL',
        stage: 'CRITICAL_3D',
        riskScore: 100,
      });
    });
  });

  describe('syncStoreExpiryAlerts (notify-once per stage & escalation)', () => {
    function buildMockDb(initialExpiryMap: Record<string, string>, initialStock = 10) {
      const alertsByFp = new Map<string, any>();
      let nextAlertId = 1;
      const notifications: any[] = [];
      let currentStock = initialStock;
      let expiryMap = { ...initialExpiryMap };

      const db: any = {
        setStock(q: number) {
          currentStock = q;
        },
        setExpiryMap(m: Record<string, string>) {
          expiryMap = { ...m };
        },
        getAlerts() {
          return Array.from(alertsByFp.values());
        },
        getNotifications() {
          return notifications;
        },
        systemSetting: {
          findUnique: jest.fn(async () => ({ valueJson: expiryMap })),
          upsert: jest.fn(),
        },
        product: {
          findMany: jest.fn(async () => [
            {
              id: 101,
              storeId: 1,
              name: 'Sữa tươi Vinamilk',
              isActive: true,
              stockItems: [
                {
                  id: 501,
                  sku: 'SP1',
                  name: 'Sữa tươi Vinamilk',
                  isActive: true,
                  balances: [{ quantity: currentStock, reservedQuantity: 0 }],
                },
              ],
            },
          ]),
        },
        user: {
          findMany: jest.fn(async () => [{ id: 10 }]),
        },
        notification: {
          createMany: jest.fn(async ({ data }: any) => {
            notifications.push(...data);
            return { count: data.length };
          }),
        },
        alert: {
          findUnique: jest.fn(async ({ where }: any) => {
            return alertsByFp.get(where.storeId_fingerprint.fingerprint) ?? null;
          }),
          create: jest.fn(async ({ data }: any) => {
            const row = { id: nextAlertId++, ...data };
            alertsByFp.set(data.fingerprint, row);
            return row;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            for (const [fp, row] of alertsByFp.entries()) {
              if (row.id === where.id) {
                const merged = { ...row, ...data };
                alertsByFp.set(fp, merged);
                return merged;
              }
            }
            return null;
          }),
          findMany: jest.fn(async ({ where }: any) => {
            return Array.from(alertsByFp.values()).filter(
              (a) => a.storeId === where.storeId && where.status.in.includes(a.status)
            );
          }),
        },
      };

      return db;
    }

    it('notifies once at 5 days (WARNING), does not spam at 4 days, escalates & notifies once at 3 days (CRITICAL), and auto-resolves when stock hits 0', async () => {
      const db = buildMockDb({ '101': '2026-12-21' }, 12);

      // Day T-5 (2026-12-16 -> 5 days left): creates WARNING alert & 1 notification
      await ProductExpiryService.syncStoreExpiryAlerts(1, {
        prisma: db,
        force: true,
        now: new Date('2026-12-16T03:00:00.000Z'),
      });
      expect(db.getAlerts()).toHaveLength(1);
      expect(db.getAlerts()[0].severity).toBe('WARNING');
      expect(db.getAlerts()[0].status).toBe('OPEN');
      expect(db.getNotifications()).toHaveLength(1);

      // Day T-4 (2026-12-17 -> 4 days left): updates daysToExpiry=4, still WARNING, NO extra notification!
      await ProductExpiryService.syncStoreExpiryAlerts(1, {
        prisma: db,
        force: true,
        now: new Date('2026-12-17T03:00:00.000Z'),
      });
      expect(db.getAlerts()[0].severity).toBe('WARNING');
      expect(db.getAlerts()[0].reasonJson.daysToExpiry).toBe(4);
      expect(db.getNotifications()).toHaveLength(1);

      // Suppose shop owner manually resolved the 5-day warning
      const fp = ProductExpiryService.computeExpiryFingerprint(1, 501);
      const existing = await db.alert.findUnique({ where: { storeId_fingerprint: { storeId: 1, fingerprint: fp } } });
      await db.alert.update({
        where: { id: existing.id },
        data: {
          status: 'RESOLVED',
          reasonJson: { ...existing.reasonJson, lifecycle: { resolvedBy: 'USER' } },
        },
      });

      // Day T-3 (2026-12-18 -> 3 days left): escalates to CRITICAL, reopens to OPEN, sends 1 new notification!
      await ProductExpiryService.syncStoreExpiryAlerts(1, {
        prisma: db,
        force: true,
        now: new Date('2026-12-18T03:00:00.000Z'),
      });
      expect(db.getAlerts()[0].severity).toBe('CRITICAL');
      expect(db.getAlerts()[0].status).toBe('OPEN');
      expect(db.getAlerts()[0].reasonJson.daysToExpiry).toBe(3);
      expect(db.getNotifications()).toHaveLength(2);

      // Day T-2 (2026-12-19 -> 2 days left): stays CRITICAL, NO duplicate notification!
      await ProductExpiryService.syncStoreExpiryAlerts(1, {
        prisma: db,
        force: true,
        now: new Date('2026-12-19T03:00:00.000Z'),
      });
      expect(db.getAlerts()[0].reasonJson.daysToExpiry).toBe(2);
      expect(db.getNotifications()).toHaveLength(2);

      // All remaining units disposed / sold (stock = 0): auto-resolves alert
      db.setStock(0);
      await ProductExpiryService.syncStoreExpiryAlerts(1, {
        prisma: db,
        force: true,
        now: new Date('2026-12-19T04:00:00.000Z'),
      });
      expect(db.getAlerts()[0].status).toBe('RESOLVED');
    });

    it('never creates an alert when the user leaves expiry date empty', async () => {
      const db = buildMockDb({}, 50);
      await ProductExpiryService.syncStoreExpiryAlerts(1, {
        prisma: db,
        force: true,
        now: baseNow,
      });
      expect(db.getAlerts()).toHaveLength(0);
      expect(db.getNotifications()).toHaveLength(0);
    });

    it('runs expiry alert synchronization during DecisionJobsService nightly reconciliation', async () => {
      const spy = jest.spyOn(ProductExpiryService, 'syncStoreExpiryAlerts').mockResolvedValue();
      const prismaMock: any = { store: { findMany: jest.fn(async () => [{ id: 7 }]) } };
      const engineMock: any = {
        recomputeStorePage: jest.fn(async () => ({ processed: 1, failedStockItemIds: [], nextCursor: null })),
      };
      const summariesMock: any = {
        rebuildDailySalesSummary: jest.fn(async () => ({ processedCount: 0, updatedDays: 0 })),
      };
      const historyMock: any = {
        relinkUnmatchedHistoricalSales: jest.fn(async () => ({ relinkedCount: 0, stockItemIds: [], from: null, to: null })),
      };

      const jobs = new DecisionJobsService(prismaMock, engineMock, summariesMock, {} as any, historyMock);
      jest.spyOn(jobs as any, 'expireOverdueRecommendations').mockResolvedValue(0);
      jest.spyOn(jobs as any, 'pruneSnapshots').mockResolvedValue(0);
      jest.spyOn(jobs as any, 'pruneExpiredRegistrationOtps').mockResolvedValue(0);

      await (jobs as any).reconcileAllStores(baseNow, '2026-12-16');

      expect(spy).toHaveBeenCalledWith(7, {
        prisma: prismaMock,
        force: true,
        now: baseNow,
      });
      spy.mockRestore();
    });

    it('enqueues SKU recomputation synchronously before awaiting expiry sync so immediate flush() drains it', async () => {
      let resolveExpiry!: () => void;
      const slowExpiry = new Promise<void>((res) => {
        resolveExpiry = res;
      });
      const spy = jest.spyOn(ProductExpiryService, 'syncStoreExpiryAlerts').mockReturnValue(slowExpiry);

      const sync = new BusinessSyncService({} as any);
      const recomputeSpy = jest
        .spyOn((sync as any).queue.engine, 'recomputeSku')
        .mockResolvedValue(undefined);

      // Fire-and-forget post-commit trigger followed immediately by flush() (mirrors integration test)
      void sync.syncAfterInventoryMovement(1, [501]);
      expect((sync as any).queue.pendingSkuCount()).toBe(1);

      const flushPromise = sync.flush();
      resolveExpiry();
      await flushPromise;

      expect(recomputeSpy).toHaveBeenCalledWith(1, 501);
      spy.mockRestore();
    });
  });
});
