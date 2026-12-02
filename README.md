# Mini Wallet API

A small wallet service: create accounts, deposit money, transfer between accounts and read
balances. The focus is financial correctness: transfers are atomic, balances can never go
negative, and retries with an `Idempotency-Key` never move money twice.

> This is a simplified wallet service, **not** a complete financial ledger. It stores a
> mutable balance per account plus an audit row per deposit and transfer, rather than a
> double-entry journal.

All amounts are **integer paise** (₹1 = 100 paise). Currency is always `INR`.

## Tech stack

Node.js (>= 20) · TypeScript (strict) · Express 5 · SQLite via better-sqlite3 · Zod · Vitest +
Supertest · ESLint · Prettier

## Getting started

```bash
npm install
npm start            # http://localhost:3000, database at ./data/wallet.db
```

Other scripts:

| Command              | What it does                                    |
| -------------------- | ----------------------------------------------- |
| `npm run dev`        | Start with file watching                        |
| `npm test`           | Run the test suite                              |
| `npm run check`      | Typecheck + lint + format check + tests         |
| `npm run build`      | Compile to `dist/`                              |
| `npm run start:prod` | Run the compiled server (`node dist/server.js`) |

Configuration (environment variables, see `.env.example`):

| Variable        | Default            |
| --------------- | ------------------ |
| `PORT`          | `3000`             |
| `DATABASE_PATH` | `./data/wallet.db` |

The schema is created on startup (`CREATE TABLE IF NOT EXISTS`), so there is no separate
migration step.

## Docker and scaling

```bash
docker compose up -d --build           # nginx on :8080 + 3 API replicas
docker compose up -d --scale api=5     # scale out (or in) at any time
docker compose down                    # data survives in the wallet-data volume
```

```
client → nginx :8080 (least_conn, rate limit) → api ×N (non-root, read-only fs) → SQLite on shared volume
```

- **Load balancing:** nginx re-resolves the `api` service name every 5s (`server api:3000
resolve`). Replicas added or removed with `--scale` start or stop receiving traffic without
  an nginx restart. The `X-Served-By` response header shows which replica answered.
- **No double execution:** nginx never retries a POST on another replica. A client retry is
  protected by `Idempotency-Key`, which works across replicas because the keys live in the
  shared database.
- **Graceful shutdown:** `init: true` (tini) forwards SIGTERM. The app drains in-flight requests
  and closes the DB. `stop_grace_period` (15s) is longer than the app's 10s forced-exit timeout.
- **Hardening:** non-root `node` user, read-only root filesystem, CPU/memory limits,
  healthchecks, restart policy, a per-IP rate limit (50 req/s, burst 100, then 429), and
  `nosniff`/`DENY` headers. Only nginx is published to the host.

**Why there is no connection pool:** better-sqlite3 is synchronous and in-process. A second
connection in the same process could never run while the first is busy, so a pool adds
overhead and no throughput. One connection per process is the intended design. Throughput
scales by adding processes (replicas).

**Scaling limits (SQLite):** replicas share one database file, so they must run on **one host**
(local volume, never NFS), and writes stay single-writer. Replicas add capacity for HTTP,
validation and reads, not parallel writes. Compose also scales manually; it has no autoscaler.
Real multi-host autoscaling (Kubernetes HPA, ECS) needs a networked database such as
PostgreSQL with a `pg` connection pool. See "What I would improve".

## Logging, monitoring and observability

| URL                | What                                                   |
| ------------------ | ------------------------------------------------------ |
| `localhost:3001`   | Grafana, "Wallet API" dashboard (anonymous read-only)  |
| `localhost:9090`   | Prometheus: targets, queries, alerts                   |
| `api:3000/metrics` | Per-replica metrics (internal only; nginx returns 404) |

Prometheus and Grafana bind to `127.0.0.1` only. `docker compose` needs `GRAFANA_ADMIN_PASSWORD`
in `.env` (see `.env.example`).

