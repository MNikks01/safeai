import { beforeEach, describe, expect, it } from 'vitest';
import { countRows, moneySupply, setup, type TestContext } from './helpers';

describe('withdrawals', () => {
  let ctx: TestContext;
  let acc: string;

  beforeEach(async () => {
    ctx = await setup();
    acc = await ctx.createAccount();
    await ctx.deposit(acc, 10000);
  });

  const withdraw = (amount: unknown, key?: string) => {
    const req = ctx.api.post(`/accounts/${acc}/withdraw`);
    if (key) req.set('Idempotency-Key', key);
    return req.send({ amount });
  };

  it('debits the balance, records the withdrawal and keeps the ledger balanced', async () => {
    const res = await withdraw(3000).expect(201);
    expect(res.body).toMatchObject({
      accountId: acc,
      amount: 3000,
      balance: 7000,
      currency: 'INR',
    });
    expect(res.body.withdrawalId).toMatch(/^wdr_/);
    expect(await ctx.balanceOf(acc)).toBe(7000);
    expect(await countRows(ctx.db, 'withdrawals')).toBe(1);
    expect(await moneySupply(ctx.db)).toEqual({ balances: 7000, deposits: 10000 });

    const metrics = await ctx.anon.get('/metrics').expect(200);
    expect(metrics.text).toMatch(/^wallet_ledger_drift_paise 0$/m);
    expect(metrics.text).toMatch(/^wallet_total_withdrawals_paise 3000$/m);
  });

  it('allows withdrawing the full balance, and rejects one paisa more', async () => {
    await withdraw(10000).expect(201);
    const res = await withdraw(1).expect(409);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await ctx.balanceOf(acc)).toBe(0);
    expect(await countRows(ctx.db, 'withdrawals')).toBe(1);
  });

  it.each([0, -1, 1.5, '100', null])('rejects invalid amount %s', async (amount) => {
    await withdraw(amount).expect(400);
    expect(await ctx.balanceOf(acc)).toBe(10000);
  });

  it("returns 404 for another user's or a missing account", async () => {
    const other = await ctx.as('user-2');
    await other.post(`/accounts/${acc}/withdraw`).send({ amount: 100 }).expect(404);
    await ctx.api.post('/accounts/acc_missing/withdraw').send({ amount: 100 }).expect(404);
    expect(await ctx.balanceOf(acc)).toBe(10000);
  });

  it('replays a retried withdrawal instead of debiting twice', async () => {
    const first = await withdraw(2500, 'wd-1').expect(201);
    const second = await withdraw(2500, 'wd-1').expect(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(await ctx.balanceOf(acc)).toBe(7500);
  });

  it('lets exactly 5 of 10 concurrent 2,000 paise withdrawals succeed', async () => {
    const statuses = (await Promise.all(Array.from({ length: 10 }, () => withdraw(2000)))).map(
      (r) => r.status,
    );
    expect(statuses.filter((s) => s === 201)).toHaveLength(5);
    expect(statuses.filter((s) => s === 409)).toHaveLength(5);
    expect(await ctx.balanceOf(acc)).toBe(0);
  });
});

/** Follows nextCursor until the end and returns every item, checking each page's size. */
async function walk(ctx: TestContext, path: string, limit: number) {
  const items: { id: string; createdAt: string }[] = [];
  let cursor: string | null = null;
  do {
    const res: { body: { items: typeof items; nextCursor: string | null } } = await ctx.api
      .get(path)
      .query({ limit, ...(cursor ? { cursor } : {}) })
      .expect(200);
    expect(res.body.items.length).toBeLessThanOrEqual(limit);
    items.push(...res.body.items);
    cursor = res.body.nextCursor;
  } while (cursor);
  return items;
}

/** Newest first, ties broken by id descending. */
function expectNewestFirst(items: { id: string; createdAt: string }[]) {
  for (const [i, b] of items.entries()) {
    const a = items[i - 1];
    if (!a) continue;
    expect(a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id)).toBe(true);
  }
}

