import { z } from 'zod';

const postgresProtocols = new Set(['postgres:', 'postgresql:']);
const redisProtocols = new Set(['redis:', 'rediss:']);
const httpProtocols = new Set(['http:', 'https:']);

function isUrlWithProtocol(value: string, allowed: ReadonlySet<string>): boolean {
  try {
    return allowed.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

function booleanEnv(defaultValue: boolean) {
  return z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? defaultValue : value === 'true'));
}

const configSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().trim().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z
      .string()
      .trim()
      .min(1)
      .refine((value) => isUrlWithProtocol(value, postgresProtocols), {
        message: 'DATABASE_URL must use postgres:// or postgresql://',
      }),
    REDIS_URL: z
      .string()
      .trim()
      .min(1)
      .refine((value) => isUrlWithProtocol(value, redisProtocols), {
        message: 'REDIS_URL must use redis:// or rediss://',
      }),
    CORS_ORIGIN: z
      .string()
      .trim()
      .min(1)
      .default('http://localhost:3000')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
      )
      .refine((origins) => origins.length > 0, {
        message: 'CORS_ORIGIN must contain at least one origin',
      }),
    JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
    WEBHOOK_SECRET: z.string().min(8, 'WEBHOOK_SECRET must be at least 8 characters'),
    WEBHOOK_REPLAY_STATUS: z
      .enum(['409', '200'])
      .default('409')
      .transform((value) => (value === '200' ? 200 : 409)),
    ENABLE_EVAL_HOOKS: booleanEnv(false),
    BATCHING_ENABLED: booleanEnv(false),
    ADMIN_EMAIL: z.email().optional(),
    ADMIN_PASSWORD: z.string().min(8).optional(),
    LLM_API_KEY: z.string().trim().min(1).optional(),
    LLM_BASE_URL: z
      .string()
      .trim()
      .default('https://api.openai.com/v1')
      .refine((value) => isUrlWithProtocol(value, httpProtocols), {
        message: 'LLM_BASE_URL must use http:// or https://',
      }),
    LLM_MODEL: z.string().trim().min(1).default('gpt-4o-mini'),
    LLM_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(5000),
    OFFER_TTL_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
    OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
    REVOKE_OFFLINE_SECONDS: z.coerce.number().int().min(20).max(900).default(120),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
    ROAD_FACTOR: z.coerce.number().min(1).max(3).default(1.3),
    AVG_SPEED_KMH: z.coerce.number().min(5).max(120).default(20),
    PREP_TIME_MINUTES: z.coerce.number().min(1).max(120).default(15),
    PICKUP_ALLOWANCE_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
    STOP_SERVICE_SECONDS: z.coerce.number().int().min(0).max(1200).default(120),
    RATE_LIMIT_LOCATION_PER_MIN: z.coerce.number().int().min(1).max(10000).default(30),
    RATE_LIMIT_ORDERS_PER_MIN: z.coerce.number().int().min(1).max(10000).default(300),
    RATE_LIMIT_SUPPORT_PER_MIN: z.coerce.number().int().min(1).max(10000).default(10),
    RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().min(1).max(10000).default(10),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
    DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
    DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(10000),
    REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
    REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(3000),
    HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(2000),
  })
  .superRefine((data, ctx) => {
    const hasEmail = data.ADMIN_EMAIL !== undefined;
    const hasPassword = data.ADMIN_PASSWORD !== undefined;
    if (hasEmail !== hasPassword) {
      ctx.addIssue({
        code: 'custom',
        path: [hasEmail ? 'ADMIN_PASSWORD' : 'ADMIN_EMAIL'],
        message: 'ADMIN_EMAIL and ADMIN_PASSWORD must both be set together',
      });
    }
  });

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return result.data;
}
