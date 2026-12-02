import request from 'supertest';
import { createApp } from '../src/app';
import { openDatabase, type Db } from '../src/db/database';

export function setup(db: Db = openDatabase(':memory:')) {
  const app = createApp(db);
  const api = request(app);

  async function createAccount(): Promise<string> {
    const res = await api.post('/accounts').expect(201);
    return res.body.id as string;
  }

  async function deposit(accountId: string, amount: number): Promise<void> {
    await api.post(`/accounts/${accountId}/deposit`).send({ amount }).expect(201);
  }

  async function balanceOf(accountId: string): Promise<number> {
    const res = await api.get(`/accounts/${accountId}/balance`).expect(200);
    return res.body.balance as number;
  }

  return { db, app, api, createAccount, deposit, balanceOf };
}

/** Money in the system must always equal money deposited into it. */
export function moneySupply(db: Db): { balances: number; deposits: number } {
  const { balances } = db
    .prepare('SELECT COALESCE(SUM(balance), 0) AS balances FROM accounts')
    .get() as {
    balances: number;
  };
  const { deposits } = db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS deposits FROM deposits')
    .get() as {
    deposits: number;
  };
  return { balances, deposits };
}

export function countRows(db: Db, table: 'transfers' | 'deposits'): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}
