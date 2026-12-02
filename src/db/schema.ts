// Idempotent schema initialization: safe to run on every startup.
// 9007199254740991 = Number.MAX_SAFE_INTEGER, so BIGINT balances always fit in a JS number.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL, -- JWT sub of the user who created it
  balance    BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0 AND balance <= 9007199254740991),
  created_at TIMESTAMPTZ NOT NULL
);
-- shortcut: databases created before auth get a nullable column, so their old accounts are
-- owned by nobody and unreachable; replace with versioned migrations before real data exists.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS owner_id TEXT;
CREATE INDEX IF NOT EXISTS accounts_owner_id_idx ON accounts (owner_id);

CREATE TABLE IF NOT EXISTS deposits (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount     BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS deposits_account_id_idx ON deposits (account_id);

CREATE TABLE IF NOT EXISTS withdrawals (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount     BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS withdrawals_account_id_idx ON withdrawals (account_id);

CREATE TABLE IF NOT EXISTS transfers (
  id              TEXT PRIMARY KEY,
  from_account_id TEXT NOT NULL REFERENCES accounts(id),
  to_account_id   TEXT NOT NULL REFERENCES accounts(id),
  amount          BIGINT NOT NULL CHECK (amount > 0),
  created_at      TIMESTAMPTZ NOT NULL,
  CHECK (from_account_id <> to_account_id)
);
CREATE INDEX IF NOT EXISTS transfers_from_account_id_idx ON transfers (from_account_id);
CREATE INDEX IF NOT EXISTS transfers_to_account_id_idx ON transfers (to_account_id);

-- JSON (not JSONB) keeps the stored response byte-for-byte, including key order.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key             TEXT PRIMARY KEY,
  request_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body   JSON NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL
);
`;
