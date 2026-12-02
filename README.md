# Mini Wallet API

A small wallet service: create accounts, deposit money, transfer between accounts and read
balances. The focus is financial correctness: transfers are atomic, balances can never go
negative, and retries with an `Idempotency-Key` never move money twice.

> This is a simplified wallet service, **not** a complete financial ledger. It stores a
> mutable balance per account plus an audit row per deposit and transfer, rather than a
> double-entry journal.

All amounts are **integer paise** (₹1 = 100 paise). Currency is always `INR`.

## Tech stack

Node.js (>= 20) · TypeScript (strict) · Express 5 · PostgreSQL via `pg` · Zod · Vitest +
Supertest · ESLint · Prettier

## Getting started

```bash
npm install
cp .env.example .env               # then set the passwords
docker compose up -d postgres      # PostgreSQL on 127.0.0.1:5432
npm start                          # http://localhost:3000
```

Other scripts:

| Command              | What it does                                    |
| -------------------- | ----------------------------------------------- |
| `npm run dev`        | Start with file watching                        |
| `npm test`           | Run the test suite (needs the Postgres above)   |
| `npm run check`      | Typecheck + lint + format check + tests         |
| `npm run build`      | Compile to `dist/`                              |
| `npm run start:prod` | Run the compiled server (`node dist/server.js`) |

Configuration (environment variables, see `.env.example`):

| Variable            | Default                                          |
| ------------------- | ------------------------------------------------ |
| `PORT`              | `3000`                                           |
| `DATABASE_URL`      | `postgres://wallet:wallet@localhost:5432/wallet` |
| `DB_POOL_MAX`       | `10` (connections per process)                   |
| `TEST_DATABASE_URL` | same as the `DATABASE_URL` default (tests only)  |

The schema is created on startup (`CREATE TABLE IF NOT EXISTS`) under a Postgres advisory lock,
so replicas starting together do not race. There is no separate migration step. Each test runs
in its own throwaway schema, so test files run in parallel against one database.

## Docker and scaling

```bash
docker compose up -d --build           # nginx on :8080 + 3 API replicas
docker compose up -d --scale api=5     # scale out (or in) at any time
docker compose down                    # data survives in the postgres-data volume
```

```
client → nginx :8080 (least_conn, rate limit) → api ×N (non-root, read-only fs, stateless) → PostgreSQL
```

- **Load balancing:** nginx re-resolves the `api` service name every 5s (`server api:3000
resolve`). Replicas added or removed with `--scale` start or stop receiving traffic without
  an nginx restart. The `X-Served-By` response header shows which replica answered.
- **No double execution:** nginx never retries a POST on another replica. A client retry is
  protected by `Idempotency-Key`, which works across replicas because the keys live in the
  shared database.
- **Graceful shutdown:** `init: true` (tini) forwards SIGTERM. The app drains in-flight requests
  and closes the connection pool. `stop_grace_period` (15s) is longer than the app's 10s forced-exit timeout.
- **Hardening:** non-root `node` user, read-only root filesystem, CPU/memory limits,
  healthchecks, restart policy, a per-IP rate limit (50 req/s, burst 100, then 429), and
  `nosniff`/`DENY` headers. Only nginx is published to the host.

**Connection pool:** each replica holds a `pg` pool (`DB_POOL_MAX`, default 10).
`DB_POOL_MAX × replicas` must stay below Postgres `max_connections` (100 by default); past
about 10 replicas, put PgBouncer in front of Postgres. Waiting more than 5s for a connection,
or more than `lock_timeout` (5s) for a row lock, returns `503 BUSY` instead of hanging.

**Scaling limits:** the API replicas are stateless, so they scale out freely (Compose scales
manually; Kubernetes HPA or ECS would autoscale on CPU or event-loop utilization). Postgres is
a single instance here: one machine, no replica or failover. Writes to the _same_ account
serialize on its row lock, which bounds throughput for one very hot account.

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

