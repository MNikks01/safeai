import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import type { Db } from '../db/database';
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
  response_body: string;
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
 * share one IMMEDIATE transaction, so concurrent duplicates serialize: the first commits
 * both the money movement and the key, and later ones replay the stored response.
 * A failed operation rolls back and stores nothing, so the client may retry it.
 */
export function runIdempotent(
  db: Db,
  operationName: string,
  key: string | undefined,
  requestHash: string,
  operation: () => StoredResponse,
): StoredResponse & { replayed: boolean } {
  if (key === undefined) return { ...operation(), replayed: false };

  return runTransaction(db, operationName, () => {
    const existing = db
      .prepare(
        'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE key = ?',
      )
      .get(key) as IdempotencyRow | undefined;

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw conflict(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request',
        );
      }
      return {
        status: existing.response_status,
        body: JSON.parse(existing.response_body) as unknown,
        replayed: true,
      };
    }

    const response = operation();
    db.prepare(
      'INSERT INTO idempotency_keys (key, request_hash, response_status, response_body, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      key,
      requestHash,
      response.status,
      JSON.stringify(response.body),
      new Date().toISOString(),
    );
    return { ...response, replayed: false };
  });
}
