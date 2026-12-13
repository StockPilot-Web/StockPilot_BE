import crypto from 'crypto';
import { AuthService } from '../../src/modules/auth/auth.service';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { generateRefreshToken, hashToken } from '../../src/common/utils/jwt';
import { hashPassword } from '../../src/common/utils/password';
import { SystemSettingsService } from '../../src/common/services/system-settings.service';
import { SignupEmailPolicyService } from '../../src/common/services/signup-email-policy.service';
import { LoginGuardService } from '../../src/common/services/login-guard.service';
import { TwoFactorService } from '../../src/common/services/two-factor.service';
import { AuditLogService } from '../../src/common/services/audit-log.service';
import * as emailService from '../../src/common/services/email.service';
import { env } from '../../src/config/env';

function createMockPrisma() {
  const tx: any = {
    registrationOtp: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    store: {
      create: jest.fn().mockResolvedValue({ id: 10, name: 'Shop A', code: 'shop-a', isActive: true }),
      update: jest.fn().mockResolvedValue({ id: 10, name: 'Shop Updated', phone: '0909111222' }),
    },
    warehouse: {
      create: jest.fn().mockResolvedValue({ id: 20, storeId: 10, name: 'Kho Mặc Định', isDefault: true }),
    },
    user: {
      create: jest.fn().mockResolvedValue({
        id: 1,
        email: 'owner@example.com',
        fullName: 'Owner A',
        role: 'SHOP_OWNER',
        storeId: 10,
        isActive: true,
      }),
      update: jest.fn().mockResolvedValue({
        id: 1,
        email: 'owner@example.com',
        fullName: 'Owner Updated',
        role: 'SHOP_OWNER',
        isActive: true,
        storeId: 10,
        updatedAt: new Date(),
      }),
      findUnique: jest.fn().mockResolvedValue({ storeId: 10 }),
    },
    authSession: {
      create: jest.fn().mockResolvedValue({ id: 100 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    passwordResetToken: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
  };

  const prisma: any = {
    ...tx,
    registrationOtp: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 5 }),
      update: jest.fn().mockResolvedValue({ id: 5 }),
    },
    user: {
      ...tx.user,
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    store: {
      ...tx.store,
      findUnique: jest.fn().mockResolvedValue(null),
    },
    passwordResetToken: {
      ...tx.passwordResetToken,
      create: jest.fn().mockResolvedValue({ id: 7 }),
    },
    authSession: {
      ...tx.authSession,
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
    __tx: tx,
  };

  return prisma;
}

describe('AuthService & AuthController comprehensive coverage', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('sendRegisterOtp & registerOwner', () => {
    it('blocks signup when signup.enabled is false', async () => {
      const prisma = createMockPrisma();
      jest.spyOn(SystemSettingsService, 'get').mockResolvedValue(false as any);
      const svc = new AuthService(prisma);

      await expect(
        svc.sendRegisterOtp({ email: 'a@b.com', fullName: 'User', storeCode: 'shop-a' } as any)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('validates existing user, invalid/existing storeCode, and sends register OTP', async () => {
      const prisma = createMockPrisma();
      jest.spyOn(SystemSettingsService, 'get').mockResolvedValue(true as any);
      jest.spyOn(SignupEmailPolicyService, 'assertAllowed').mockResolvedValue(undefined);
      jest.spyOn(emailService, 'sendRegisterOtpEmail').mockResolvedValue({ sent: true, simulated: false });
      const svc = new AuthService(prisma);

      prisma.user.findUnique.mockResolvedValueOnce({ id: 1 });
      await expect(
        svc.sendRegisterOtp({ email: 'dup@b.com', fullName: 'User', storeCode: 'shop-a' } as any)
      ).rejects.toMatchObject({ statusCode: 409 });

      prisma.user.findUnique.mockResolvedValueOnce(null);
      await expect(
        svc.sendRegisterOtp({ email: 'ok@b.com', fullName: 'User', storeCode: 'admin' } as any)
      ).rejects.toMatchObject({ statusCode: 400 });

      prisma.user.findUnique.mockResolvedValueOnce(null);
      prisma.store.findUnique.mockResolvedValueOnce({ id: 99 });
      await expect(
        svc.sendRegisterOtp({ email: 'ok@b.com', fullName: 'User', storeCode: 'shop-a' } as any)
      ).rejects.toMatchObject({ statusCode: 409 });

      prisma.user.findUnique.mockResolvedValueOnce(null);
      prisma.store.findUnique.mockResolvedValueOnce(null);
      const res = await svc.sendRegisterOtp({ email: 'ok@b.com', fullName: 'User', storeCode: 'shop-a' } as any);
      expect(res.emailSent).toBe(true);
      expect(res.otp).toHaveLength(6);
    });

    it('handles OTP verification failures, 5-attempt lockout, P2002 race, and successful owner registration', async () => {
      const prisma = createMockPrisma();
      jest.spyOn(SystemSettingsService, 'get').mockResolvedValue(true as any);
      jest.spyOn(SignupEmailPolicyService, 'assertAllowed').mockResolvedValue(undefined);
      jest.spyOn(AuditLogService, 'create').mockResolvedValue(undefined as any);
      const svc = new AuthService(prisma);

      const baseInput: any = {
        email: 'owner@example.com',
        password: 'Password123!',
        fullName: 'Owner A',
        storeName: 'Shop A',
        storeCode: 'shop-a',
        phone: '0909123456',
        address: 'Da Nang',
        otp: '123456',
      };

      // Missing OTP record
      prisma.registrationOtp.findFirst.mockResolvedValueOnce(null);
      await expect(svc.registerOwner(baseInput)).rejects.toMatchObject({ statusCode: 400 });

      // Wrong OTP (attempt 1 -> 4 remaining)
      prisma.registrationOtp.findFirst.mockResolvedValueOnce({
        id: 5,
        otpHash: hashToken('999999'),
        fullName: 'Owner A',
        storeCode: 'shop-a',
        attempts: 0,
      });
      await expect(svc.registerOwner(baseInput)).rejects.toThrow(/còn 4 lần thử/);

      // Wrong OTP 5th attempt -> revokes OTP
      prisma.registrationOtp.findFirst.mockResolvedValueOnce({
        id: 5,
        otpHash: hashToken('999999'),
        fullName: 'Owner A',
        storeCode: 'shop-a',
        attempts: 4,
      });
      await expect(svc.registerOwner(baseInput)).rejects.toThrow(/quá 5 lần/);

      // Valid OTP -> happy path
      prisma.registrationOtp.findFirst.mockResolvedValue({
        id: 5,
        otpHash: hashToken('123456'),
        fullName: 'Owner A',
        storeCode: 'shop-a',
        attempts: 0,
      });
      const created = await svc.registerOwner(baseInput, { ipAddress: '127.0.0.1', userAgent: 'Jest' });
      expect(created.user.email).toBe('owner@example.com');
      expect(created.tokens.accessToken).toBeTruthy();

      // P2002 unique constraint race
      prisma.$transaction.mockRejectedValueOnce({ code: 'P2002' });
      await expect(svc.registerOwner(baseInput)).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  describe('login, refreshToken, logout, profile, store & password management', () => {
    it('covers login failure branches, ADMIN 2FA, and successful login', async () => {
      const prisma = createMockPrisma();
      jest.spyOn(LoginGuardService.prototype, 'assertNotLocked').mockResolvedValue(undefined);
      jest.spyOn(LoginGuardService.prototype, 'recordFailure').mockResolvedValue(undefined);
      jest.spyOn(TwoFactorService.prototype, 'verifyLoginSecondFactor').mockResolvedValue(undefined);
      jest.spyOn(AuditLogService, 'create').mockResolvedValue(undefined as any);
      const svc = new AuthService(prisma);

      const pwHash = await hashPassword('Secret123!');

      // Unknown user
      prisma.user.findUnique.mockResolvedValueOnce(null);
      await expect(svc.login({ email: 'no@b.com', password: 'x' } as any)).rejects.toMatchObject({ statusCode: 401 });

      // Inactive store with correct password
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 1,
        email: 'owner@example.com',
        isActive: true,
        storeId: 10,
        store: { id: 10, isActive: false },
        passwordHash: pwHash,
      });
      await expect(svc.login({ email: 'owner@example.com', password: 'Secret123!' } as any)).rejects.toMatchObject({
        statusCode: 401,
        message: expect.stringContaining('tạm khóa'),
      });

      // Inactive user with correct password
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 2,
        email: 'staff@example.com',
        isActive: false,
        storeId: 10,
        store: { id: 10, isActive: true },
        passwordHash: pwHash,
      });
      await expect(svc.login({ email: 'staff@example.com', password: 'Secret123!' } as any)).rejects.toMatchObject({
        statusCode: 401,
        message: expect.stringContaining('đã bị khóa'),
      });

      // Inactive user with wrong password still returns generic message
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 2,
        email: 'staff@example.com',
        isActive: false,
        storeId: 10,
        store: { id: 10, isActive: true },
        passwordHash: pwHash,
      });
      await expect(svc.login({ email: 'staff@example.com', password: 'WrongPassword' } as any)).rejects.toMatchObject({
        statusCode: 401,
        message: 'Tài khoản hoặc mật khẩu không chính xác',
      });

      // Wrong password
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 1,
        email: 'owner@example.com',
        isActive: true,
        storeId: 10,
        store: { id: 10, isActive: true },
        passwordHash: pwHash,
      });
      await expect(svc.login({ email: 'owner@example.com', password: 'WrongPassword' } as any)).rejects.toMatchObject({
        statusCode: 401,
      });

      // Admin 2FA + success
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 99,
        email: 'admin@stockpilot.vn',
        fullName: 'Admin',
        role: 'ADMIN',
        isActive: true,
        storeId: null,
        store: null,
        passwordHash: pwHash,
      });
      const adminRes = await svc.login({ email: 'admin@stockpilot.vn', password: 'Secret123!', otpCode: '123456' } as any);
      expect(adminRes.user.role).toBe('ADMIN');
    });

    it('covers refreshToken replay/expiry/inactive/rotation and logout', async () => {
      const prisma = createMockPrisma();
      const svc = new AuthService(prisma);

      // Invalid token string
      await expect(svc.refreshToken('bad.token')).rejects.toMatchObject({ statusCode: 401 });

      const validRefresh = generateRefreshToken({
        userId: 1,
        email: 'owner@example.com',
        role: 'SHOP_OWNER',
        storeId: 10,
      });

      // Session missing
      prisma.authSession.findUnique.mockResolvedValueOnce(null);
      await expect(svc.refreshToken(validRefresh)).rejects.toMatchObject({ statusCode: 401 });

      // Revoked session -> replay detection
      prisma.authSession.findUnique.mockResolvedValueOnce({
        id: 50,
        userId: 1,
        revokedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(svc.refreshToken(validRefresh)).rejects.toMatchObject({ statusCode: 401 });
      expect(prisma.authSession.updateMany).toHaveBeenCalled();

      // Expired session
      prisma.authSession.findUnique.mockResolvedValueOnce({
        id: 51,
        userId: 1,
        revokedAt: null,
        expiresAt: new Date(Date.now() - 60_000),
      });
      await expect(svc.refreshToken(validRefresh)).rejects.toMatchObject({ statusCode: 401 });

      // Inactive user
      prisma.authSession.findUnique.mockResolvedValueOnce({
        id: 52,
        userId: 1,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        user: { id: 1, isActive: false },
      });
      await expect(svc.refreshToken(validRefresh)).rejects.toMatchObject({ statusCode: 401 });

      // Parallel rotation race (revokeResult.count === 0)
      prisma.authSession.findUnique.mockResolvedValueOnce({
        id: 53,
        userId: 1,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        user: { id: 1, email: 'owner@example.com', role: 'SHOP_OWNER', storeId: 10, isActive: true, store: { isActive: true } },
      });
      prisma.__tx.authSession.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(svc.refreshToken(validRefresh)).rejects.toMatchObject({ statusCode: 401 });

      // Happy rotation
      prisma.authSession.findUnique.mockResolvedValueOnce({
        id: 54,
        userId: 1,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        userAgent: 'UA',
        ipAddress: '1.1.1.1',
        user: { id: 1, email: 'owner@example.com', role: 'SHOP_OWNER', storeId: 10, isActive: true, store: { isActive: true } },
      });
      prisma.__tx.authSession.updateMany.mockResolvedValueOnce({ count: 1 });
      const rotated = await svc.refreshToken(validRefresh);
      expect(rotated.accessToken).toBeTruthy();

      // Logout single & all
      await expect(svc.logout(1, validRefresh)).resolves.toEqual({ success: true });
      await expect(svc.logout(1)).resolves.toEqual({ success: true });
    });

    it('covers getMe, updateMe, forgotPassword, verifyOtp, resetPassword, updateStore, and changePassword', async () => {
      const prisma = createMockPrisma();
      jest.spyOn(emailService, 'sendPasswordResetOtpEmail').mockResolvedValue({ sent: true, simulated: false });
      jest.spyOn(AuditLogService, 'create').mockResolvedValue(undefined as any);
      const svc = new AuthService(prisma);

      // getMe & updateMe
      prisma.user.findUnique.mockResolvedValueOnce(null);
      await expect(svc.getMe(1)).rejects.toMatchObject({ statusCode: 401 });

      prisma.user.findUnique.mockResolvedValueOnce({ id: 1, email: 'owner@example.com', isActive: true });
      await expect(svc.getMe(1)).resolves.toMatchObject({ id: 1 });

      const updatedProfile = await svc.updateMe(1, { fullName: 'New Name', phone: '0909000111' } as any);
      expect(updatedProfile.fullName).toBe('Owner Updated');
      expect(prisma.__tx.store.update).toHaveBeenCalled();

      // forgotPassword by phone (not found vs found)
      prisma.user.findFirst.mockResolvedValueOnce(null);
      const silentForgot = await svc.forgotPassword({ phone: '+84 909 111 222' } as any);
      expect(silentForgot.expiresAt).toBeInstanceOf(Date);

      const activeOwner = {
        id: 1,
        email: 'owner@example.com',
        fullName: 'Owner',
        isActive: true,
        storeId: 10,
        store: { id: 10, isActive: true },
      };
      prisma.user.findUnique.mockResolvedValueOnce(activeOwner);
      const forgotRes: any = await svc.forgotPassword({ email: 'owner@example.com' } as any);
      expect(forgotRes.otp).toHaveLength(6);

      // verifyOtp
      const expiresAt = new Date(Date.now() + 10 * 60_000);
      const otp = '654321';
      const sig = crypto
        .createHmac('sha256', env.JWT_SECRET || 'stockpilot_secret')
        .update(`1:${otp}:${expiresAt.getTime()}`)
        .digest('hex');
      const rawResetToken = `${otp}.${sig}`;
      const tokenRecord = { id: 77, userId: 1, tokenHash: hashToken(rawResetToken), expiresAt, usedAt: null };

      prisma.user.findUnique.mockResolvedValueOnce(activeOwner);
      prisma.passwordResetToken.findFirst.mockResolvedValueOnce(tokenRecord);
      await expect(svc.verifyOtp({ email: 'owner@example.com', otp: '000000' } as any)).rejects.toMatchObject({
        statusCode: 400,
      });

      prisma.user.findUnique.mockResolvedValueOnce(activeOwner);
      prisma.passwordResetToken.findFirst.mockResolvedValueOnce(tokenRecord);
      const verified = await svc.verifyOtp({ email: 'owner@example.com', otp } as any);
      expect(verified.valid).toBe(true);

      // resetPassword via token & via email+otp & missing args
      await expect(svc.resetPassword({ newPassword: 'NewPassword123!' } as any)).rejects.toMatchObject({
        statusCode: 400,
      });

      prisma.__tx.passwordResetToken.findUnique.mockResolvedValueOnce({
        ...tokenRecord,
        user: activeOwner,
      });
      await expect(
        svc.resetPassword({ token: rawResetToken, newPassword: 'NewPassword123!' } as any)
      ).resolves.toEqual({ success: true });

      prisma.user.findUnique.mockResolvedValueOnce(activeOwner);
      prisma.__tx.passwordResetToken.findFirst.mockResolvedValueOnce(tokenRecord);
      await expect(
        svc.resetPassword({ email: 'owner@example.com', otp, newPassword: 'NewPassword123!' } as any)
      ).resolves.toEqual({ success: true });

      // updateStore
      prisma.user.findUnique.mockResolvedValueOnce({ id: 1, storeId: null });
      await expect(svc.updateStore(1, { storeName: 'X' })).rejects.toMatchObject({ statusCode: 400 });

      prisma.user.findUnique.mockResolvedValueOnce({ id: 1, storeId: 10, store: { id: 10 } });
      const storeUpdated = await svc.updateStore(1, { storeName: 'Shop Updated', phone: '0909111222', address: 'HCM' });
      expect(storeUpdated.success).toBe(true);

      // changePassword
      const oldHash = await hashPassword('OldPass123!');
      prisma.user.findUnique.mockResolvedValueOnce(null);
      await expect(svc.changePassword(1, { oldPassword: 'a', newPassword: 'b' })).rejects.toMatchObject({
        statusCode: 401,
      });

      prisma.user.findUnique.mockResolvedValueOnce({ id: 1, passwordHash: oldHash });
      await expect(svc.changePassword(1, { oldPassword: 'wrong', newPassword: 'NewPassword123!' })).rejects.toMatchObject({
        statusCode: 400,
      });

      prisma.user.findUnique.mockResolvedValueOnce({ id: 1, passwordHash: oldHash });
      await expect(svc.changePassword(1, { oldPassword: 'OldPass123!', newPassword: 'short' })).rejects.toMatchObject({
        statusCode: 400,
      });

      prisma.user.findUnique.mockResolvedValueOnce({ id: 1, storeId: 10, passwordHash: oldHash });
      const changed = await svc.changePassword(1, { oldPassword: 'OldPass123!', newPassword: 'NewPassword123!' });
      expect(changed.success).toBe(true);
    });
  });

  describe('AuthController HTTP handlers', () => {
    it('dispatches all AuthController endpoints and forwards errors to next()', async () => {
      const controller = new AuthController();
      const mockSvc: any = {
        sendRegisterOtp: jest.fn().mockResolvedValue({ expiresAt: new Date() }),
        registerOwner: jest.fn().mockResolvedValue({ user: { id: 1 } }),
        login: jest.fn().mockResolvedValue({ tokens: {} }),
        refreshToken: jest.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'r' }),
        logout: jest.fn().mockResolvedValue({ success: true }),
        getMe: jest.fn().mockResolvedValue({ id: 1 }),
        updateMe: jest.fn().mockResolvedValue({ id: 1 }),
        forgotPassword: jest.fn().mockResolvedValue({ expiresAt: new Date() }),
        verifyOtp: jest.fn().mockResolvedValue({ valid: true }),
        resetPassword: jest.fn().mockResolvedValue({ success: true }),
        updateStore: jest.fn().mockResolvedValue({ store: { id: 10 } }),
        changePassword: jest.fn().mockResolvedValue({ message: 'OK' }),
      };
      (controller as any).authService = mockSvc;

      const makeRes = () => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        return res;
      };
      const reqBase: any = {
        ip: '127.0.0.1',
        headers: { 'user-agent': 'Jest' },
        socket: { remoteAddress: '127.0.0.1' },
        user: { userId: 1, storeId: 10, role: 'SHOP_OWNER' },
        body: { refreshToken: 'rt', phone: '0909111222' },
      };
      const next = jest.fn();

      await controller.sendRegisterOtp(reqBase, makeRes(), next);
      await controller.register(reqBase, makeRes(), next);
      await controller.login(reqBase, makeRes(), next);
      await controller.refreshToken(reqBase, makeRes(), next);
      await controller.logout(reqBase, makeRes(), next);
      await controller.getMe(reqBase, makeRes(), next);
      await controller.updateMe(reqBase, makeRes(), next);
      await controller.forgotPassword(reqBase, makeRes(), next);
      await controller.verifyOtp(reqBase, makeRes(), next);
      await controller.resetPassword(reqBase, makeRes(), next);
      await controller.updateStore(reqBase, makeRes(), next);
      await controller.changePassword(reqBase, makeRes(), next);
      expect(next).not.toHaveBeenCalled();

      const boom = new Error('boom');
      mockSvc.login.mockRejectedValueOnce(boom);
      await controller.login(reqBase, makeRes(), next);
      expect(next).toHaveBeenCalledWith(boom);
    });
  });
});
