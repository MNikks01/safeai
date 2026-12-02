import { beforeEach, describe, expect, it } from 'vitest';
import { countRows, moneySupply, setup } from './helpers';

describe('idempotency', () => {
  let ctx: ReturnType<typeof setup>;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    ctx = setup();
    alice = await ctx.createAccount();
    bob = await ctx.createAccount();
    await ctx.deposit(alice, 10000);
  });

  const transfer = (key: string, amount: number) =>
    ctx.api
      .post('/transfers')
      .set('Idempotency-Key', key)
      .send({ fromAccountId: alice, toAccountId: bob, amount });

  it('replays the original transfer response for the same key and payload', async () => {
    const first = await transfer('key-1', 3000).expect(201);
    const second = await transfer('key-1', 3000).expect(201);

    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(countRows(ctx.db, 'transfers')).toBe(1);
    expect(await ctx.balanceOf(alice)).toBe(7000);
    expect(await ctx.balanceOf(bob)).toBe(3000);
  });

  it('returns 409 when a key is reused with a different payload', async () => {
    await transfer('key-1', 3000).expect(201);
    const res = await transfer('key-1', 4000).expect(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(countRows(ctx.db, 'transfers')).toBe(1);
  });

  it('returns 409 when a key is reused for a different operation', async () => {
    await transfer('key-1', 3000).expect(201);
    await ctx.api
      .post(`/accounts/${bob}/deposit`)
      .set('Idempotency-Key', 'key-1')
      .send({ amount: 3000 })
      .expect(409);
  });

  it('executes concurrent duplicates exactly once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => transfer('key-race', 2500)),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect(countRows(ctx.db, 'transfers')).toBe(1);
    expect(await ctx.balanceOf(alice)).toBe(7500);
    expect(await ctx.balanceOf(bob)).toBe(2500);
  });

  it('does not double-credit a retried deposit', async () => {
    const send = () =>
      ctx.api
        .post(`/accounts/${bob}/deposit`)
        .set('Idempotency-Key', 'dep-1')
        .send({ amount: 500 });
    const first = await send().expect(201);
    const second = await send().expect(201);
    expect(second.body).toEqual(first.body);
    expect(await ctx.balanceOf(bob)).toBe(500);
    expect(moneySupply(ctx.db)).toEqual({ balances: 10500, deposits: 10500 });
  });

  it('does not store failed operations, so a later retry can succeed', async () => {
    await transfer('key-retry', 15000).expect(409);
    await ctx.deposit(alice, 5000);
    await transfer('key-retry', 15000).expect(201);
    expect(await ctx.balanceOf(bob)).toBe(15000);
  });
});
