import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import client from 'prom-client';
import type { Db } from '../db/database';

export const registry = client.register;
// Node.js: CPU, heap, RSS, event-loop lag, GC duration, active handles.
client.collectDefaultMetrics({ register: registry });

// ---------- API ----------
export const httpRequestDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency (count = request count) by route template',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
});

export const httpRequestsInFlight = new client.Gauge({
  name: 'http_requests_in_flight',
  help: 'Requests currently being handled by this replica',
});

// ---------- Node.js saturation ----------
let lastElu = performance.eventLoopUtilization();
new client.Gauge({
  name: 'nodejs_eventloop_utilization',
  help: 'Fraction of time the event loop was busy since the last scrape (1 = saturated)',
  collect() {
    const now = performance.eventLoopUtilization();
    this.set(performance.eventLoopUtilization(now, lastElu).utilization);
    lastElu = now;
  },
});

// ---------- Database (single SQLite connection per replica, single writer per host) ----------
export const dbLockWait = new client.Histogram({
  name: 'wallet_db_lock_wait_seconds',
  help: 'Time waiting to acquire the SQLite write lock (BEGIN IMMEDIATE); the "pool wait" equivalent',
  labelNames: ['operation'] as const,
  buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
});

export const dbTransactionDuration = new client.Histogram({
  name: 'wallet_db_transaction_duration_seconds',
  help: 'Time the write lock was held, from lock acquired to COMMIT/ROLLBACK',
  labelNames: ['operation', 'outcome'] as const,
  buckets: [0.0001, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.5],
});

export const dbTransactionsTotal = new client.Counter({
  name: 'wallet_db_transactions_total',
  help: 'Write transactions by outcome (commit | rollback)',
  labelNames: ['operation', 'outcome'] as const,
});

export const dbBusyTotal = new client.Counter({
  name: 'wallet_db_busy_total',
  help: 'SQLITE_BUSY: write lock not acquired within busy_timeout ("pool exhausted" equivalent)',
  labelNames: ['operation'] as const,
});

// ---------- Wallet ----------
export const transfersTotal = new client.Counter({
  name: 'wallet_transfers_total',
  help: 'Transfer requests by outcome: success, or the error code in lower case',
  labelNames: ['outcome'] as const,
});

export const transferredPaiseTotal = new client.Counter({
  name: 'wallet_transferred_paise_total',
  help: 'Sum of committed transfer amounts in paise',
});

export const depositsTotal = new client.Counter({
  name: 'wallet_deposits_total',
  help: 'Committed deposits',
});

export const depositedPaiseTotal = new client.Counter({
  name: 'wallet_deposited_paise_total',
  help: 'Sum of committed deposit amounts in paise',
});

export const idempotentReplaysTotal = new client.Counter({
  name: 'wallet_idempotent_replays_total',
  help: 'Requests answered from a stored Idempotency-Key response',
  labelNames: ['operation'] as const,
});

export const requestErrorsTotal = new client.Counter({
  name: 'wallet_request_errors_total',
  help: 'Requests that ended in an error, by error code',
  labelNames: ['code'] as const,
});

const DB_GAUGES = [
  'wallet_ledger_drift_paise',
  'wallet_total_balance_paise',
  'wallet_total_deposits_paise',
  'wallet_accounts',
  'wallet_db_file_bytes',
] as const;

/**
 * Gauges read from the database at scrape time. Registered per app, replacing any previous
 * registration, because tests create many apps in one process.
 */
export function registerDbGauges(db: Db): void {
  for (const name of DB_GAUGES) registry.removeSingleMetric(name);

  const totals = () =>
    db
      .prepare(
        `SELECT (SELECT COALESCE(SUM(balance), 0) FROM accounts) AS balances,
                (SELECT COALESCE(SUM(amount), 0) FROM deposits) AS deposits,
                (SELECT COUNT(*) FROM accounts) AS accounts`,
      )
      .get() as { balances: number; deposits: number; accounts: number };

  // Reconciliation: transfers must never change SUM(balances), so drift must always be 0.
  new client.Gauge({
    name: 'wallet_ledger_drift_paise',
    help: 'SUM(account balances) - SUM(deposits); must always be 0',
    collect() {
      const t = totals();
      this.set(t.balances - t.deposits);
    },
  });
  new client.Gauge({
    name: 'wallet_total_balance_paise',
    help: 'SUM(account balances)',
    collect() {
      this.set(totals().balances);
    },
  });
  new client.Gauge({
    name: 'wallet_total_deposits_paise',
    help: 'SUM(deposits): all money that entered the system',
    collect() {
      this.set(totals().deposits);
    },
  });
  new client.Gauge({
    name: 'wallet_accounts',
    help: 'Number of accounts',
    collect() {
      this.set(totals().accounts);
    },
  });
  new client.Gauge({
    name: 'wallet_db_file_bytes',
    help: 'Size of the SQLite database and WAL files',
    labelNames: ['file'] as const,
    collect() {
      if (db.memory) return;
      for (const [file, path] of [
        ['db', db.name],
        ['wal', `${db.name}-wal`],
      ] as const) {
        this.set({ file }, fs.existsSync(path) ? fs.statSync(path).size : 0);
      }
    },
  });
}
