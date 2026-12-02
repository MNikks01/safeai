import { describe, expect, it } from 'vitest';
import { transfer } from '../src/modules/transfers/transfer.service';
import { AppError } from '../src/utils/errors';
import { countRows, moneySupply, openTestDb, setup } from './helpers';

describe('concurrent transfers', () => {
  it('lets exactly 5 of 10 concurrent 2,000 paise transfers succeed over HTTP', async () => {
    const ctx = await setup();
    const source = await ctx.createAccount();
    const destinations = await Promise.all(Array.from({ length: 10 }, () => ctx.createAccount()));
    await ctx.deposit(source, 10000);

    const responses = await Promise.all(
      destinations.map((to) =>
        ctx.api.post('/transfers').send({ fromAccountId: source, toAccountId: to, amount: 2000 }),
      ),
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(5);
    expect(statuses.filter((s) => s === 409)).toHaveLength(5);
    expect(await ctx.balanceOf(source)).toBe(0);
    expect(await countRows(ctx.db, 'transfers')).toBe(5);
    expect(await moneySupply(ctx.db)).toEqual({ balances: 10000, deposits: 10000 });
  });

  it('never overdraws or loses money with 10 connections contending for one row', async () => {
    const ctx = await setup(await openTestDb(undefined, { max: 10 }));
    const source = await ctx.createAccount();
    const sink = await ctx.createAccount();
    await ctx.deposit(source, 10000);

    // 100 x 200 paise = 20,000 paise requested from 10,000, across 10 real connections.
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () =>
        transfer(ctx.db, { fromAccountId: source, toAccountId: sink, amount: 200 }, 'user-1'),
      ),
    );

    const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    expect(
      failures.filter((e) => !(e instanceof AppError && e.code === 'INSUFFICIENT_FUNDS')),
    ).toEqual([]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(50);
    expect(failures).toHaveLength(50);
    expect(await ctx.balanceOf(source)).toBe(0);
    expect(await ctx.balanceOf(sink)).toBe(10000);
    expect(await countRows(ctx.db, 'transfers')).toBe(50);
    expect(await moneySupply(ctx.db)).toEqual({ balances: 10000, deposits: 10000 });
  });

  it('does not deadlock on concurrent opposite-direction transfers', async () => {
    const ctx = await setup(await openTestDb(undefined, { max: 10 }));
    const a = await ctx.createAccount();
    const b = await ctx.createAccount();
    await ctx.deposit(a, 10000);
    await ctx.deposit(b, 10000);

    // Without ordered row locking, A->B and B->A lock the two rows in opposite order and
    // Postgres aborts one of them with deadlock_detected.
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        i % 2 === 0
          ? transfer(ctx.db, { fromAccountId: a, toAccountId: b, amount: 100 }, 'user-1')
          : transfer(ctx.db, { fromAccountId: b, toAccountId: a, amount: 100 }, 'user-1'),
      ),
    );

    expect(await ctx.balanceOf(a)).toBe(10000);
    expect(await ctx.balanceOf(b)).toBe(10000);
    expect(await countRows(ctx.db, 'transfers')).toBe(50);
  });
});