| Area     | Signal                        | Metric / query                                                                                                                                                              |
| -------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API      | Request count by endpoint     | `http_request_duration_seconds_count{method,route,status}`                                                                                                                  |
| API      | Error rate (4xx / 5xx)        | same, filtered by `status`                                                                                                                                                  |
| API      | P50 / P95 / P99 latency       | `histogram_quantile` over `http_request_duration_seconds_bucket`                                                                                                            |
| API      | Active requests               | `http_requests_in_flight`                                                                                                                                                   |
| Node.js  | Event loop lag / utilization  | `nodejs_eventloop_lag_p99_seconds`, `nodejs_eventloop_utilization`                                                                                                          |
| Node.js  | CPU (also as % of limit)      | `process_cpu_seconds_total`                                                                                                                                                 |
| Node.js  | Heap and RSS                  | `nodejs_heap_size_used_bytes`, `process_resident_memory_bytes`                                                                                                              |
| Node.js  | GC duration                   | `nodejs_gc_duration_seconds{kind}`                                                                                                                                          |
| Database | Pool acquire wait             | `wallet_db_pool_acquire_seconds{operation}`                                                                                                                                 |
| Database | Transaction duration          | `wallet_db_transaction_duration_seconds{operation,outcome}`                                                                                                                 |
| Database | Commit / rollback count       | `wallet_db_transactions_total{operation,outcome}`                                                                                                                           |
| Database | `BUSY` (503) count            | `wallet_db_busy_total{operation}`                                                                                                                                           |
| Database | Pool connections              | `wallet_db_pool_connections{state="total"\|"idle"\|"waiting"}`                                                                                                              |
| Database | Database size                 | `wallet_db_size_bytes`                                                                                                                                                      |
| Wallet   | Deposits / withdrawals        | `wallet_deposits_total`, `wallet_withdrawals_total`, `wallet_*_paise_total` (amounts)                                                                                       |
| Wallet   | Successful / failed transfers | `wallet_transfers_total{outcome="success"\|<error code>}`                                                                                                                   |
| Wallet   | Insufficient funds rejections | `wallet_transfers_total{outcome="insufficient_funds"}`                                                                                                                      |
| Wallet   | Idempotency replays           | `wallet_idempotent_replays_total{operation}`                                                                                                                                |
| Wallet   | Total balance reconciliation  | `wallet_total_balance_paise`, `wallet_total_deposits_paise`, `wallet_total_withdrawals_paise`, `wallet_ledger_drift_paise` = balances − (deposits − withdrawals), must be 0 |
| Scaling  | Replicas up, load per replica | `up{job="wallet-api"}`, requests/s by `instance`                                                                                                                            |
| Scaling  | Load balancer connections     | `nginx_connections_*`, `nginx_http_requests_total` (nginx exporter)                                                                                                         |

Business counters move only after the transaction commits. Routes are labelled by template
(`/accounts/:accountId/balance`), never by raw URL, so label cardinality stays bounded.

**When to scale what.** If event-loop utilization or CPU climbs, add API replicas. If pool
acquire wait climbs or `waiting` stays above 0 while Postgres has headroom, raise
`DB_POOL_MAX`. If transaction duration climbs, Postgres itself is the bottleneck: tune it,
add PgBouncer, or move reads to a replica.

## Authentication

Every route except `/health` needs `Authorization: Bearer <JWT>`. The API only verifies tokens;
issuing them is the identity provider's job.

- **Verification** (`jose`): signature, `iss` = `JWT_ISSUER`, `aud` = `JWT_AUDIENCE`, `exp`
  (30s clock tolerance), and `sub` must be present. Algorithms are pinned per key type, so
  `alg: none` and HS256/RS256 confusion are rejected.
- **Keys:** set exactly one of `JWT_JWKS_URL` (production: the provider's JWKS, RS256/ES256,
  cached and refetched on key rotation) or `JWT_SECRET` (local dev: HS256, at least 32 bytes).
  With neither, both, or no issuer/audience, the server refuses to start.
- **Ownership:** `sub` is the user id. An account belongs to the user who created it. Balance,
  deposit, and transfer-from require ownership; anyone else gets `404 ACCOUNT_NOT_FOUND`, the
  same as a missing account, so ids cannot be probed. Transfers _to_ any existing account are
  allowed (paying someone).
- **Idempotency keys** are per user, so two users choosing the same key never collide.
- Rejections return `401 UNAUTHORIZED` with `WWW-Authenticate: Bearer`. The reason (expired,
  bad signature, …) is logged, never returned. The token itself is redacted from logs, and
  every log line of an authenticated request carries `userId`.

Local token: `npm run token -- alice` (signs with `JWT_SECRET` from `.env`, valid 1h).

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

### `POST /accounts/:accountId/withdraw` → `201`

Optional header: `Idempotency-Key`. Owner only.

Request: `{ "amount": 3000 }`

```json
{
  "withdrawalId": "wdr_…",
  "accountId": "acc_…",
  "amount": 3000,
  "balance": 7000,
  "currency": "INR",
  "createdAt": "…"
}
```

### `GET /accounts` → `200`

The caller's accounts, newest first. Query: `limit` (1–100, default 20), `cursor`.

```json
{
  "items": [{ "id": "acc_…", "balance": 7000, "currency": "INR", "createdAt": "…" }],
  "nextCursor": "WyIyMDI2LTEy…"
}
```

### `GET /accounts/:accountId/transactions` → `200`

Every money movement on one account, newest first. Owner only. Same `limit` / `cursor` query.
`type` is `deposit`, `withdrawal`, `transfer_in` or `transfer_out`; `counterpartyAccountId` is the
other account of a transfer and `null` otherwise.

```json
{
  "items": [
    {
      "id": "txf_…",
      "type": "transfer_out",
      "amount": 3000,
      "counterpartyAccountId": "acc_B",
      "currency": "INR",
      "createdAt": "…"
    }
  ],
  "nextCursor": null
}
```

