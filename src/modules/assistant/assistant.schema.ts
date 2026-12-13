import { z } from 'zod';

export const explainSkuQuerySchema = z.object({
  stockItemId: z.coerce.number().int().positive(),
  question: z.string().trim().optional(),
});

export const explainPricingQuerySchema = z.object({
  recommendationId: z.coerce.number().int().positive(),
});

export const storeSummaryQuerySchema = z.object({
  timeframeDays: z.coerce.number().int().min(7).max(90).default(30),
});

export const assistantChatBodySchema = z.object({
  question: z.string().trim().min(1, 'Vui lòng nhập câu hỏi').max(1000, 'Câu hỏi tối đa 1000 ký tự'),
  // Clients send null or '' when no product is selected; treat both as absent instead of coercing to 0.
  stockItemId: z.preprocess((value) => (value === null || value === '' ? undefined : value), z.coerce.number().int().positive().optional()),
  conversationId: z.preprocess(
    (value) => (value === null || value === '' ? undefined : value),
    z.string().trim().min(1).max(191).optional()
  ),
});

export const conversationParamSchema = z.object({
  conversationId: z.string().trim().min(1).max(191),
});
