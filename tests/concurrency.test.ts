import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database';
import { countRows, moneySupply, setup } from './helpers';

describe('concurrent transfers', () => {
  it('lets exactly 5 of 10 concurrent 2,000 paise transfers succeed over HTTP', async () => {
    const ctx = setup();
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
    expect(countRows(ctx.db, 'transfers')).toBe(5);
    expect(moneySupply(ctx.db)).toEqual({ balances: 10000, deposits: 10000 });
  });

  describe('across separate database connections (worker threads)', () => {
    let dir: string;
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('never overdraws or loses money under real lock contention', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-'));
      const dbPath = path.join(dir, 'wallet.db');
      const ctx = setup(openDatabase(dbPath));
      const source = await ctx.createAccount();
      const sink = await ctx.createAccount();
      await ctx.deposit(source, 10000);

      // 10 workers x 10 attempts x 200 paise = 20,000 paise requested from 10,000.
      const WORKERS = 10;
      const ATTEMPTS = 10;
      const start = new Int32Array(new SharedArrayBuffer(4));
      let ready = 0;

      const outcomes = await Promise.all(
        Array.from(
          { length: WORKERS },
          () =>
            new Promise<{ succeeded: number; rejected: number; errors: string[] }>(
              (resolve, reject) => {
                const worker = new Worker(path.join(__dirname, 'workers/transfer-worker.ts'), {
                  execArgv: ['--import', 'tsx'],
                  workerData: {
                    dbPath,
                    start,
                    fromAccountId: source,
                    toAccountId: sink,
                    amount: 200,
                    attempts: ATTEMPTS,
                  },
                });
                worker.on('message', (msg) => {
                  if (msg === 'ready') {
                    if (++ready === WORKERS) {
                      Atomics.store(start, 0, 1);
                      Atomics.notify(start, 0);
                    }
                  } else resolve(msg);
                });
                worker.on('error', reject);
              },
            ),
        ),
      );

      const succeeded = outcomes.reduce((n, o) => n + o.succeeded, 0);
      const rejected = outcomes.reduce((n, o) => n + o.rejected, 0);
      expect(outcomes.flatMap((o) => o.errors)).toEqual([]);
      expect(succeeded).toBe(50);
      expect(rejected).toBe(50);
      expect(await ctx.balanceOf(source)).toBe(0);
      expect(await ctx.balanceOf(sink)).toBe(10000);
      expect(countRows(ctx.db, 'transfers')).toBe(50);
      expect(moneySupply(ctx.db)).toEqual({ balances: 10000, deposits: 10000 });
      ctx.db.close();
    }, 30_000);
  });
});
