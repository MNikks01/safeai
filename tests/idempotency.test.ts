import { beforeEach, describe, expect, it } from 'vitest';
import { runIdempotent } from '../src/modules/idempotency';
import { countRows, moneySupply, openTestDb, setup, type TestContext } from './helpers';

describe('idempotency', () => {
  let ctx: TestContext;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    ctx = await setup();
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
    expect(await countRows(ctx.db, 'transfers')).toBe(1);
    expect(await ctx.balanceOf(alice)).toBe(7000);
    expect(await ctx.balanceOf(bob)).toBe(3000);
  });

  it('returns 409 when a key is reused with a different payload', async () => {
    await transfer('key-1', 3000).expect(201);
    const res = await transfer('key-1', 4000).expect(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await countRows(ctx.db, 'transfers')).toBe(1);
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
    expect(await countRows(ctx.db, 'transfers')).toBe(1);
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
    expect(await moneySupply(ctx.db)).toEqual({ balances: 10500, deposits: 10500 });
  });

  it('does not store failed operations, so a later retry can succeed', async () => {
    await transfer('key-retry', 15000).expect(409);
    await ctx.deposit(alice, 5000);
    await transfer('key-retry', 15000).expect(201);
    expect(await ctx.balanceOf(bob)).toBe(15000);
  });

  it('runs an operation once when duplicates overlap inside their transactions', async () => {
    const db = await openTestDb(undefined, { max: 10 });
    let executions = 0;
    // The sleep keeps each transaction open, so without the key lock all five would run.
    const operation = async () => {
      executions++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: 201, body: { ok: true } };
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        runIdempotent(db, 'test', 'user-1', 'overlap', 'hash', operation),
      ),
    );

    expect(executions).toBe(1);
    expect(results.filter((r) => r.replayed)).toHaveLength(4);
  });
});
