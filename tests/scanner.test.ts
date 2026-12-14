import os from 'os';
import path from 'path';

process.env.SCANNER_SESSIONS_PATH = path.join(
  os.tmpdir(),
  `stockpilot-scanner-test-${process.pid}-${Date.now()}.json`
);

import request from 'supertest';
import { createApp } from '../src/app';
import { generateAccessToken } from '../src/common/utils/jwt';
import { ScannerService, scannerService } from '../src/modules/scanner/scanner.service';
import { prisma } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  prisma: {
    store: { findFirst: jest.fn(), findUnique: jest.fn() },
    user: { findUnique: jest.fn(), findFirst: jest.fn() },
    stockItem: { findFirst: jest.fn() },
  },
}));

describe('ScannerService - Per-user POS session isolation', () => {
  let service: ScannerService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ScannerService();
    (prisma.store.findFirst as jest.Mock).mockResolvedValue({ id: 1, name: 'Tạp hóa Test', code: 'TEST' });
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
    service.registerSseClient(ownerSession.code, 1, ownerSseRes, 10);
    service.registerSseClient(staffASession.code, 1, staffASseRes, 20);

    (prisma.stockItem.findFirst as jest.Mock).mockResolvedValue({
      id: 99,
      productId: 50,
      sku: 'SP1',
      name: 'Nước suối',
      sellingPrice: 6000,
      product: { id: 50, name: 'Nước suối', code: 'SP1', imageUrl: null },
    });

    // Staff A scans -> pushed ONLY to Staff A's POS web SSE stream, NOT Owner's
    await service.processScan(staffASession.code, '893000111', 1, 20);

    expect(staffASseRes.write).toHaveBeenCalledTimes(1);
    expect(staffASseRes.write.mock.calls[0][0]).toContain('event: scan');
    expect(staffASseRes.write.mock.calls[0][0]).toContain('"sku":"SP1"');
    expect(ownerSseRes.write).not.toHaveBeenCalled();

    service.closeSession(ownerSession.code, 1, 10);
    service.closeSession(staffASession.code, 1, 20);
    service.closeSession(staffBSession.code, 1, 21);
  });
});

describe('SEC-01 Regression - /api/v1/scanner/pair authentication & privilege isolation', () => {
  const app = createApp({ ipBlock: false, signupRateLimit: false });

  const ownerUser = {
    id: 10,
    email: 'owner@test.vn',
    fullName: 'Chủ Shop',
    role: 'SHOP_OWNER' as const,
    storeId: 1,
    isActive: true,
    store: { isActive: true },
  };

  const staffUser = {
    id: 20,
    email: 'staff@test.vn',
    fullName: 'Nhân Viên Kho',
    role: 'WAREHOUSE_STAFF' as const,
    storeId: 1,
    isActive: true,
    store: { isActive: true },
  };

  let ownerToken: string;
  let staffToken: string;
  let ownerCode: string;
  let staffCode: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    (prisma.store.findFirst as jest.Mock).mockResolvedValue({ id: 1, name: 'Tạp hóa Test', code: 'TEST' });
    (prisma.user.findUnique as jest.Mock).mockImplementation(({ where }: any) => {
      if (where.id === ownerUser.id) return Promise.resolve(ownerUser);
      if (where.id === staffUser.id) return Promise.resolve(staffUser);
      return Promise.resolve(null);
    });
    (prisma.user.findFirst as jest.Mock).mockImplementation(({ where }: any) => {
      if (where.id === ownerUser.id) return Promise.resolve(ownerUser);
      if (where.id === staffUser.id) return Promise.resolve(staffUser);
      return Promise.resolve(null);
    });

    ownerToken = generateAccessToken({
      userId: ownerUser.id,
      email: ownerUser.email,
      role: ownerUser.role,
      storeId: ownerUser.storeId,
    });
    staffToken = generateAccessToken({
      userId: staffUser.id,
      email: staffUser.email,
      role: staffUser.role,
      storeId: staffUser.storeId,
    });

    const ownerSession = await scannerService.createSession(1, ownerUser.id, 'Owner POS');
    const staffSession = await scannerService.createSession(1, staffUser.id, 'Staff POS');
    ownerCode = ownerSession.code;
    staffCode = staffSession.code;
  });

  afterEach(() => {
    try {
      scannerService.closeSession(ownerCode, 1, ownerUser.id);
    } catch {
      // session may already be closed by a test
    }
    try {
      scannerService.closeSession(staffCode, 1, staffUser.id);
    } catch {
      // session may already be closed by a test
    }
  });

  it('rejects unauthenticated POST /api/v1/scanner/pair with 401 and never issues a JWT', async () => {
    const res = await request(app).post('/api/v1/scanner/pair').send({ code: ownerCode });

    expect(res.status).toBe(401);
    expect(res.body?.data?.token).toBeUndefined();
  });

  it('blocks WAREHOUSE_STAFF from pairing with SHOP_OWNER POS code (403, no privilege escalation)', async () => {
    const res = await request(app)
      .post('/api/v1/scanner/pair')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ code: ownerCode });

    expect(res.status).toBe(403);
    expect(res.body?.data?.token).toBeUndefined();
  });

  it('blocks WAREHOUSE_STAFF from scanning into or closing SHOP_OWNER POS session (403)', async () => {
    const scanRes = await request(app)
      .post(`/api/v1/scanner/sessions/${ownerCode}/scan`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ barcode: '893000111' });
    expect(scanRes.status).toBe(403);

    const closeRes = await request(app)
      .delete(`/api/v1/scanner/sessions/${ownerCode}`)
      .set('Authorization', `Bearer ${staffToken}`);
    expect(closeRes.status).toBe(403);
  });

  it('allows authenticated users to pair only with their own POS code without minting a new token', async () => {
    const res = await request(app)
      .post('/api/v1/scanner/pair')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ code: staffCode });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.code).toBe(staffCode);
    expect(res.body.data.user.id).toBe(staffUser.id);
    expect(res.body.data.user.role).toBe('WAREHOUSE_STAFF');
    expect(res.body.data.token).toBeUndefined();

    const ownerSelfPair = await request(app)
      .post('/api/v1/scanner/pair')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ code: ownerCode });

    expect(ownerSelfPair.status).toBe(200);
    expect(ownerSelfPair.body.data.code).toBe(ownerCode);
    expect(ownerSelfPair.body.data.token).toBeUndefined();
  });
});
