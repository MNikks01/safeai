import { randomUUID } from 'node:crypto';
import type { Queryable } from '../../db/database';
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
  created_at: Date;
}

export async function createAccount(db: Queryable, ownerId: string): Promise<Account> {
  const account = { id: `acc_${randomUUID()}`, balance: 0, createdAt: new Date().toISOString() };
  await db.query(
    'INSERT INTO accounts (id, owner_id, balance, created_at) VALUES ($1, $2, 0, $3)',
    [account.id, ownerId, account.createdAt],
  );
  return account;
}

/** Someone else's account is reported as not found, so account ids cannot be probed. */
export async function getAccount(
  db: Queryable,
  accountId: string,
  ownerId: string,
): Promise<Account> {
  const { rows } = await db.query<AccountRow>(
    'SELECT id, balance, created_at FROM accounts WHERE id = $1 AND owner_id = $2',
    [accountId, ownerId],
  );
  const row = rows[0];
  if (!row) throw notFound('ACCOUNT_NOT_FOUND', `Account ${accountId} not found`);
  return { id: row.id, balance: row.balance, createdAt: row.created_at.toISOString() };
}

export async function deposit(
  db: Queryable,
  accountId: string,
  ownerId: string,
  amount: number,
): Promise<Deposit> {
  return runTransaction(db, 'deposit', async (tx): Promise<Deposit> => {
    // The row lock taken by UPDATE serializes concurrent deposits into one account.
    const credit = await tx.query<{ balance: number }>(
      'UPDATE accounts SET balance = balance + $1 WHERE id = $2 AND owner_id = $3 RETURNING balance',
      [amount, accountId, ownerId],
    );
    const row = credit.rows[0];
    if (!row) throw notFound('ACCOUNT_NOT_FOUND', `Account ${accountId} not found`);

    const id = `dep_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    await tx.query(
      'INSERT INTO deposits (id, account_id, amount, created_at) VALUES ($1, $2, $3, $4)',
      [id, accountId, amount, createdAt],
    );
    return { id, accountId, amount, balance: row.balance, createdAt };
  });
}
