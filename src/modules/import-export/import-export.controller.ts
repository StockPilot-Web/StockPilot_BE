import { Request, Response, NextFunction } from 'express';
import { ImportExportService } from './import-export.service';

const service = new ImportExportService();

function sendCsvResponse(res: Response, filename: string, csv: string) {
  const withBom = csv.startsWith('\uFEFF') ? csv : `\uFEFF${csv}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.status(200).send(withBom);
}

export class ImportExportController {
  async preview(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const userId = req.user!.userId;
      const result = await service.previewImport(storeId, userId, req.body);
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  }


  async commit(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const userId = req.user!.userId;
      const result = await service.commitImport(storeId, userId, req.body);
      return res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  async exportProducts(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportProductsCsv(storeId, req.user?.role);
      return sendCsvResponse(res, 'products.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportInventory(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportInventoryCsv(storeId, req.user?.role);
      return sendCsvResponse(res, 'inventory.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportOrdersCsv(storeId);
      return sendCsvResponse(res, 'orders.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportSales(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportSalesCsv(storeId);
      return sendCsvResponse(res, 'sales.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportReturns(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportReturnsCsv(storeId);
      return sendCsvResponse(res, 'returns.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportDecisionReport(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportDecisionReportCsv(storeId);
      return sendCsvResponse(res, 'decision_report.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportAlerts(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportAlertsCsv(storeId, req.user?.role);
      return sendCsvResponse(res, 'smart_alerts.csv', csv);
    } catch (error) {
      next(error);
    }
  }

  async exportPricingRecommendations(req: Request, res: Response, next: NextFunction) {
    try {
      const storeId = req.user!.storeId!;
      const csv = await service.exportPricingRecommendationsCsv(storeId);
      return sendCsvResponse(res, 'pricing_recommendations.csv', csv);
    } catch (error) {
      next(error);
    }
  }
}
