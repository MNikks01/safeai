import { beforeEach, describe, expect, it } from 'vitest';
import { countRows, moneySupply, setup } from './helpers';

describe('transfers', () => {
  let ctx: ReturnType<typeof setup>;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    ctx = setup();
    alice = await ctx.createAccount();
    bob = await ctx.createAccount();
    await ctx.deposit(alice, 10000);
  });

  async function expectUnchanged() {
    expect(await ctx.balanceOf(alice)).toBe(10000);
    expect(await ctx.balanceOf(bob)).toBe(0);
    expect(countRows(ctx.db, 'transfers')).toBe(0);
    expect(moneySupply(ctx.db)).toEqual({ balances: 10000, deposits: 10000 });
  }

  it('transfers money and updates both balances', async () => {
    const res = await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 5000 })
      .expect(201);

    expect(res.body).toMatchObject({
      fromAccountId: alice,
      toAccountId: bob,
      amount: 5000,
      currency: 'INR',
    });
    expect(res.body.id).toMatch(/^txf_/);
    expect(await ctx.balanceOf(alice)).toBe(5000);
    expect(await ctx.balanceOf(bob)).toBe(5000);
    expect(countRows(ctx.db, 'transfers')).toBe(1);
    expect(moneySupply(ctx.db)).toEqual({ balances: 10000, deposits: 10000 });
  });

  it('allows transferring the exact full balance', async () => {
    await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 10000 })
      .expect(201);
    expect(await ctx.balanceOf(alice)).toBe(0);
    expect(await ctx.balanceOf(bob)).toBe(10000);
  });

  it('rejects a transfer with insufficient funds and changes nothing', async () => {
    const res = await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 10001 })
      .expect(409);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    await expectUnchanged();
  });

  it('rejects a transfer to the same account', async () => {
    const res = await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: alice, amount: 100 })
      .expect(400);
    expect(res.body.error.code).toBe('SAME_ACCOUNT');
    await expectUnchanged();
  });

  it.each([0, -1, 1.5, '100', null])('rejects invalid amount %s', async (amount) => {
    const res = await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    await expectUnchanged();
  });

  it('rejects missing fields', async () => {
    await ctx.api.post('/transfers').send({ fromAccountId: alice, amount: 100 }).expect(400);
    await expectUnchanged();
  });

  it('rejects a nonexistent destination without debiting the source', async () => {
    const res = await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: 'acc_missing', amount: 100 })
      .expect(404);
    expect(res.body.error.code).toBe('ACCOUNT_NOT_FOUND');
    await expectUnchanged();
  });

  it('rejects a nonexistent source', async () => {
    await ctx.api
      .post('/transfers')
      .send({ fromAccountId: 'acc_missing', toAccountId: bob, amount: 100 })
      .expect(404);
    await expectUnchanged();
  });

  it('rolls back the debit when a later step in the transaction fails', async () => {
    // Make the final INSERT fail after debit and credit have already run.
    ctx.db.exec(`CREATE TRIGGER fail_transfer BEFORE INSERT ON transfers
                 BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
    const res = await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 5000 })
      .expect(500);
    expect(res.body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal server error' });
    await expectUnchanged();
  });
});
