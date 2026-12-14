import { Role } from '@prisma/client';
import { Router } from 'express';
import { authMiddleware } from '../../common/middleware/auth';
import { requireRole, requireStoreScope } from '../../common/middleware/rbac';
import { validate } from '../../common/middleware/validate';
import { NotificationController } from './notification.controller';
import { notificationIdParamSchema, notificationListQuerySchema, notificationSettingsSchema } from './notification.schema';

export const notificationRouter = Router();
const controller = new NotificationController();
const storeOperatorRoles = [Role.SHOP_OWNER, Role.WAREHOUSE_STAFF];

notificationRouter.use(authMiddleware);
notificationRouter.use(requireStoreScope);
notificationRouter.use(requireRole(...storeOperatorRoles));

notificationRouter.post('/push-token', (req, res, next) => controller.registerPushToken(req, res, next));
notificationRouter.delete('/push-token', (req, res, next) => controller.unregisterPushToken(req, res, next));
notificationRouter.post('/test-push', requireRole(Role.SHOP_OWNER), (req, res, next) => controller.testPush(req, res, next));
notificationRouter.get('/restock-proposals', requireRole(Role.SHOP_OWNER), (req, res, next) =>
  controller.listRestockProposals(req, res, next)
);
notificationRouter.post('/restock-proposals/:id/approve', requireRole(Role.SHOP_OWNER), (req, res, next) =>
  controller.approveRestockProposal(req, res, next)
);
notificationRouter.post('/restock-proposals/:id/reject', requireRole(Role.SHOP_OWNER), (req, res, next) =>
  controller.rejectRestockProposal(req, res, next)
);
notificationRouter.get('/settings', requireRole(Role.SHOP_OWNER), (req, res, next) => controller.getSettings(req, res, next));
notificationRouter.put('/settings', requireRole(Role.SHOP_OWNER), validate({ body: notificationSettingsSchema }), (req, res, next) => controller.updateSettings(req, res, next));
notificationRouter.get('/', validate({ query: notificationListQuerySchema }), (req, res, next) =>
  controller.list(req, res, next)
);
notificationRouter.post('/read-all', (req, res, next) => controller.markAllRead(req, res, next));
notificationRouter.post('/:id/read', validate({ params: notificationIdParamSchema }), (req, res, next) =>
  controller.markRead(req, res, next)
);

