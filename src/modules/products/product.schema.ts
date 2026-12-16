import { z } from 'zod';

export const MAX_PRODUCT_PRICE = 1_000_000_000;

const stockItemInputSchema = z.object({
  sku: z.string().min(1, 'Mã SP không được để trống'),
  name: z.string().min(1, 'Tên biến thể không được để trống'),
  barcode: z.string().optional(),
  costPrice: z.coerce
    .number()
    .min(0, 'Giá vốn không được âm')
    .max(MAX_PRODUCT_PRICE, 'Giá vốn tối đa không vượt quá 1.000.000.000 đ'),
  sellingPrice: z.coerce
    .number()
    .positive('Giá bán phải lớn hơn 0')
    .max(MAX_PRODUCT_PRICE, 'Giá bán tối đa không vượt quá 1.000.000.000 đ'),
  minStockLevel: z.coerce.number().int().min(0).default(0),
  maxStockLevel: z.coerce.number().int().min(0).default(1000),
}).superRefine((item, ctx) => {
  if (item.minStockLevel > item.maxStockLevel) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['minStockLevel'],
      message: 'minStockLevel must be less than or equal to maxStockLevel',
    });
  }
});

export const createProductSchema = z.object({
  categoryId: z.number().int().optional(),
  categoryCode: z.string().trim().min(1).optional(),
  categoryName: z.string().trim().min(1).optional(),
  name: z.string().min(1, 'Tên sản phẩm không được để trống'),
  code: z.string().min(1, 'Mã sản phẩm không được để trống').regex(/^[A-Za-z0-9_-]+$/, 'Mã sản phẩm chỉ chứa ký tự chữ cái, số, gạch nối hoặc gạch dưới'),
  description: z.string().optional(),
  imageUrl: z.string().optional().or(z.literal('')).nullable(),
  expiryDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày hết hạn phải có định dạng YYYY-MM-DD')
    .optional()
    .or(z.literal(''))
    .nullable(),
  items: z.array(stockItemInputSchema).min(1, 'Sản phẩm phải có ít nhất 1 mã SP/biến thể'),
}).superRefine((input, ctx) => {
  const seen = new Set<string>();
  const seenBarcodes = new Map<string, number>();
  input.items.forEach((item, index) => {
    const normalizedSku = item.sku.trim().toUpperCase();
    if (seen.has(normalizedSku)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['items', index, 'sku'],
        message: 'Duplicate SKU in the same request',
      });
    }
    seen.add(normalizedSku);

    const barcode = item.barcode?.trim();
    if (barcode) {
      const previousIndex = seenBarcodes.get(barcode);
      if (previousIndex !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', index, 'barcode'],
          message: `Mã vạch bị trùng với biến thể ${previousIndex + 1} trong cùng biểu mẫu`,
        });
      } else {
        seenBarcodes.set(barcode, index);
      }
    }
  });
});

export const updateProductSchema = z.object({
  categoryId: z.number().int().nullable().optional(),
  categoryCode: z.string().trim().min(1).optional(),
  categoryName: z.string().trim().min(1).optional(),
  name: z.string().min(1).optional(),
  sku: z.string().trim().min(1).optional(),
  barcode: z.string().trim().optional().or(z.literal('')).nullable(),
  description: z.string().optional().nullable(),
  imageUrl: z.string().optional().or(z.literal('')).nullable(),
  isActive: z.boolean().optional(),
  salePrice: z.coerce
    .number()
    .positive('Giá bán phải lớn hơn 0')
    .max(MAX_PRODUCT_PRICE, 'Giá bán tối đa không vượt quá 1.000.000.000 đ')
    .optional(),
  sellingPrice: z.coerce
    .number()
    .positive('Giá bán phải lớn hơn 0')
    .max(MAX_PRODUCT_PRICE, 'Giá bán tối đa không vượt quá 1.000.000.000 đ')
    .optional(),
  costPrice: z.coerce
    .number()
    .min(0, 'Giá vốn không được âm')
    .max(MAX_PRODUCT_PRICE, 'Giá vốn tối đa không vượt quá 1.000.000.000 đ')
    .optional(),
  minStockLevel: z.coerce.number().int().min(0).optional(),
  alertThreshold: z.coerce.number().int().min(0).optional(),
  expiryDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày hết hạn phải có định dạng YYYY-MM-DD')
    .optional()
    .or(z.literal(''))
    .nullable(),
});
