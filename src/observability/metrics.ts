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

// ---------- Database (PostgreSQL, one connection pool per replica) ----------
export const dbPoolAcquire = new client.Histogram({
  name: 'wallet_db_pool_acquire_seconds',
  help: 'Time waiting for a free pooled connection before a write transaction',
  labelNames: ['operation'] as const,
  buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
});

export const dbTransactionDuration = new client.Histogram({
  name: 'wallet_db_transaction_duration_seconds',
  help: 'Write transaction duration, from BEGIN to COMMIT/ROLLBACK (row locks are held this long)',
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
  help: 'Transactions failed by pool exhaustion, lock_timeout or statement_timeout (answered 503)',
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

export const withdrawalsTotal = new client.Counter({
  name: 'wallet_withdrawals_total',
  help: 'Committed withdrawals',
});

export const withdrawnPaiseTotal = new client.Counter({
  name: 'wallet_withdrawn_paise_total',
  help: 'Sum of committed withdrawal amounts in paise',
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
  'wallet_total_withdrawals_paise',
  'wallet_accounts',
  'wallet_db_size_bytes',
  'wallet_db_pool_connections',
] as const;

/**
 * Gauges read from the database at scrape time. Registered per app, replacing any previous
 * registration, because tests create many apps in one process.
 */
export function registerDbGauges(db: Db): void {
  for (const name of DB_GAUGES) registry.removeSingleMetric(name);

  type Snapshot = {
    balances: number;
    deposits: number;
    withdrawals: number;
    accounts: number;
    bytes: number;
    pool: { total: number; idle: number; waiting: number };
  };
  // Gauges collected in one scrape share one query.
  let inFlight: Promise<Snapshot> | undefined;
  const snapshot = (): Promise<Snapshot> =>
    (inFlight ??= (async () => {
      // Sampled before the query, which would otherwise count itself as an in-use connection.
      const pool = { total: db.totalCount, idle: db.idleCount, waiting: db.waitingCount };
      try {
        // SUM(bigint) is NUMERIC in Postgres; cast back so pg parses it as a number.
        const { rows } = await db.query<Omit<Snapshot, 'pool'>>(
          `SELECT (SELECT COALESCE(SUM(balance), 0) FROM accounts)::bigint AS balances,
                  (SELECT COALESCE(SUM(amount), 0) FROM deposits)::bigint AS deposits,
                  (SELECT COALESCE(SUM(amount), 0) FROM withdrawals)::bigint AS withdrawals,
                  (SELECT COUNT(*) FROM accounts) AS accounts,
                  pg_database_size(current_database()) AS bytes`,
        );
        return { ...(rows[0] as Omit<Snapshot, 'pool'>), pool };
      } finally {
        inFlight = undefined;
      }
    })());

  // Reconciliation: money enters only by deposit and leaves only by withdrawal; transfers
  // move it between accounts. So drift must always be 0.
  new client.Gauge({
    name: 'wallet_ledger_drift_paise',
    help: 'SUM(account balances) - (SUM(deposits) - SUM(withdrawals)); must always be 0',
    async collect() {
      const t = await snapshot();
      this.set(t.balances - (t.deposits - t.withdrawals));
    },
  });
  new client.Gauge({
    name: 'wallet_total_balance_paise',
    help: 'SUM(account balances)',
    async collect() {
      this.set((await snapshot()).balances);
    },
  });
  new client.Gauge({
    name: 'wallet_total_deposits_paise',
    help: 'SUM(deposits): all money that entered the system',
    async collect() {
      this.set((await snapshot()).deposits);
    },
  });
  new client.Gauge({
    name: 'wallet_total_withdrawals_paise',
    help: 'SUM(withdrawals): all money that left the system',
    async collect() {
      this.set((await snapshot()).withdrawals);
    },
  });
  new client.Gauge({
    name: 'wallet_accounts',
    help: 'Number of accounts',
    async collect() {
      this.set((await snapshot()).accounts);
    },
  });
  new client.Gauge({
    name: 'wallet_db_size_bytes',
    help: 'Size of the PostgreSQL database on disk',
    async collect() {
      this.set((await snapshot()).bytes);
    },
  });
  new client.Gauge({
    name: 'wallet_db_pool_connections',
    help: 'Pool connections on this replica: total open, idle, and requests waiting for one',
    labelNames: ['state'] as const,
    async collect() {
      const { pool } = await snapshot();
      this.set({ state: 'total' }, pool.total);
      this.set({ state: 'idle' }, pool.idle);
      this.set({ state: 'waiting' }, pool.waiting);
    },
  });
}