**Pagination** is keyset over `(createdAt, id)`: pass `nextCursor` back as `cursor` until it is
`null`. Unlike `OFFSET`, pages do not skip or repeat items when new rows arrive meanwhile.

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
| 400    | `INVALID_CURSOR`         | `cursor` was not produced by this API                  |
| 401    | `UNAUTHORIZED`           | Missing, invalid or expired bearer token               |
| 404    | `ACCOUNT_NOT_FOUND`      | Account does not exist, or belongs to another user     |
| 409    | `INSUFFICIENT_FUNDS`     | Balance is lower than the transfer/withdrawal amount   |
| 409    | `IDEMPOTENCY_KEY_REUSED` | Key already used with a different payload or operation |
| 409    | `CONSTRAINT_VIOLATION`   | Balance would exceed the maximum (2^53 − 1 paise)      |
| 503    | `BUSY`                   | Database lock wait timed out; safe to retry            |
| 500    | `INTERNAL_ERROR`         | Unexpected error (details are logged, never returned)  |

### Example session

```bash
AUTH="Authorization: Bearer $(npm run -s token -- alice)"
A=$(curl -s -XPOST localhost:3000/accounts -H "$AUTH" | jq -r .id)
B=$(curl -s -XPOST localhost:3000/accounts -H "$AUTH" | jq -r .id)
curl -s -XPOST localhost:3000/accounts/$A/deposit -H "$AUTH" -H 'Content-Type: application/json' -d '{"amount":10000}'
curl -s -XPOST localhost:3000/transfers -H "$AUTH" -H 'Content-Type: application/json' -H 'Idempotency-Key: order-42' \
  -d "{\"fromAccountId\":\"$A\",\"toAccountId\":\"$B\",\"amount\":5000}"
curl -s localhost:3000/accounts/$B/balance -H "$AUTH"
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
- `createApp(db)` receives its connection pool, so every test runs against its own schema.
- SQL is always parameterized (`$1` placeholders). Money columns are `BIGINT` with `CHECK`
  constraints, capped at `Number.MAX_SAFE_INTEGER` so they parse into JS numbers exactly.

### How atomic transfers work

`transfer()` runs inside one `BEGIN … COMMIT` on a single pooled connection:

1. Lock both account rows: `SELECT id FROM accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE`.
   A missing row returns 404.
2. Conditional debit, where the balance check and the update are one statement:
   `UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1`.
   If it changes 0 rows, the transfer is rejected with `INSUFFICIENT_FUNDS`.
3. Credit the destination, and verify exactly 1 row changed.
4. Insert the `transfers` audit row.

Any exception at any step rolls back the whole transaction, so there is never a partial
transfer. A test injects a failure at step 4 and checks that the debit from step 2 was undone.
`CHECK (balance >= 0)` on the table is a second safety net.

### Concurrency

- Both account rows are locked with `SELECT … FOR UPDATE` before any change, so a second
  transfer touching either account waits for the first to commit, then reads the new balance.
- Rows are locked in `id` order. Without that, A→B and B→A running together lock the rows in
  opposite order and Postgres aborts one with `deadlock detected`.
- Deposits take the row lock through their `UPDATE … RETURNING balance`.
- `tests/concurrency.test.ts` checks this three ways: 10 parallel HTTP transfers; 100 transfers
  over 10 real connections against one source row; and 50 opposite-direction transfers (removing
  `FOR UPDATE` makes that test fail with `deadlock detected`). The tests assert exact
  success/rejection counts, final balances, and `SUM(balances) == SUM(deposits)`.

### Idempotency

Send an `Idempotency-Key` header (1–255 chars) on deposits or transfers.

- The request fingerprint is a SHA-256 of the operation name plus the validated payload.
- The key lookup, the money movement and the key insert happen in **one** transaction, which
  first takes `pg_advisory_xact_lock` on the key. Concurrent duplicates therefore queue: the
  first one commits the operation and the stored response together, and the rest find the key
  and replay that response.
  Replays carry the `Idempotent-Replayed: true` header.
- Same key with a different payload or operation returns `409 IDEMPOTENCY_KEY_REUSED`.
- Failed operations (for example insufficient funds) roll back and store nothing, so the same
  key can be retried after the client fixes the cause.

## Known limitations

- Single Postgres instance: no replication, failover or backups configured.
- Balances are mutable columns rather than being derived from an append-only double-entry ledger.
- Authorization is ownership only: no roles, no admin access, no shared accounts.
- Deposits are allowed by the account owner with any amount. In a real wallet, money would
  enter through a payment provider's verified callback, not a user call.
- Token revocation relies on short expiry; there is no deny-list.
- Idempotency keys never expire.
- One currency (INR).

## What I would improve for production

Replace the mutable balance with a **double-entry ledger**: every movement writes balanced
debit and credit entries, and balances are derived from (or reconciled against) those entries.
Add managed Postgres with replicas and point-in-time recovery, versioned migrations (instead of
startup `CREATE TABLE IF NOT EXISTS`), deposits through a payment provider's verified webhooks,
and per-user rate limits.
