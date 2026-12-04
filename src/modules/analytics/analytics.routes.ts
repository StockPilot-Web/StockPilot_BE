import { Router } from 'express';
import { AnalyticsController } from './analytics.controller';
import { authMiddleware } from '../../common/middleware/auth';
import { requireRole, requireStoreScope } from '../../common/middleware/rbac';
import { validate } from '../../common/middleware/validate';
import { z } from 'zod';

// Invalid dates used to reach Prisma and return 500; reject them as a 400 instead.
const dateParam = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Ngày không hợp lệ (dùng YYYY-MM-DD)')
  .optional();
const dashboardQuerySchema = z.object({
  timeRange: z.string().max(20).optional(),
  from: dateParam,
  to: dateParam,
});

export const analyticsRouter = Router();
const controller = new AnalyticsController();

analyticsRouter.use(authMiddleware);
analyticsRouter.use(requireStoreScope);
analyticsRouter.use(requireRole('SHOP_OWNER'));

analyticsRouter.get('/dashboard', validate({ query: dashboardQuerySchema }), (req, res, next) => controller.getDashboard(req, res, next));
