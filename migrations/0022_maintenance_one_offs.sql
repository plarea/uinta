-- One-off maintenance items (#174): maint_tasks gains items with no
-- recurring interval. interval_value and interval_unit become
-- nullable (both NULL = a one-off item; both set = a recurring
-- schedule, as before), and a nullable completed_at column records
-- when a one-off was completed by recording maintenance against it
-- (null = still open). A pair CHECK keeps the two interval columns
-- in agreement at the database level, matching the API's
-- both-or-neither validation, in the spirit of migration 0018.
--
-- SQLite cannot relax a NOT NULL or add a column pair with CHECKs
-- in place, so maint_tasks is rebuilt once, following the pattern
-- of migrations 0012/0018: maint_records references maint_tasks
-- (task_id), so the child's rows are first staged in a
-- foreign-key-free hold table and the child dropped; the parent is
-- rebuilt while nothing references it; then the child is recreated
-- with exactly its current definition and the rows copied back.
-- With the child staged aside, no statement here drops a referenced
-- table or copies a row whose parent is missing, so the migration
-- runs under ordinary immediate foreign-key enforcement.

-- Step 1: stage the referencing child's rows in a hold table with
-- no foreign keys (see header), then drop the child.

CREATE TABLE maint_records_hold (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  asset_id     TEXT NOT NULL,
  task_id      TEXT,
  title        TEXT NOT NULL,
  performed_at TEXT NOT NULL,
  cost_cents   INTEGER,
  notes        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT
);
INSERT INTO maint_records_hold
  (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
   notes, created_at, updated_at, deleted_at)
  SELECT id, user_id, asset_id, task_id, title, performed_at, cost_cents,
   notes, created_at, updated_at, deleted_at
  FROM maint_records;
DROP TABLE maint_records;

-- Step 2: rebuild the parent; nothing references it now. Existing
-- rows are all recurring and open, so completed_at starts NULL.

CREATE TABLE maint_tasks_new (
  id                  TEXT PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES core_users(id),
  asset_id            TEXT NOT NULL REFERENCES maint_assets(id),
  title               TEXT NOT NULL,
  interval_value      INTEGER,               -- >= 1; NULL for a one-off item
  interval_unit       TEXT CHECK (interval_unit IS NULL OR interval_unit IN ('day', 'week', 'month', 'year')),
  last_completed_date TEXT,                  -- YYYY-MM-DD, or null
  next_due            TEXT NOT NULL,         -- YYYY-MM-DD; a one-off's due date
  completed_at        TEXT,                  -- YYYY-MM-DD a one-off was completed, or null while open
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  deleted_at          TEXT,                  -- soft delete only
  CHECK ((interval_value IS NULL AND interval_unit IS NULL)
      OR (interval_value IS NOT NULL AND interval_unit IS NOT NULL))
);
INSERT INTO maint_tasks_new
  (id, user_id, asset_id, title, interval_value, interval_unit,
   last_completed_date, next_due, completed_at, created_at, updated_at, deleted_at)
  SELECT id, user_id, asset_id, title, interval_value, interval_unit,
   last_completed_date, next_due, NULL, created_at, updated_at, deleted_at
  FROM maint_tasks;
DROP TABLE maint_tasks;
ALTER TABLE maint_tasks_new RENAME TO maint_tasks;
CREATE INDEX idx_maint_tasks_user_asset
  ON maint_tasks(user_id, asset_id, deleted_at);
CREATE INDEX idx_maint_tasks_user_due
  ON maint_tasks(user_id, next_due, deleted_at);

-- Step 3: recreate the child with exactly its current definition
-- and copy the staged rows back.

CREATE TABLE maint_records (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES core_users(id),
  asset_id     TEXT NOT NULL REFERENCES maint_assets(id),
  task_id      TEXT REFERENCES maint_tasks(id),  -- set when the record completes a scheduled task
  title        TEXT NOT NULL,
  performed_at TEXT NOT NULL,                    -- YYYY-MM-DD
  cost_cents   INTEGER,                          -- null when not tracked
  notes        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT                              -- soft delete only
);
INSERT INTO maint_records
  (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
   notes, created_at, updated_at, deleted_at)
  SELECT id, user_id, asset_id, task_id, title, performed_at, cost_cents,
   notes, created_at, updated_at, deleted_at
  FROM maint_records_hold;
DROP TABLE maint_records_hold;
CREATE INDEX idx_maint_records_user_asset
  ON maint_records(user_id, asset_id, deleted_at);
