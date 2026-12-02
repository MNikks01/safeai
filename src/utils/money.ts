import { z } from 'zod';

export const CURRENCY = 'INR';

/** A positive integer amount in paise. Floats, strings and zero are rejected. */
export const amountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
