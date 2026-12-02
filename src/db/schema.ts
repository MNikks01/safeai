// Idempotent schema initialization: safe to run on every startup.
// STRICT tables make SQLite reject non-integer values in INTEGER columns.
// 9007199254740991 = Number.MAX_SAFE_INTEGER, so balances always fit in a JS number.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id         TEXT PRIMARY KEY,
  balance    INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0 AND balance <= 9007199254740991),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS deposits (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount     INTEGER NOT NULL CHECK (amount > 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS transfers (
  id              TEXT PRIMARY KEY,
  from_account_id TEXT NOT NULL REFERENCES accounts(id),
  to_account_id   TEXT NOT NULL REFERENCES accounts(id),
  amount          INTEGER NOT NULL CHECK (amount > 0),
  created_at      TEXT NOT NULL,
  CHECK (from_account_id <> to_account_id)
) STRICT;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key             TEXT PRIMARY KEY,
  request_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body   TEXT NOT NULL,
  created_at      TEXT NOT NULL
) STRICT;
`;
