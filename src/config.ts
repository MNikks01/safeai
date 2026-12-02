import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATABASE_PATH: z.string().min(1).default('./data/wallet.db'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default(process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
});

const env = envSchema.parse(process.env);

export const config = {
  port: env.PORT,
  databasePath: env.DATABASE_PATH,
  logLevel: env.LOG_LEVEL,
} as const;