**Logs.** JSON on stdout (pino), rotated by Docker (`10m × 3` per container), level set by
`LOG_LEVEL`. nginx generates a request ID, passes it as `X-Request-ID`, and returns it to the
client. The same ID is in the nginx access line and in every app line for that request, so one
`grep` follows a request across the load balancer and replica. Business events are logged as
`account.created`, `deposit.completed` and `transfer.completed`. Rejections are logged at `warn`
with their error code, and unexpected errors at `error` with the stack (logs only, never the
response). Health and metrics polling is not logged.

**Metrics** (`prom-client`; Grafana rows follow this table):

| Area     | Signal                        | Metric / query                                                                                       |
| -------- | ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| API      | Request count by endpoint     | `http_request_duration_seconds_count{method,route,status}`                                           |
| API      | Error rate (4xx / 5xx)        | same, filtered by `status`                                                                           |
| API      | P50 / P95 / P99 latency       | `histogram_quantile` over `http_request_duration_seconds_bucket`                                     |
| API      | Active requests               | `http_requests_in_flight`                                                                            |
| Node.js  | Event loop lag / utilization  | `nodejs_eventloop_lag_p99_seconds`, `nodejs_eventloop_utilization`                                   |
| Node.js  | CPU (also as % of limit)      | `process_cpu_seconds_total`                                                                          |
| Node.js  | Heap and RSS                  | `nodejs_heap_size_used_bytes`, `process_resident_memory_bytes`                                       |
| Node.js  | GC duration                   | `nodejs_gc_duration_seconds{kind}`                                                                   |
| Database | Write-lock wait               | `wallet_db_lock_wait_seconds{operation}`                                                             |
| Database | Transaction duration          | `wallet_db_transaction_duration_seconds{operation,outcome}`                                          |
| Database | Commit / rollback count       | `wallet_db_transactions_total{operation,outcome}`                                                    |
| Database | `SQLITE_BUSY` count           | `wallet_db_busy_total{operation}`                                                                    |
| Database | Database and WAL size         | `wallet_db_file_bytes{file="db"\|"wal"}`                                                             |
| Database | Writer utilization            | `sum(rate(wallet_db_transaction_duration_seconds_sum[1m]))` (1 = saturated)                          |
| Wallet   | Successful / failed transfers | `wallet_transfers_total{outcome="success"\|<error code>}`                                            |
| Wallet   | Insufficient funds rejections | `wallet_transfers_total{outcome="insufficient_funds"}`                                               |
| Wallet   | Idempotency replays           | `wallet_idempotent_replays_total{operation}`                                                         |
| Wallet   | Total balance reconciliation  | `wallet_total_balance_paise`, `wallet_total_deposits_paise`, `wallet_ledger_drift_paise` (must be 0) |
| Scaling  | Replicas up, load per replica | `up{job="wallet-api"}`, requests/s by `instance`                                                     |
| Scaling  | Load balancer connections     | `nginx_connections_*`, `nginx_http_requests_total` (nginx exporter)                                  |

Business counters move only after the transaction commits. Routes are labelled by template
(`/accounts/:accountId/balance`), never by raw URL, so label cardinality stays bounded.

**"Connection pool" metrics.** better-sqlite3 has no pool: each replica holds one synchronous
connection, and SQLite allows one writer per host. The scaling bottleneck is that write lock, so
the metrics a pool would expose are taken from the lock instead:

| Pool concept      | Here                                                            |
| ----------------- | --------------------------------------------------------------- |
| Acquire wait time | `wallet_db_lock_wait_seconds`: time inside `BEGIN IMMEDIATE`    |
| Connection in use | `wallet_db_transaction_duration_seconds`: lock hold time        |
| Pool utilization  | writer utilization (lock-held seconds per second, all replicas) |
| Pool exhausted    | `wallet_db_busy_total`: lock not acquired within `busy_timeout` |

When writer utilization nears 1 or lock wait climbs, more replicas will not help: that is the
signal to move to PostgreSQL. When event-loop utilization or CPU climbs instead, add replicas.

