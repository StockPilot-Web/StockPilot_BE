import { Request, Response, NextFunction } from 'express';
import { PosService } from './pos.service';
import { PosPayosService } from './pos-payos.service';
import { PosMomoService } from './pos-momo.service';

const service = new PosService();
const payosService = new PosPayosService();
const momoService = new PosMomoService();

export class PosController {
  async createSale(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await service.createCashSale(
        req.user!.storeId!,
        req.user!.userId,
        req.body,
        (req as any).idempotencyContext?.effectKey,
        req.user!.role
      );

      return res.status(201).json({
        success: true,
        message: 'POS sale created',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async createPayosLink(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await payosService.createPaymentLink(
        req.user!.storeId!,
        req.user!.userId,
        req.body,
        (req as any).idempotencyContext?.effectKey
      );

      return res.status(201).json({
        success: true,
        message: 'PayOS payment link created',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async checkPayosStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const orderCode = Number(req.params.orderCode);
      const result = await payosService.checkPaymentStatus(req.user!.storeId!, orderCode);

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async handlePayosWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await payosService.handleWebhook(req.body);
      return res.status(200).json({
        error: 0,
        message: 'Webhook processed successfully',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async createMomoPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await momoService.createPayment(
        req.user!.storeId!,
        req.user!.userId,
        req.body,
        (req as any).idempotencyContext?.effectKey
      );

      return res.status(201).json({
        success: true,
        message: 'MoMo QR payment created',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async checkMomoStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const momoOrderId = req.params.momoOrderId;
      const result = await momoService.checkPaymentStatus(req.user!.storeId!, momoOrderId);

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async confirmMomoSuccess(req: Request, res: Response, next: NextFunction) {
    try {
      const momoOrderId = req.params.momoOrderId;
      // Never trust a browser signal as proof of payment. The service verifies MoMo status
      // server-to-server before settling the order and deducting inventory.
      const result = await momoService.checkPaymentStatus(req.user!.storeId!, momoOrderId);

      return res.status(200).json({
        success: true,
        message: 'MoMo payment confirmed successfully',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async handleMomoIpn(req: Request, res: Response, next: NextFunction) {
    try {
      await momoService.handleIpn(req.body || {});
      return res.status(204).send();
    } catch (error) {
      next(error);
    }
  }

  async getMomoConfig(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await momoService.getMomoConfig(req.user!.storeId!);
      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async saveMomoConfig(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await momoService.saveMomoConfig(req.user!.storeId!, req.body);
      return res.status(200).json({
        success: true,
        message: 'Cập nhật cấu hình Ví MoMo thành công',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }
}


