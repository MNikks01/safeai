import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database';
import { registry } from '../src/observability/metrics';
import { setup } from './helpers';

/** Current value of a metric (optionally one label set); `x_count` reads histogram `x`'s count. */
async function metric(name: string, labels: Record<string, string> = {}): Promise<number> {
  const base = name.endsWith('_count') ? name.slice(0, -'_count'.length) : name;
  const m = registry.getSingleMetric(base) ?? registry.getSingleMetric(name);
  if (!m) throw new Error(`metric ${name} not registered`);
  const { values } = await m.get();
  const match = values.find(
    (v) =>
      ((v as { metricName?: string }).metricName ?? base) === name &&
      Object.entries(labels).every(([k, val]) => v.labels[k] === val),
  );
  return match?.value ?? 0;
}

describe('observability', () => {
  let ctx: ReturnType<typeof setup>;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    ctx = setup();
    alice = await ctx.createAccount();
    bob = await ctx.createAccount();
    await ctx.deposit(alice, 10000);
  });

  it('returns a generated X-Request-ID, or reuses a well-formed incoming one', async () => {
    const generated = await ctx.api.get('/health').expect(200);
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    const reused = await ctx.api.get('/health').set('X-Request-ID', 'nginx-abc123').expect(200);
    expect(reused.headers['x-request-id']).toBe('nginx-abc123');

    const unsafe = await ctx.api
      .get('/health')
      .set('X-Request-ID', 'bad id\twith spaces')
      .expect(200);
    expect(unsafe.headers['x-request-id']).not.toBe('bad id\twith spaces');
  });

  it('serves Prometheus metrics', async () => {
    const res = await ctx.api.get('/metrics').expect(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('http_request_duration_seconds_bucket');
    expect(res.text).toContain('wallet_transfers_total');
    expect(res.text).toContain('process_resident_memory_bytes');
  });

  it('counts committed transfers once, and replays separately', async () => {
    const transfers = await metric('wallet_transfers_total', { outcome: 'success' });
    const paise = await metric('wallet_transferred_paise_total');
    const replays = await metric('wallet_idempotent_replays_total', { operation: 'transfer' });

    const send = () =>
      ctx.api
        .post('/transfers')
        .set('Idempotency-Key', `obs-${alice}`)
        .send({ fromAccountId: alice, toAccountId: bob, amount: 1500 })
        .expect(201);
    await send();
    await send();

    expect(await metric('wallet_transfers_total', { outcome: 'success' })).toBe(transfers + 1);
    expect(await metric('wallet_transferred_paise_total')).toBe(paise + 1500);
    expect(await metric('wallet_idempotent_replays_total', { operation: 'transfer' })).toBe(
      replays + 1,
    );
  });

  it('counts rejected transfers by outcome and error code, and rolls back the transaction', async () => {
    const success = await metric('wallet_transfers_total', { outcome: 'success' });
    const insufficient = await metric('wallet_transfers_total', { outcome: 'insufficient_funds' });
    const rejected = await metric('wallet_request_errors_total', { code: 'INSUFFICIENT_FUNDS' });
    const rollbacks = await metric('wallet_db_transactions_total', {
      operation: 'transfer',
      outcome: 'rollback',
    });

    await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 99999 })
      .expect(409);

    expect(await metric('wallet_request_errors_total', { code: 'INSUFFICIENT_FUNDS' })).toBe(
      rejected + 1,
    );
    expect(await metric('wallet_transfers_total', { outcome: 'insufficient_funds' })).toBe(
      insufficient + 1,
    );
    expect(await metric('wallet_transfers_total', { outcome: 'success' })).toBe(success);
    expect(
      await metric('wallet_db_transactions_total', { operation: 'transfer', outcome: 'rollback' }),
    ).toBe(rollbacks + 1);
  });

  it('labels latency by route template, not raw URL (bounded cardinality)', async () => {
    await ctx.api.get(`/accounts/${alice}/balance`).expect(200);
    const res = await ctx.api.get('/metrics');
    expect(res.text).toContain('route="/accounts/:accountId/balance"');
    expect(res.text).not.toContain(alice);
  });

  it('reports ledger drift 0, and non-zero when money is created outside the API', async () => {
    expect(await metric('wallet_ledger_drift_paise')).toBe(0);
    await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 3000 })
      .expect(201);
    expect(await metric('wallet_ledger_drift_paise')).toBe(0);

    ctx.db.prepare('UPDATE accounts SET balance = balance + 7 WHERE id = ?').run(bob);
    expect(await metric('wallet_ledger_drift_paise')).toBe(7);
  });

  it('records commits, lock wait and lock hold time for write transactions', async () => {
    const commits = await metric('wallet_db_transactions_total', {
      operation: 'deposit',
      outcome: 'commit',
    });
    const waits = await metric('wallet_db_lock_wait_seconds_count', { operation: 'deposit' });
    const holds = await metric('wallet_db_transaction_duration_seconds_count', {
      operation: 'deposit',
      outcome: 'commit',
    });

    await ctx.deposit(bob, 100);

    expect(
      await metric('wallet_db_transactions_total', { operation: 'deposit', outcome: 'commit' }),
    ).toBe(commits + 1);
    expect(await metric('wallet_db_lock_wait_seconds_count', { operation: 'deposit' })).toBe(
      waits + 1,
    );
    expect(
      await metric('wallet_db_transaction_duration_seconds_count', {
        operation: 'deposit',
        outcome: 'commit',
      }),
    ).toBe(holds + 1);
  });

  it('exposes reconciliation totals and returns in-flight requests to 0', async () => {
    await ctx.api
      .post('/transfers')
      .send({ fromAccountId: alice, toAccountId: bob, amount: 400 })
      .expect(201);
    expect(await metric('wallet_total_balance_paise')).toBe(10000);
    expect(await metric('wallet_total_deposits_paise')).toBe(10000);
    expect(await metric('wallet_accounts')).toBe(2);
    expect(await metric('http_requests_in_flight')).toBe(0);
  });

  describe('with a file database', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-obs-'));
      return () => fs.rmSync(dir, { recursive: true, force: true });
    });

    it('reports database and WAL file sizes', async () => {
      const file = setup(openDatabase(path.join(dir, 'wallet.db')));
      await file.deposit(await file.createAccount(), 100);
      expect(await metric('wallet_db_file_bytes', { file: 'db' })).toBeGreaterThan(0);
      expect(await metric('wallet_db_file_bytes', { file: 'wal' })).toBeGreaterThan(0);
      file.db.close();
    });

    it('returns 503 and counts SQLITE_BUSY when the write lock is held too long', async () => {
      const dbPath = path.join(dir, 'wallet.db');
      const file = setup(openDatabase(dbPath));
      const id = await file.createAccount();
      file.db.pragma('busy_timeout = 50'); // fail fast instead of waiting 5s

      const blocker = new Database(dbPath);
      blocker.exec('BEGIN IMMEDIATE'); // another connection holds the write lock
      const busy = await metric('wallet_db_busy_total', { operation: 'deposit' });
      try {
        const res = await file.api
          .post(`/accounts/${id}/deposit`)
          .send({ amount: 100 })
          .expect(503);
        expect(res.body.error.code).toBe('BUSY');
        expect(await metric('wallet_db_busy_total', { operation: 'deposit' })).toBe(busy + 1);
      } finally {
        blocker.exec('ROLLBACK');
        blocker.close();
      }
      expect(await file.balanceOf(id)).toBe(0);
      file.db.close();
    });
  });
});
