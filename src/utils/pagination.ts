import { z } from 'zod';
import { badRequest } from './errors';
import { parseOrThrow } from './validation';

/**
 * Keyset pagination over (created_at, id), newest first. The cursor is the last item's
 * position, so pages stay stable while new rows are inserted (no OFFSET skips or repeats).
 */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageQuery {
  limit: number;
  /** Position to continue after, or undefined for the first page. */
  after?: { createdAt: string; id: string };
}

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(512).optional(),
});

const cursorSchema = z.tuple([z.iso.datetime(), z.string().min(1).max(100)]);

export function parsePageQuery(query: unknown): PageQuery {
  const { limit, cursor } = parseOrThrow(querySchema, query);
  if (cursor === undefined) return { limit };
  try {
    const [createdAt, id] = cursorSchema.parse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return { limit, after: { createdAt, id } };
  } catch {
    throw badRequest('INVALID_CURSOR', 'cursor is not a value returned by this API');
  }
}

/** `rows` must hold up to limit + 1 rows: the extra one only signals that a next page exists. */
export function toPage<T extends { id: string; createdAt: string }>(
  rows: T[],
  limit: number,
): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url')
      : null;
  return { items, nextCursor };
}
