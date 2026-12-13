import os from 'os';
import path from 'path';

process.env.SCANNER_SESSIONS_PATH = path.join(
  os.tmpdir(),
  `stockpilot-scanner-test-${process.pid}-${Date.now()}.json`
);

import { ScannerService } from '../src/modules/scanner/scanner.service';
import { prisma } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  prisma: {
    store: { findFirst: jest.fn() },
    stockItem: { findFirst: jest.fn() },
  },
}));

describe('ScannerService - Per-user POS session isolation', () => {
  let service: ScannerService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ScannerService();
    (prisma.store.findFirst as jest.Mock).mockResolvedValue({ id: 1 });
  });

  it('creates separate POS sessions for shop owner and each staff member in the same store and isolates SSE scans', async () => {
    const ownerSession = await service.createSession(1, 10, 'POS Web');
    const staffASession = await service.createSession(1, 20, 'POS Web');
    const staffBSession = await service.createSession(1, 21, 'POS Web');

    expect(ownerSession.code).not.toBe(staffASession.code);
    expect(staffASession.code).not.toBe(staffBSession.code);

    // Reusing session for same (storeId, userId) returns the exact existing code
    const ownerReuse = await service.createSession(1, 10, 'POS Web');
    expect(ownerReuse.code).toBe(ownerSession.code);

    // Listing by userId returns only that user's session
    expect(service.listSessions(1, 10).map((s) => s.code)).toEqual([ownerSession.code]);
    expect(service.listSessions(1, 20).map((s) => s.code)).toEqual([staffASession.code]);
    expect(service.listSessions(1, 21).map((s) => s.code)).toEqual([staffBSession.code]);

    const ownerSseRes = { write: jest.fn(), end: jest.fn() } as any;
    const staffASseRes = { write: jest.fn(), end: jest.fn() } as any;
    service.registerSseClient(ownerSession.code, 1, ownerSseRes);
    service.registerSseClient(staffASession.code, 1, staffASseRes);

    (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
      id: 99,
      productId: 50,
      sku: 'SP1',
      name: 'Nước suối',
      sellingPrice: 6000,
      product: { id: 50, name: 'Nước suối', code: 'SP1', imageUrl: null },
    });

    // Staff A scans -> pushed ONLY to Staff A's POS web SSE stream, NOT Owner's
    await service.processScan(staffASession.code, '893000111', 1);

    expect(staffASseRes.write).toHaveBeenCalledTimes(1);
    expect(staffASseRes.write.mock.calls[0][0]).toContain('event: scan');
    expect(staffASseRes.write.mock.calls[0][0]).toContain('"sku":"SP1"');
    expect(ownerSseRes.write).not.toHaveBeenCalled();

    service.closeSession(ownerSession.code, 1);
    service.closeSession(staffASession.code, 1);
    service.closeSession(staffBSession.code, 1);
  });
});
