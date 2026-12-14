import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { prisma } from './config/db';
import { requestIdMiddleware } from './common/middleware/request-id';
import { sensitiveFieldsMiddleware } from './common/middleware/sensitive-fields';
import { errorHandler } from './common/middleware/error-handler';
import { requestLoggerMiddleware } from './common/middleware/request-logger';
import { tenantResolverMiddleware } from './common/middleware/tenant';
import { ipBlockMiddleware } from './common/middleware/ip-block';
import { createSignupRateLimiter } from './common/middleware/signup-rate-limit';
import { logger } from './common/logger';

// Routers
import { authRouter } from './modules/auth/auth.routes';
import { userRouter } from './modules/users/user.routes';
import { categoryRouter } from './modules/categories/category.routes';
import { productRouter } from './modules/products/product.routes';
import { inventoryRouter } from './modules/inventory/inventory.routes';
import { orderRouter } from './modules/orders/order.routes';
import { returnRouter } from './modules/returns/return.routes';
import { analyticsRouter } from './modules/analytics/analytics.routes';
import { importRouter } from './modules/import-export/import.routes';
import { exportRouter } from './modules/import-export/export.routes';
import { historicalSalesRouter } from './modules/historical-sales/historical-sales.routes';
import { decisionEngineRouter } from './modules/decision-engine/decision-engine.routes';
import { alertRouter } from './modules/alerts/alert.routes';
import { pricingRouter } from './modules/pricing/pricing.routes';
import { assistantRouter } from './modules/assistant/assistant.routes';
import { stockTakeRouter } from './modules/stock-takes/stock-take.routes';
import { notificationRouter } from './modules/notifications/notification.routes';
import { storePaymentConfigRouter } from './modules/store-payment-config/store-payment-config.routes';
import { posRouter } from './modules/pos/pos.routes';
import { auditLogRouter } from './modules/audit-logs/audit-log.routes';
import { uploadRouter } from './modules/upload/upload.routes';
import { scannerRouter } from './modules/scanner/scanner.routes';
import { publicRouter } from './modules/public/public.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { adminOpsRouter } from './modules/admin-ops/admin-ops.routes';
import { storeDataRouter } from './modules/store-data/store-data.routes';
import { taxSupportRouter } from './modules/tax-support/tax-support.routes';
import { adminSupportRouter, supportRouter } from './modules/support/support.routes';

export interface CreateAppOptions {
  /** Check the admin IP blocklist on every request. Default: on, except in automated tests. */
  ipBlock?: boolean;
  /** Per-IP limit for account creation; false disables it. Default: env values, off in automated tests. */
  signupRateLimit?: { windowMs: number; max: number } | false;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const isTest = env.NODE_ENV === 'test';
  const ipBlockEnabled = options.ipBlock ?? !isTest;
  const signupRateLimit =
    options.signupRateLimit ?? (isTest ? false : { windowMs: env.SIGNUP_RATE_LIMIT_WINDOW_MS, max: env.SIGNUP_RATE_LIMIT_MAX });

  app.set('trust proxy', env.TRUST_PROXY);

  // Security Headers
  app.use(helmet());