**Alerts** (`deploy/prometheus/alerts.yml`, 13 rules, visible on Prometheus's Alerts page):

- correctness: `LedgerDrift`
- availability: `ReplicaDown`, `NoReplicas`, `LoadBalancerDown`
- API: `HighServerErrorRate` (> 1% 5xx), `HighTransferLatency` (p99 > 250ms)
- saturation: `EventLoopSaturated`, `HighEventLoopLag`, `CpuNearLimit`, `MemoryNearLimit`
- database: `DatabaseBusy`, `WriteLockContention` (p95 > 50ms), `WalTooLarge`

The dashboard is generated by `deploy/grafana/dashboard.mjs` (`npm run dashboard`). nginx's own
errors (429 rate limit, 502/503/504 with no healthy replica) use the API's JSON error format.

**Operations:** structured JSON logs, request/correlation ID, `GET /health`, graceful shutdown
(see above).

Not included: Alertmanager routing (Slack/PagerDuty), distributed tracing (OpenTelemetry),
central log storage (Loki/ELK), and per-container cgroup metrics (cAdvisor). CPU and memory
are shown as a fraction of the compose limits instead.

## API

Errors always have the shape `{ "error": { "code": "...", "message": "...", "details"?: [...] } }`.

### `POST /accounts` → `201`

```json
{ "id": "acc_5f0c…", "balance": 0, "currency": "INR", "createdAt": "2026-12-02T10:00:00.000Z" }
```

### `POST /accounts/:accountId/deposit` → `201`

Optional header: `Idempotency-Key`.

Request: `{ "amount": 10000 }`

```json
{
  "depositId": "dep_…",
  "accountId": "acc_…",
  "amount": 10000,
  "balance": 10000,
  "currency": "INR",
  "createdAt": "…"
}
```

### `POST /transfers` → `201`

Optional header: `Idempotency-Key`.

Request: `{ "fromAccountId": "acc_A", "toAccountId": "acc_B", "amount": 5000 }`

```json
{
  "id": "txf_…",
  "fromAccountId": "acc_A",
  "toAccountId": "acc_B",
  "amount": 5000,
  "currency": "INR",
  "createdAt": "…"
}
```

### `GET /accounts/:accountId/balance` → `200`

```json
{ "accountId": "acc_A", "balance": 5000, "currency": "INR" }
```

### `GET /health` → `200`

```json
{ "status": "ok" }
```

### Error codes

| Status | Code                     | When                                                   |
| ------ | ------------------------ | ------------------------------------------------------ |
| 400    | `VALIDATION_ERROR`       | Missing/extra fields, amount not a positive integer    |
| 400    | `BAD_REQUEST`            | Malformed JSON                                         |
| 400    | `SAME_ACCOUNT`           | Transfer source equals destination                     |
| 404    | `ACCOUNT_NOT_FOUND`      | Account does not exist                                 |
| 409    | `INSUFFICIENT_FUNDS`     | Source balance is lower than the amount                |
| 409    | `IDEMPOTENCY_KEY_REUSED` | Key already used with a different payload or operation |
| 409    | `CONSTRAINT_VIOLATION`   | Balance would exceed the maximum (2^53 − 1 paise)      |
| 503    | `BUSY`                   | Database lock wait timed out; safe to retry            |
| 500    | `INTERNAL_ERROR`         | Unexpected error (details are logged, never returned)  |

### Example session

```bash
A=$(curl -s -XPOST localhost:3000/accounts | jq -r .id)
B=$(curl -s -XPOST localhost:3000/accounts | jq -r .id)
curl -s -XPOST localhost:3000/accounts/$A/deposit -H 'Content-Type: application/json' -d '{"amount":10000}'
curl -s -XPOST localhost:3000/transfers -H 'Content-Type: application/json' -H 'Idempotency-Key: order-42' \
  -d "{\"fromAccountId\":\"$A\",\"toAccountId\":\"$B\",\"amount\":5000}"
curl -s localhost:3000/accounts/$B/balance
```

## Design

```
src/
  app.ts                      Express app factory: createApp(db)
  server.ts                   Startup + graceful shutdown (SIGINT/SIGTERM)
  config.ts                   Env config, validated with Zod
  db/                         Connection setup (pragmas) and schema
  modules/
    accounts/                 account.routes.ts (HTTP) + account.service.ts (logic + SQL)
    transfers/                transfer.routes.ts (HTTP) + transfer.service.ts (logic + SQL)
    idempotency.ts            Idempotency-Key handling
  middleware/error-handler.ts Central error → JSON mapping
  utils/                      Errors, validation, money schema
tests/                        accounts, transfers, idempotency, concurrency
```

- Routes only parse and validate input, then shape the response. Services own the transactions.
  The SQL is short enough to live in the services, so there is no separate repository layer.
- `createApp(db)` receives its database, so every test runs against its own in-memory database.
- SQL is always parameterized (`?` placeholders). Tables are `STRICT`, so SQLite itself rejects
  non-integer amounts.

### How atomic transfers work

`transfer()` runs inside `db.transaction(...).immediate()`, which is `BEGIN IMMEDIATE … COMMIT`:

1. Check that both accounts exist (404 otherwise).
2. Conditional debit, where the balance check and the update are one statement:
   `UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?`.
   If it changes 0 rows, the transfer is rejected with `INSUFFICIENT_FUNDS`.
3. Credit the destination, and verify exactly 1 row changed.
4. Insert the `transfers` audit row.

Any exception at any step rolls back the whole transaction, so there is never a partial
transfer. A test injects a failure at step 4 and checks that the debit from step 2 was undone.
`CHECK (balance >= 0)` on the table is a second safety net.

### Concurrency

- better-sqlite3 is synchronous. In one process, each transaction runs to completion before the
  event loop handles the next request, so two requests cannot interleave inside a transfer.
- That alone is not relied on. `BEGIN IMMEDIATE` takes SQLite's write lock at the _start_ of
  the transaction, so writers on other connections or processes wait instead of reading a stale
  balance. A deferred transaction that upgrades from read to write can fail with
  `SQLITE_BUSY`; taking the lock up front avoids that. `busy_timeout = 5000` makes waiters
  queue, and WAL mode keeps reads from blocking.
- `tests/concurrency.test.ts` checks this two ways: 10 parallel HTTP transfers, and 10 worker
  threads, each with its **own SQLite connection**, all starting at the same moment. Both assert
  exact success/rejection counts, final balances, and `SUM(balances) == SUM(deposits)`.

### Idempotency

Send an `Idempotency-Key` header (1–255 chars) on deposits or transfers.

- The request fingerprint is a SHA-256 of the operation name plus the validated payload.
- The key lookup, the money movement and the key insert happen in **one** IMMEDIATE
  transaction. Concurrent duplicates therefore serialize: the first one commits the operation
  and the stored response together, and the rest find the key and replay that response.
  Replays carry the `Idempotent-Replayed: true` header.
- Same key with a different payload or operation returns `409 IDEMPOTENCY_KEY_REUSED`.
- Failed operations (for example insufficient funds) roll back and store nothing, so the same
  key can be retried after the client fixes the cause.

## Known limitations

- Single SQLite file: one writer at a time, and only one machine. Fine for this scope, but it
  does not scale horizontally.
- Balances are mutable columns rather than being derived from an append-only double-entry ledger.
- No authentication or authorization: anyone can move money between any accounts.
- Idempotency keys are global (not scoped per client) and never expire.
- No withdrawals, transaction history endpoint, or pagination.
- One currency (INR).

## What I would improve for production

Replace the mutable balance with a **double-entry ledger**: every movement writes balanced
debit and credit entries, and balances are derived from (or reconciled against) those entries.
Run it on PostgreSQL with row-level locking (`SELECT … FOR UPDATE`) and serializable retries,
and add per-client authentication with idempotency keys scoped to the client.
