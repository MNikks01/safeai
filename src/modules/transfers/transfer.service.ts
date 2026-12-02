import { randomUUID } from 'node:crypto';
import type { Queryable } from '../../db/database';
import { runTransaction } from '../../db/transaction';
import { badRequest, conflict, notFound } from '../../utils/errors';

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
}

export interface Transfer extends TransferInput {
  id: string;
  createdAt: string;
}

/**
 * Moves money between two accounts in one transaction. Both account rows are locked
 * (SELECT ... FOR UPDATE) in id order, so concurrent transfers touching the same accounts
 * queue on the row locks, and opposite-direction transfers (A->B, B->A) cannot deadlock.
 * Any throw rolls everything back.
 */
export async function transfer(db: Queryable, input: TransferInput): Promise<Transfer> {
  const { fromAccountId, toAccountId, amount } = input;
  if (fromAccountId === toAccountId) {
    throw badRequest('SAME_ACCOUNT', 'Source and destination accounts must be different');
  }

  return runTransaction(db, 'transfer', async (tx): Promise<Transfer> => {
    const { rows } = await tx.query<{ id: string }>(
      'SELECT id FROM accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE',
      [[fromAccountId, toAccountId]],
    );
    for (const id of [fromAccountId, toAccountId]) {
      if (!rows.some((r) => r.id === id))
        throw notFound('ACCOUNT_NOT_FOUND', `Account ${id} not found`);
    }

    // Conditional debit: the balance check and the update are one atomic statement.
    const debit = await tx.query(
      'UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1',
      [amount, fromAccountId],
    );
    if (debit.rowCount !== 1) throw conflict('INSUFFICIENT_FUNDS', 'Insufficient funds');

    const credit = await tx.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [
      amount,
      toAccountId,
    ]);
    if (credit.rowCount !== 1) throw new Error(`Credit to ${toAccountId} updated no rows`);

    const record: Transfer = {
      id: `txf_${randomUUID()}`,
      fromAccountId,
      toAccountId,
      amount,
      createdAt: new Date().toISOString(),
    };
    await tx.query(
      'INSERT INTO transfers (id, from_account_id, to_account_id, amount, created_at) VALUES ($1, $2, $3, $4, $5)',
      [record.id, fromAccountId, toAccountId, amount, record.createdAt],
    );
    return record;
  });
}
