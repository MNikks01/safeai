import type { z } from 'zod';
import { badRequest } from './errors';

export function parseOrThrow<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    throw badRequest('VALIDATION_ERROR', 'Request validation failed', details);
  }
  return result.data;
}
