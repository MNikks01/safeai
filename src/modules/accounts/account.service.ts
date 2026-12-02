import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/database';
import { runTransaction } from '../../db/transaction';
import { notFound } from '../../utils/errors';

export interface Account {
  id: string;
  balance: number;
  createdAt: string;
}

export interface Deposit {
  id: string;
  accountId: string;
  amount: number;
  balance: number;
  createdAt: string;
}

interface AccountRow {
  id: string;
  balance: number;
  created_at: string;
}

export function createAccount(db: Db): Account {
  const account = { id: `acc_${randomUUID()}`, balance: 0, createdAt: new Date().toISOString() };
  db.prepare('INSERT INTO accounts (id, balance, created_at) VALUES (?, 0, ?)').run(
    account.id,
    account.createdAt,
  );
  return account;
}

export function getAccount(db: Db, accountId: string): Account {
  const row = db
    .prepare('SELECT id, balance, created_at FROM accounts WHERE id = ?')
    .get(accountId) as AccountRow | undefined;
  if (!row) throw notFound('ACCOUNT_NOT_FOUND', `Account ${accountId} not found`);
  return { id: row.id, balance: row.balance, createdAt: row.created_at };
}

export function deposit(db: Db, accountId: string, amount: number): Deposit {
  return runTransaction(db, 'deposit', (): Deposit => {
    const credit = db
      .prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?')
      .run(amount, accountId);
    if (credit.changes !== 1) throw notFound('ACCOUNT_NOT_FOUND', `Account ${accountId} not found`);

    const id = `dep_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    db.prepare('INSERT INTO deposits (id, account_id, amount, created_at) VALUES (?, ?, ?, ?)').run(
      id,
      accountId,
      amount,
      createdAt,
    );

    const { balance } = getAccount(db, accountId);
    return { id, accountId, amount, balance, createdAt };
  });
}
