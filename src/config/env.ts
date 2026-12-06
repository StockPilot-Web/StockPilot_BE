import os from 'os';
import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseTrustProxy(value: unknown): boolean | number {
  if (value === undefined || value === '') {
    return false;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  const normalized = String(value).trim().toLowerCase();

  if (normalized === 'true') {
    return true;
  }

  if (normalized === 'false') {
    return false;
  }

  const numericValue = Number(normalized);
  if (Number.isInteger(numericValue) && numericValue >= 0) {
    return numericValue;
  }

  return value as never;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === '' || value === null) {
    return undefined;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  return undefined;
}

function isStrongProductionSecret(value?: string): boolean {
  if (!value || value.length < 32) {
    return false;
  }

  return !/(change-me|changeme|default|stockpilot-secret|secret-key|password|example)/i.test(value);
}

export function isValidAes256Key(value?: string): boolean {
  if (!value) {
    return false;
  }

  const normalized = value.trim();
  if (/^[a-f0-9]{64}$/i.test(normalized)) {
    return true;
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    return false;
  }

  try {
    const decoded = Buffer.from(normalized, 'base64');
    return decoded.length === 32 && decoded.toString('base64') === normalized;
  } catch {
    return false;
  }
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    DATABASE_URL: z.string().optional(),
    JWT_SECRET: z.string().optional(),
    JWT_EXPIRES_IN: z.string().default('1d'),
    JWT_REFRESH_SECRET: z.string().optional(),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    CORS_ORIGIN: z.string().default('*'),
    TENANT_ROOT_DOMAIN: z.string().default('stockpilot.name.vn'),
    TENANT_SUBDOMAIN_REQUIRED: z.preprocess(parseOptionalBoolean, z.boolean().optional()),
    PUBLIC_API_URL: z.string().optional(),
    PAYMENT_CONFIG_ENCRYPTION_KEY: z.string().optional(),
    APP_TIMEZONE: z.string().default('Asia/Ho_Chi_Minh').refine(isValidTimeZone, {
      message: 'APP_TIMEZONE must be a valid IANA timezone name',
    }),
    LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
    TRUST_PROXY: z.preprocess(parseTrustProxy, z.union([z.boolean(), z.number().int().min(0)])).default(false),
    DATABASE_POOL_SIZE: z.coerce.number().int().positive().optional(),
    GENERAL_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
    GENERAL_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60 * 1000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
    // Account creation (/auth/send-register-otp, /auth/register): requests per IP per window, each endpoint.
    SIGNUP_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60 * 60 * 1000),
    SIGNUP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(6),
    REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(65_000),
    HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(66_000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    // Decision Engine triggers. Scheduler defaults to enabled in production only (see decision-scheduler.ts).
    DECISION_SCHEDULER_ENABLED: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false']).optional()),
    DECISION_NIGHTLY_HOUR: z.coerce.number().int().min(0).max(23).default(1),
    DECISION_RECOMPUTE_DEBOUNCE_MS: z.coerce.number().int().min(0).max(60_000).default(500),
    DECISION_RECALCULATE_MAX_SKUS: z.coerce.number().int().min(1).max(5000).default(500),
    // Max SKUs without a snapshot evaluated live per GET /overview; the rest are queued for recompute.
    DECISION_OVERVIEW_MAX_LIVE_SKUS: z.coerce.number().int().min(1).max(5000).default(100),
    // AI Decision Assistant (OpenAI Responses API). Without a key the rule-based assistant answers instead.
    OPENAI_API_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
    OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
    OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
    AI_PROVIDER: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['openai', 'gemini', 'nvidia']).default('gemini')),
    GEMINI_API_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
    GEMINI_MODEL: z.string().default('gemini-3.5-flash'),
    GEMINI_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com/v1beta/openai'),
    NVIDIA_API_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
    NVIDIA_MODEL: z.string().default('mistralai/mistral-large-4-1t-a52b'),
    NVIDIA_BASE_URL: z.string().url().default('https://integrate.api.nvidia.com/v1'),
    AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    AI_ENABLED: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false']).optional()),
    GROQ_API_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
    GROQ_WHISPER_MODEL: z.string().default('whisper-large-v3'),
    AI_STORAGE_ROOT: z.string().default(
      process.env.NODE_ENV === 'test'
        ? path.join(os.tmpdir(), 'stockpilot-ai-memory')
        : process.platform === 'win32'
        ? 'D:/AI_Memory'
        : '/app/ai_memory'
    ),
    AI_MAX_STORAGE_GB: z.coerce.number().positive().default(100),
    AI_SQLITE_DB_PATH: z.string().default(
      process.env.NODE_ENV === 'test'
        ? path.join(os.tmpdir(), 'stockpilot-ai-memory', 'db', 'ai-brain.sqlite')
        : process.platform === 'win32'
        ? 'D:/AI_Memory/db/ai-brain.sqlite'
        : '/app/ai_memory/db/ai-brain.sqlite'
    ),
    GEMINI_EMBEDDING_MODEL: z.string().default('models/gemini-embedding-001'),
    TURNSTILE_SECRET_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
  })
  .refine(
    (data) => {
      if (data.NODE_ENV === 'production') {
        return (
          Boolean(data.DATABASE_URL) &&
          Boolean(data.JWT_SECRET) &&
          Boolean(data.JWT_REFRESH_SECRET) &&
          data.CORS_ORIGIN !== '*'
        );
      }
      return true;
    },
    {
      message: 'FATAL: Production mode requires DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET, and explicit CORS_ORIGIN.',
      path: ['NODE_ENV'],
    }
  )
  .refine((data) => data.NODE_ENV !== 'production' || isStrongProductionSecret(data.JWT_SECRET), {
    message: 'FATAL: Production JWT_SECRET must be at least 32 characters and cannot be a placeholder/default.',
    path: ['JWT_SECRET'],
  })
  .refine((data) => data.NODE_ENV !== 'production' || isStrongProductionSecret(data.JWT_REFRESH_SECRET), {
    message: 'FATAL: Production JWT_REFRESH_SECRET must be at least 32 characters and cannot be a placeholder/default.',
    path: ['JWT_REFRESH_SECRET'],
  })
  .refine((data) => data.NODE_ENV !== 'production' || isValidAes256Key(data.PAYMENT_CONFIG_ENCRYPTION_KEY), {
    message: 'FATAL: Production PAYMENT_CONFIG_ENCRYPTION_KEY must be a 32-byte base64 value or 64-character hex value.',
    path: ['PAYMENT_CONFIG_ENCRYPTION_KEY'],
  })
  .refine((data) => !data.PAYMENT_CONFIG_ENCRYPTION_KEY || isValidAes256Key(data.PAYMENT_CONFIG_ENCRYPTION_KEY), {
    message: 'PAYMENT_CONFIG_ENCRYPTION_KEY must be a 32-byte base64 value or 64-character hex value.',
    path: ['PAYMENT_CONFIG_ENCRYPTION_KEY'],
  })
  .refine(
    (data) => data.NODE_ENV !== 'production' || !data.CORS_ORIGIN.split(',').map((origin) => origin.trim()).includes('*'),
    {
      message: 'FATAL: Production CORS_ORIGIN cannot include wildcard origin.',
      path: ['CORS_ORIGIN'],
    }
  );

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  process.stderr.write('Invalid environment variables configuration.\n');
  process.stderr.write(`${JSON.stringify(parsedEnv.error.format(), null, 2)}\n`);
  process.exit(1);
}

