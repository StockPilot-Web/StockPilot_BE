import { z } from 'zod';

export const createStaffSchema = z.object({
  fullName: z.string().trim().min(2, 'Họ tên phải có ít nhất 2 ký tự'),
  email: z.string().trim().email('Email không đúng định dạng'),
  avatarUrl: z.string().trim().max(1000, 'URL ảnh đại diện quá dài').nullable().optional(),
  password: z
    .string()
    .min(6, 'Mật khẩu phải có ít nhất 6 ký tự')
    .refine((val) => !/\s/.test(val), {
      message: 'Mật khẩu không được chứa khoảng trắng',
    }),
});

export const updateStaffSchema = z.object({
  fullName: z.string().trim().min(2, 'Họ tên phải có ít nhất 2 ký tự').optional(),
  email: z.string().trim().email('Email không đúng định dạng').optional(),
  avatarUrl: z.string().trim().max(1000, 'URL ảnh đại diện quá dài').nullable().optional(),
  password: z
    .string()
    .min(6, 'Mật khẩu phải có ít nhất 6 ký tự')
    .refine((val) => !/\s/.test(val), {
      message: 'Mật khẩu không được chứa khoảng trắng',
    })
    .optional(),
  isActive: z.boolean().optional(),
}).strict().refine((input) => Object.keys(input).length > 0, {
  message: 'At least one staff field is required',
});