  const corsOrigins = env.CORS_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean);

  // CORS Policy
  app.use(
    cors({
      origin:
        env.NODE_ENV === 'production'
          ? (origin, callback) => {
              if (!origin) return callback(null, true);
              if (
                corsOrigins.includes(origin) ||
                origin.endsWith('.vercel.app') ||
                origin.startsWith('http://localhost') ||
                origin.startsWith('http://127.0.0.1') ||
                origin === 'https://taphoasandg.com' ||
                origin.endsWith('.taphoasandg.com') ||
                origin === 'https://stockpilot.name.vn' ||
                origin.endsWith('.stockpilot.name.vn') ||
                (env.TENANT_ROOT_DOMAIN && (origin === `https://${env.TENANT_ROOT_DOMAIN}` || origin.endsWith(`.${env.TENANT_ROOT_DOMAIN}`))) ||
                corsOrigins.some((allowed) => {
                  if (allowed.includes('*')) {
                    const regex = new RegExp('^' + allowed.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');
                    return regex.test(origin);
                  }
                  return false;
                })
              ) {
                return callback(null, true);
              }
              return callback(new Error('Not allowed by CORS'));
            }
          : true,
      credentials: true,
    })
  );

  // Request ID must be assigned before body parsing so parser failures also carry a traceable ID.
  app.use(requestIdMiddleware);

  // Body Parsing limits
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Request telemetry and sensitive data masking
  app.use(requestLoggerMiddleware);
  // Blocked IPs are rejected here (after the logger, so they still show up in IP activity).
  if (ipBlockEnabled) app.use(ipBlockMiddleware);
  app.use(sensitiveFieldsMiddleware);

  // Root ping endpoint
  app.get('/', (req, res) => {
    return res.status(200).json({
      status: 'OK',
      service: 'StockPilot Backend Core API',
      version: '1.0.0',
    });
  });

  // URL rewrite fallback: automatically map root-relative routes (e.g. /auth/login) to /api/v1/*
  app.use((req, res, next) => {
    if (!req.url.startsWith('/api/v1') && req.url !== '/' && !req.url.startsWith('/health')) {
      if (req.url.startsWith('/api/')) {
        req.url = req.url.replace(/^\/api\//, '/api/v1/');
      } else {
        req.url = `/api/v1${req.url.startsWith('/') ? '' : '/'}${req.url}`;
      }
    }
    next();
  });

  // Rate Limiting (Production only)
  if (env.NODE_ENV === 'production') {
    const generalLimiter = rateLimit({
      windowMs: env.GENERAL_RATE_LIMIT_WINDOW_MS,
      max: env.GENERAL_RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (req, res) =>
        res.status(429).json({
          success: false,
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many requests, please try again later.',
            requestId: (req as any).requestId,
          },
        }),
    });
    app.use('/api/', generalLimiter);

    const authLimiter = rateLimit({
      windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
      max: env.AUTH_RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      handler: (req, res) =>
        res.status(429).json({
          success: false,
          error: {
            code: 'AUTH_RATE_LIMIT_EXCEEDED',
            message: 'Too many authentication attempts, please try again later.',
            requestId: (req as any).requestId,
          },
        }),
    });

    const refreshLimiter = rateLimit({
      windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
      max: Math.max(env.AUTH_RATE_LIMIT_MAX * 12, 120),
      standardHeaders: true,
      legacyHeaders: false,
      handler: (req, res) =>
        res.status(429).json({
          success: false,
          error: {
            code: 'AUTH_RATE_LIMIT_EXCEEDED',
            message: 'Too many token refresh attempts, please try again later.',
            requestId: (req as any).requestId,
          },
        }),
    });

    app.use('/api/v1/auth/login', authLimiter);
    app.use('/api/v1/auth/refresh', refreshLimiter);
    app.use('/api/v1/auth/forgot-password', authLimiter);
    app.use('/api/v1/auth/verify-otp', authLimiter);
    app.use('/api/v1/auth/reset-password', authLimiter);
    app.use('/api/v1/scanner/pair', authLimiter);
  }

  // Health check endpoints
  app.get('/api/v1/health', (req, res) => {
    return res.status(200).json({
      status: 'OK',
      timestamp: new Date().toISOString(),
      service: 'StockPilot Backend Core API',
      version: '1.0.0',
    });
  });

  app.get('/api/v1/health/live', (req, res) => {
    return res.status(200).json({ status: 'ALIVE' });
  });

  app.get('/api/v1/health/ready', async (req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return res.status(200).json({ status: 'READY', database: 'CONNECTED' });
    } catch (error) {
      logger.warn('readiness_check_failed', {
        requestId: (req as any).requestId,
        error,
      });
      return res.status(503).json({ status: 'UNREADY', database: 'DISCONNECTED' });
    }
  });

  app.use(tenantResolverMiddleware);

  // Module routes
  // Anti-spam for the public consultation form (all environments except automated tests).
  if (env.NODE_ENV !== 'test') {
    app.use(
      '/api/v1/public/leads',
      rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 5,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (req, res) =>
          res.status(429).json({
            success: false,
            error: {
              code: 'RATE_LIMITED',
              message: 'Bạn đã gửi quá nhiều yêu cầu. Vui lòng thử lại sau 15 phút hoặc gọi hotline.',
              requestId: (req as any).requestId,
            },
          }),
      })
    );
  }
  app.use('/api/v1/public', publicRouter);
  if (signupRateLimit) {
    // Separate counters so resending an OTP does not use up the register attempts.
    app.use('/api/v1/auth/send-register-otp', createSignupRateLimiter(signupRateLimit));
    app.use('/api/v1/auth/register', createSignupRateLimiter(signupRateLimit));
  }
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/users', userRouter);
  app.use('/api/v1/categories', categoryRouter);
  app.use('/api/v1/products', productRouter);
  app.use('/api/v1/inventory', inventoryRouter);
  app.use('/api/v1/orders', orderRouter);
  app.use('/api/v1/returns', returnRouter);
  app.use('/api/v1/analytics', analyticsRouter);
  app.use('/api/v1/import/historical-sales', historicalSalesRouter);
  app.use('/api/v1/import', importRouter);
  app.use('/api/v1/export', exportRouter);
  app.use('/api/v1/historical-sales', historicalSalesRouter);
  app.use('/api/v1/decision-engine', decisionEngineRouter);
  app.use('/api/v1/alerts', alertRouter);
  app.use('/api/v1/recommendations', pricingRouter);
  app.use('/api/v1/pricing', pricingRouter);
  app.use('/api/v1/assistant', assistantRouter);
  app.use('/api/v1/stock-takes', stockTakeRouter);
  app.use('/api/v1/notifications', notificationRouter);
  app.use('/api/v1/store/payment-config', storePaymentConfigRouter);
  app.use('/api/v1/store-payment-config', storePaymentConfigRouter);
  app.use('/api/v1/pos', posRouter);
  app.use('/api/v1/admin/support', adminSupportRouter);
  app.use('/api/v1/admin/ops', adminOpsRouter);
  app.use('/api/v1/store-data', storeDataRouter);
  app.use('/api/v1/tax-support', taxSupportRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use('/api/v1/support', supportRouter);
  app.use('/api/v1/audit-logs', auditLogRouter);
  app.use('/api/v1/upload', uploadRouter);
  app.use('/api/v1/scanner', scannerRouter);

  // Centralized Error Handling
  app.use(errorHandler);

  return app;
}
