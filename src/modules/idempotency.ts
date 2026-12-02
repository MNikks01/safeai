import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import type { Db, Queryable } from '../db/database';
import { runTransaction } from '../db/transaction';
import { conflict } from '../utils/errors';
import { parseOrThrow } from '../utils/validation';

export interface StoredResponse {
  status: number;
  body: unknown;
}

interface IdempotencyRow {
  request_hash: string;
  response_status: number;
  response_body: unknown; // JSON column, parsed by pg
}

const keySchema = z.string().trim().min(1).max(255).optional();

export function readIdempotencyKey(req: Request): string | undefined {
  return parseOrThrow(keySchema, req.get('Idempotency-Key'));
}

/** Hash of the operation name plus the validated payload, in a fixed field order. */
export function fingerprint(operation: string, payload: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify([operation, payload]))
    .digest('hex');
}

/**
 * Runs `operation` at most once per key. The key lookup, the operation and the key insert
 * share one transaction, and a transaction-scoped advisory lock on the key makes concurrent
 * duplicates queue: the first commits both the money movement and the key, and later ones
 * replay the stored response. A failed operation rolls back and stores nothing, so the
 * client may retry it.
 */
export async function runIdempotent(
  db: Db,
  operationName: string,
  userId: string,
  key: string | undefined,
  requestHash: string,
  operation: (tx: Queryable) => Promise<StoredResponse>,
): Promise<StoredResponse & { replayed: boolean }> {
  if (key === undefined) return { ...(await operation(db)), replayed: false };

  // Keys are per user: two users choosing the same key never collide or see each other's response.
  const scopedKey = JSON.stringify([userId, key]);
  return runTransaction(db, operationName, async (tx) => {
    // A hash collision only makes two unrelated keys queue behind each other.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [scopedKey]);
    const { rows } = await tx.query<IdempotencyRow>(
      'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE key = $1',
      [scopedKey],
    );
    const existing = rows[0];

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw conflict(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request',
        );
      }
      return {
        status: existing.response_status,
        body: existing.response_body,
        replayed: true,
      };
    }

    const response = await operation(tx);
    await tx.query(
      'INSERT INTO idempotency_keys (key, request_hash, response_status, response_body, created_at) VALUES ($1, $2, $3, $4, $5)',
      [
        scopedKey,
        requestHash,
        response.status,
        JSON.stringify(response.body),
        new Date().toISOString(),
      ],
    );
    return { ...response, replayed: false };
  });
}
