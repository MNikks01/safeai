import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database';
import { moneySupply, setup } from './helpers';

describe('accounts', () => {
  it('creates an account with a zero balance', async () => {
    const { api } = setup();
    const res = await api.post('/accounts').expect(201);
    expect(res.body).toMatchObject({ balance: 0, currency: 'INR' });
    expect(res.body.id).toMatch(/^acc_/);
  });

  it('reads the initial balance', async () => {
    const { api, createAccount } = setup();
    const id = await createAccount();
    const res = await api.get(`/accounts/${id}/balance`).expect(200);
    expect(res.body).toEqual({ accountId: id, balance: 0, currency: 'INR' });
  });

  it('returns 404 for the balance of a nonexistent account', async () => {
    const { api } = setup();
    const res = await api.get('/accounts/acc_missing/balance').expect(404);
    expect(res.body.error.code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('deposits money and records it', async () => {
    const { api, db, createAccount, balanceOf } = setup();
    const id = await createAccount();
    const res = await api.post(`/accounts/${id}/deposit`).send({ amount: 10000 }).expect(201);
    expect(res.body).toMatchObject({
      accountId: id,
      amount: 10000,
      balance: 10000,
      currency: 'INR',
    });
    await api.post(`/accounts/${id}/deposit`).send({ amount: 2500 }).expect(201);
    expect(await balanceOf(id)).toBe(12500);
    expect(moneySupply(db)).toEqual({ balances: 12500, deposits: 12500 });
  });

  it.each([
    ['zero', 0],
    ['negative', -100],
    ['fractional', 10.5],
    ['string', '100'],
    ['null', null],
  ])('rejects a %s deposit amount', async (_label, amount) => {
    const { api, createAccount, balanceOf } = setup();
    const id = await createAccount();
    const res = await api.post(`/accounts/${id}/deposit`).send({ amount }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await balanceOf(id)).toBe(0);
  });

  it('rejects a deposit with a missing or extra field', async () => {
    const { api, createAccount } = setup();
    const id = await createAccount();
    await api.post(`/accounts/${id}/deposit`).send({}).expect(400);
    await api.post(`/accounts/${id}/deposit`).send({ amount: 100, currency: 'USD' }).expect(400);
  });

  it('rejects malformed JSON without leaking parser details', async () => {
    const { api, createAccount } = setup();
    const id = await createAccount();
    const res = await api
      .post(`/accounts/${id}/deposit`)
      .set('Content-Type', 'application/json')
      .send('{"amount": ')
      .expect(400);
    expect(res.body.error).toEqual({ code: 'BAD_REQUEST', message: 'Malformed JSON body' });
  });

  it('rejects a deposit into a nonexistent account', async () => {
    const { api, db } = setup();
    const res = await api.post('/accounts/acc_missing/deposit').send({ amount: 100 }).expect(404);
    expect(res.body.error.code).toBe('ACCOUNT_NOT_FOUND');
    expect(moneySupply(db)).toEqual({ balances: 0, deposits: 0 });
  });

  it('rejects a deposit that would push the balance past the maximum', async () => {
    const { api, createAccount, balanceOf } = setup();
    const id = await createAccount();
    await api.post(`/accounts/${id}/deposit`).send({ amount: Number.MAX_SAFE_INTEGER }).expect(201);
    const res = await api.post(`/accounts/${id}/deposit`).send({ amount: 1 }).expect(409);
    expect(res.body.error.code).toBe('CONSTRAINT_VIOLATION');
    expect(await balanceOf(id)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('keeps balances across a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-'));
    const dbPath = path.join(dir, 'wallet.db');
    try {
      const first = setup(openDatabase(dbPath));
      const id = await first.createAccount();
      await first.deposit(id, 4200);
      first.db.close();

      const second = setup(openDatabase(dbPath));
      expect(await second.balanceOf(id)).toBe(4200);
      second.db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves the health check and 404s unknown routes', async () => {
    const { api } = setup();
    await api.get('/health').expect(200, { status: 'ok' });
    const res = await api.get('/nope').expect(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});