if (parsedEnv.data.NODE_ENV !== 'test') {
  const requiredRuntimeSecrets = [
    ['DATABASE_URL', parsedEnv.data.DATABASE_URL],
    ['JWT_SECRET', parsedEnv.data.JWT_SECRET],
    ['JWT_REFRESH_SECRET', parsedEnv.data.JWT_REFRESH_SECRET],
    ['PAYMENT_CONFIG_ENCRYPTION_KEY', parsedEnv.data.PAYMENT_CONFIG_ENCRYPTION_KEY],
  ].filter(([, value]) => !value);

  if (requiredRuntimeSecrets.length > 0) {
    process.stderr.write(`Missing required runtime environment variables: ${requiredRuntimeSecrets.map(([name]) => name).join(', ')}\n`);
    process.exit(1);
  }
}

export const env = {
  ...parsedEnv.data,
  DATABASE_URL: parsedEnv.data.DATABASE_URL || '',
  JWT_SECRET: parsedEnv.data.JWT_SECRET || '',
  JWT_REFRESH_SECRET: parsedEnv.data.JWT_REFRESH_SECRET || '',
  PAYMENT_CONFIG_ENCRYPTION_KEY: parsedEnv.data.PAYMENT_CONFIG_ENCRYPTION_KEY || '',
};
