import { randomUUID } from 'node:crypto';
import type { Queryable } from '../../db/database';
import { runTransaction } from '../../db/transaction';
import { conflict, notFound } from '../../utils/errors';
import { toPage, type Page, type PageQuery } from '../../utils/pagination';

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

export interface Withdrawal {
  id: string;
  accountId: string;
  amount: number;
  balance: number;
  createdAt: string;
}

export async function withdraw(
  db: Queryable,
  accountId: string,
  ownerId: string,
  amount: number,
): Promise<Withdrawal> {
  return runTransaction(db, 'withdraw', async (tx): Promise<Withdrawal> => {
    // Row lock first, so the balance check and the debit see the same balance.
    const { rows } = await tx.query<{ balance: number }>(
      'SELECT balance FROM accounts WHERE id = $1 AND owner_id = $2 FOR UPDATE',
      [accountId, ownerId],
    );
    const row = rows[0];
    if (!row) throw notFound('ACCOUNT_NOT_FOUND', `Account ${accountId} not found`);
    if (row.balance < amount) throw conflict('INSUFFICIENT_FUNDS', 'Insufficient funds');

    await tx.query('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [amount, accountId]);
    const id = `wdr_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    await tx.query(
      'INSERT INTO withdrawals (id, account_id, amount, created_at) VALUES ($1, $2, $3, $4)',
      [id, accountId, amount, createdAt],
    );
    return { id, accountId, amount, balance: row.balance - amount, createdAt };
  });
}

export async function listAccounts(
  db: Queryable,
  ownerId: string,
  { limit, after }: PageQuery,
): Promise<Page<Account>> {
  const { rows } = await db.query<AccountRow>(
    `SELECT id, balance, created_at FROM accounts
      WHERE owner_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2, $3))
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [ownerId, after?.createdAt ?? null, after?.id ?? null, limit + 1],
  );
  const accounts = rows.map((r) => ({
    id: r.id,
    balance: r.balance,
    createdAt: r.created_at.toISOString(),
  }));
  return toPage(accounts, limit);
}

export interface Transaction {
  id: string;
  type: 'deposit' | 'withdrawal' | 'transfer_in' | 'transfer_out';
  amount: number;
  /** The other account of a transfer; null for deposits and withdrawals. */
  counterpartyAccountId: string | null;
  createdAt: string;
}

/** Every money movement on one account, newest first. Only the owner may read it. */
export async function listTransactions(
  db: Queryable,
  accountId: string,
  ownerId: string,
  { limit, after }: PageQuery,
): Promise<Page<Transaction>> {
  await getAccount(db, accountId, ownerId); // 404 for a missing or foreign account
  const { rows } = await db.query<{
    id: string;
    type: Transaction['type'];
    amount: number;
    counterparty_account_id: string | null;
    created_at: Date;
  }>(
    `SELECT * FROM (
        SELECT id, 'deposit' AS type, amount, NULL AS counterparty_account_id, created_at
          FROM deposits WHERE account_id = $1
        UNION ALL
        SELECT id, 'withdrawal', amount, NULL, created_at
          FROM withdrawals WHERE account_id = $1
        UNION ALL
        SELECT id, 'transfer_out', amount, to_account_id, created_at
          FROM transfers WHERE from_account_id = $1
        UNION ALL
        SELECT id, 'transfer_in', amount, from_account_id, created_at
          FROM transfers WHERE to_account_id = $1
      ) t
      WHERE $2::timestamptz IS NULL OR (created_at, id) < ($2, $3)
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [accountId, after?.createdAt ?? null, after?.id ?? null, limit + 1],
  );
  const items = rows.map((r) => ({
    id: r.id,
    type: r.type,
    amount: r.amount,
    counterpartyAccountId: r.counterparty_account_id,
    createdAt: r.created_at.toISOString(),
  }));
  return toPage(items, limit);
}
