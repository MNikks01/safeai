import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/database';
import { runTransaction } from '../../db/transaction';
import { badRequest, conflict } from '../../utils/errors';
import { getAccount } from '../accounts/account.service';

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
 * Moves money between two accounts in a single IMMEDIATE transaction.
 * BEGIN IMMEDIATE takes SQLite's write lock up front, so concurrent writers on other
 * connections queue on busy_timeout instead of racing. Any throw rolls everything back.
 */
export function transfer(db: Db, input: TransferInput): Transfer {
  const { fromAccountId, toAccountId, amount } = input;
  if (fromAccountId === toAccountId) {
    throw badRequest('SAME_ACCOUNT', 'Source and destination accounts must be different');
  }

  return runTransaction(db, 'transfer', (): Transfer => {
    getAccount(db, fromAccountId); // throws 404
    getAccount(db, toAccountId); // throws 404

    // Conditional debit: the balance check and the update are one atomic statement.
    const debit = db
      .prepare('UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?')
      .run(amount, fromAccountId, amount);
    if (debit.changes !== 1) throw conflict('INSUFFICIENT_FUNDS', 'Insufficient funds');

    const credit = db
      .prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?')
      .run(amount, toAccountId);
    if (credit.changes !== 1) throw new Error(`Credit to ${toAccountId} updated no rows`);

    const record: Transfer = {
      id: `txf_${randomUUID()}`,
      fromAccountId,
      toAccountId,
      amount,
      createdAt: new Date().toISOString(),
    };
    db.prepare(
      'INSERT INTO transfers (id, from_account_id, to_account_id, amount, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(record.id, fromAccountId, toAccountId, amount, record.createdAt);
    return record;
  });
}