describe('GET /accounts', () => {
  it("lists only the caller's accounts, paginated without gaps or repeats", async () => {
    const ctx = await setup();
    const mine = await Promise.all(Array.from({ length: 7 }, () => ctx.createAccount()));
    const funded = mine[0] as string;
    await (await ctx.as('user-2')).post('/accounts').expect(201);
    await ctx.deposit(funded, 500);

    const items = await walk(ctx, '/accounts', 3);
    expect(items.map((a) => a.id).sort()).toEqual([...mine].sort());
    expectNewestFirst(items);
    expect(items.find((a) => a.id === funded)).toMatchObject({ balance: 500, currency: 'INR' });
  });

  it('returns an empty page for a user without accounts', async () => {
    const ctx = await setup();
    const res = await (await ctx.as('nobody')).get('/accounts').expect(200);
    expect(res.body).toEqual({ items: [], nextCursor: null });
  });

  it.each([
    [{ limit: 0 }, 'VALIDATION_ERROR'],
    [{ limit: 101 }, 'VALIDATION_ERROR'],
    [{ limit: 'ten' }, 'VALIDATION_ERROR'],
    [{ cursor: 'garbage' }, 'INVALID_CURSOR'],
    [{ cursor: Buffer.from('["not-a-date","x"]').toString('base64url') }, 'INVALID_CURSOR'],
  ])('rejects bad paging query %o', async (query, code) => {
    const ctx = await setup();
    const res = await ctx.api.get('/accounts').query(query).expect(400);
    expect(res.body.error.code).toBe(code);
  });
});

describe('GET /accounts/:accountId/transactions', () => {
  it('lists deposits, withdrawals and transfers in both directions, newest first', async () => {
    const ctx = await setup();
    const a = await ctx.createAccount();
    const b = await ctx.createAccount();
    await ctx.deposit(a, 10000);
    await ctx.api.post(`/accounts/${a}/withdraw`).send({ amount: 1000 }).expect(201);
    await ctx.api.post('/transfers').send({ fromAccountId: a, toAccountId: b, amount: 3000 });
    await ctx.api.post('/transfers').send({ fromAccountId: b, toAccountId: a, amount: 500 });

    const res = await ctx.api.get(`/accounts/${a}/transactions`).expect(200);
    expect(res.body.nextCursor).toBeNull();
    const summary = res.body.items.map(
      (t: { type: string; amount: number; counterpartyAccountId: string | null }) => [
        t.type,
        t.amount,
        t.counterpartyAccountId,
      ],
    );
    expect(summary).toHaveLength(4);
    expect(summary).toEqual(
      expect.arrayContaining([
        ['deposit', 10000, null],
        ['withdrawal', 1000, null],
        ['transfer_out', 3000, b],
        ['transfer_in', 500, b],
      ]),
    );
    expectNewestFirst(res.body.items);
    expect(res.body.items[0]).toMatchObject({ currency: 'INR' });

    const fromB = await ctx.api.get(`/accounts/${b}/transactions`).expect(200);
    expect(fromB.body.items.map((t: { type: string }) => t.type).sort()).toEqual([
      'transfer_in',
      'transfer_out',
    ]);
  });

  it('paginates a long history without gaps or repeats', async () => {
    const ctx = await setup();
    const a = await ctx.createAccount();
    for (let i = 1; i <= 12; i++) await ctx.deposit(a, i);
    const items = await walk(ctx, `/accounts/${a}/transactions`, 5);
    expect(items).toHaveLength(12);
    expect(new Set(items.map((t) => t.id)).size).toBe(12);
    expectNewestFirst(items);
  });

  it("returns 404 for another user's account", async () => {
    const ctx = await setup();
    const a = await ctx.createAccount();
    await (await ctx.as('user-2')).get(`/accounts/${a}/transactions`).expect(404);
    await ctx.api.get('/accounts/acc_missing/transactions').expect(404);
  });
});
