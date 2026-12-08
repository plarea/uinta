-- Expenses module (issue #176). All user-data tables prefixed exp_
-- and scoped by user_id. Soft deletes via deleted_at, matching the
-- other modules.
--
-- Amount convention: amounts are integer cents, signed from the
-- account holder's perspective — negative is money out (spending, a
-- payment out), positive is money in (income, a refund). Balance
-- snapshots store the balance as the source reports it: funds in the
-- account, and for a credit card or loan the amount owed as a
-- positive number.
--
-- Account numbers are never stored: exp_accounts.last4 is a masked
-- label of exactly 4 alphanumeric characters (enforced in JS and by
-- the CHECK below), never a full number.
--
-- Import idempotency is enforced at the database level: a partial
-- unique index on (user_id, source_name, external_id) WHERE
-- external_id IS NOT NULL covers every imported row (transactions,
-- balance snapshots, recurring streams). Manual rows carry no source
-- fields and sit outside the index. The source CHECK keeps the
-- pairing honest: a row is either manual with both source fields NULL
-- or imported with both set. A soft-deleted imported row still holds
-- its key, so a re-sync revives it in place instead of duplicating.
--
-- Rollout: the module ships dark. The seed at the bottom creates the
-- module:expenses flag definition with default OFF, so the
-- registry's flag gate (src/core/registry.js) ANDs every user's
-- enablement with "off" until the owner targets users from /admin.
-- Agents never flip flags; nothing here enables the module for any
-- account. INSERT OR IGNORE keeps the seed idempotent if the owner
-- already created the flag by hand, and the seed timestamp follows
-- the 0019/0021 convention for seed rows.

CREATE TABLE IF NOT EXISTS exp_accounts (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES core_users(id),
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN
    ('checking', 'savings', 'credit_card', 'loan', 'investment', 'cash', 'other')),
  institution TEXT,                        -- free-text label, e.g. a bank name
  last4       TEXT CHECK (last4 IS NULL OR
    (length(last4) = 4 AND last4 NOT GLOB '*[^A-Za-z0-9]*')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted_at  TEXT                           -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_exp_accounts_user
  ON exp_accounts(user_id, deleted_at);

CREATE TABLE IF NOT EXISTS exp_transactions (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES core_users(id),
  account_id   TEXT NOT NULL REFERENCES exp_accounts(id),
  date         TEXT NOT NULL,              -- YYYY-MM-DD
  amount_cents INTEGER NOT NULL,           -- signed: negative out, positive in
  description  TEXT NOT NULL,
  merchant     TEXT,
  category     TEXT NOT NULL,
  is_transfer  INTEGER NOT NULL DEFAULT 0 CHECK (is_transfer IN (0, 1)),
  source       TEXT NOT NULL CHECK (source IN ('manual', 'import')),
  source_name    TEXT,                       -- set iff source = 'import'
  external_id  TEXT,                       -- the source's own transaction id
  notes        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT,                       -- soft delete only
  CHECK ((source = 'manual' AND source_name IS NULL AND external_id IS NULL)
      OR (source = 'import' AND source_name IS NOT NULL AND external_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_transactions_source_key
  ON exp_transactions(user_id, source_name, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exp_transactions_user_date
  ON exp_transactions(user_id, deleted_at, date);
CREATE INDEX IF NOT EXISTS idx_exp_transactions_user_account
  ON exp_transactions(user_id, account_id, deleted_at, date);

CREATE TABLE IF NOT EXISTS exp_balance_snapshots (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES core_users(id),
  account_id    TEXT NOT NULL REFERENCES exp_accounts(id),
  balance_cents INTEGER NOT NULL,          -- as the source reports it (see header)
  captured_at   TEXT NOT NULL,             -- ISO 8601 timestamp the balance is as of
  source        TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'import')),
  source_name     TEXT,                      -- set iff source = 'import'
  external_id   TEXT,                      -- the source's own snapshot id
  created_at    TEXT NOT NULL,
  deleted_at    TEXT,                      -- soft delete only
  CHECK ((source = 'manual' AND source_name IS NULL AND external_id IS NULL)
      OR (source = 'import' AND source_name IS NOT NULL AND external_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_balance_snapshots_source_key
  ON exp_balance_snapshots(user_id, source_name, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exp_balance_snapshots_user_account
  ON exp_balance_snapshots(user_id, account_id, deleted_at, captured_at);

CREATE TABLE IF NOT EXISTS exp_recurring_streams (
  id                 TEXT PRIMARY KEY,
  user_id            INTEGER NOT NULL REFERENCES core_users(id),
  name               TEXT NOT NULL,
  account_id         TEXT REFERENCES exp_accounts(id),  -- null when not tied to one account
  amount_cents       INTEGER NOT NULL,     -- typical amount, signed as on transactions
  cadence            TEXT NOT NULL CHECK (cadence IN
    ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'irregular')),
  category           TEXT NOT NULL,
  last_seen_date     TEXT,                 -- YYYY-MM-DD, null when not seen yet
  next_expected_date TEXT,                 -- YYYY-MM-DD, null when not projected
  active             INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  source             TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'import')),
  source_name          TEXT,                 -- set iff source = 'import'
  external_id        TEXT,                 -- the source's own stream id
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  deleted_at         TEXT,                 -- soft delete only
  CHECK ((source = 'manual' AND source_name IS NULL AND external_id IS NULL)
      OR (source = 'import' AND source_name IS NOT NULL AND external_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_recurring_streams_source_key
  ON exp_recurring_streams(user_id, source_name, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exp_recurring_streams_user
  ON exp_recurring_streams(user_id, deleted_at);

CREATE TABLE IF NOT EXISTS exp_idempotency (
  user_id         INTEGER NOT NULL REFERENCES core_users(id),
  operation       TEXT NOT NULL,           -- create_account | create_transaction | ...
  idem_key        TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, operation, idem_key)
);

INSERT OR IGNORE INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES
  ('module:expenses', 'Expenses module rollout gate (issue #176).', 0,
   '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
