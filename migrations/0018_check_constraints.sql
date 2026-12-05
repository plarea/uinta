-- A13 (#85): CHECK constraints for the closed enums and the one
-- bounded range that until now were validated only in JS, plus the
-- missing updated_at columns on cal_entries and
-- maint_mileage_readings.
--
-- Any future writer (a data-fix script, an importer, a second
-- service) could previously store values the API would reject, and
-- the API would then serve them. The value lists below are copied
-- from the JS validators so the database and the API agree:
--   cal_entries.meal            MEALS         in src/tools/calories/index.js
--   cal_entries.source          SOURCES       in src/tools/calories/index.js
--   task_items.priority         PRIORITIES    in src/tools/tasks/index.js
--   task_items.status           STATUSES      in src/tools/tasks/index.js
--   maint_tasks.interval_unit   INTERVAL_UNITS in src/tools/maintenance/index.js
--   core_flag_targets.target_type / percent   in src/core/flags.js
--
-- SQLite cannot add a CHECK to an existing table, so each affected
-- table is rebuilt once, deliberately, following the pattern of
-- migration 0012: create the new table, copy the rows, drop the old
-- table, rename, recreate the indexes.
--
-- maint_tasks is the one rebuilt table that another table
-- references (maint_records.task_id), and dropping a referenced
-- parent is the delicate part. Deferred foreign keys alone do NOT
-- make it safe: the implicit DELETE a DROP performs on the parent
-- latches a deferred violation for every referencing row, and
-- re-creating the parent rows under the same name afterwards does
-- not clear it — the commit still fails (verified against the test
-- suite). Nor can foreign_keys be switched off from inside a
-- migration's transaction. So the child's rows are first staged in
-- a foreign-key-free hold table and the child dropped; the parent
-- is rebuilt while nothing references it; then the child is
-- recreated with exactly its 0006 definition and the rows copied
-- back. maint_records' schema does not change — it moves only so
-- its parent can. With the child staged aside, no statement in this
-- file drops a referenced table or copies a row whose parent is
-- missing, so the whole migration runs under ordinary immediate
-- foreign-key enforcement — no pragma in either direction.
--
-- updated_at on cal_entries / maint_mileage_readings is backfilled
-- from created_at and is nullable: both tables are insert +
-- soft-delete only in app code and their INSERT statements do not
-- set updated_at, so a NOT NULL column without a default would
-- break them. (deleted_at is nullable for the same reason.)

-- ---- cal_entries: meal/source CHECKs + updated_at ----

CREATE TABLE cal_entries_new (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES core_users(id),
  date          TEXT NOT NULL,             -- YYYY-MM-DD, America/Denver
  occurred_at   TEXT NOT NULL,             -- RFC 3339 UTC
  meal          TEXT NOT NULL CHECK (meal IN ('breakfast', 'lunch', 'dinner', 'snack')),
  description   TEXT NOT NULL,
  quantity      REAL NOT NULL,             -- > 0, in units of serving_label
  serving_label TEXT NOT NULL,
  kcal          INTEGER NOT NULL,          -- totals for the quantity logged
  protein_g     REAL NOT NULL,
  carbs_g       REAL NOT NULL,
  fat_g         REAL NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('usda', 'openfoodfacts', 'estimate', 'manual', 'cache')),
  upc           TEXT,
  food_ref      TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT,                      -- backfilled from created_at; see header
  deleted_at    TEXT                       -- soft delete only
);
INSERT INTO cal_entries_new
  (id, user_id, date, occurred_at, meal, description, quantity, serving_label,
   kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note,
   created_at, updated_at, deleted_at)
  SELECT id, user_id, date, occurred_at, meal, description, quantity, serving_label,
   kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note,
   created_at, created_at, deleted_at
  FROM cal_entries;
DROP TABLE cal_entries;
ALTER TABLE cal_entries_new RENAME TO cal_entries;
CREATE INDEX idx_cal_entries_user_date
  ON cal_entries(user_id, date, deleted_at);

-- ---- task_items: priority/status CHECKs ----

CREATE TABLE task_items_new (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES core_users(id),
  list_id      TEXT NOT NULL REFERENCES task_lists(id),
  title        TEXT NOT NULL,
  notes        TEXT,
  due_date     TEXT,                    -- YYYY-MM-DD plain calendar date, or null
  priority     TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  completed_at TEXT,                    -- set when status becomes done
  position     INTEGER NOT NULL,        -- ordering within a list
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT                     -- soft delete only
);
INSERT INTO task_items_new
  (id, user_id, list_id, title, notes, due_date, priority, status,
   completed_at, position, created_at, updated_at, deleted_at)
  SELECT id, user_id, list_id, title, notes, due_date, priority, status,
   completed_at, position, created_at, updated_at, deleted_at
  FROM task_items;
DROP TABLE task_items;
ALTER TABLE task_items_new RENAME TO task_items;
CREATE INDEX idx_task_items_user_list
  ON task_items(user_id, list_id, deleted_at);
CREATE INDEX idx_task_items_user_due
  ON task_items(user_id, status, due_date, deleted_at);

-- ---- maint_tasks: interval_unit CHECK ----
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

-- Step 2: rebuild the parent; nothing references it now.

CREATE TABLE maint_tasks_new (
  id                  TEXT PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES core_users(id),
  asset_id            TEXT NOT NULL REFERENCES maint_assets(id),
  title               TEXT NOT NULL,
  interval_value      INTEGER NOT NULL,      -- >= 1
  interval_unit       TEXT NOT NULL CHECK (interval_unit IN ('day', 'week', 'month', 'year')),
  last_completed_date TEXT,                  -- YYYY-MM-DD, or null
  next_due            TEXT NOT NULL,         -- YYYY-MM-DD
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  deleted_at          TEXT                   -- soft delete only
);
INSERT INTO maint_tasks_new
  (id, user_id, asset_id, title, interval_value, interval_unit,
   last_completed_date, next_due, created_at, updated_at, deleted_at)
  SELECT id, user_id, asset_id, title, interval_value, interval_unit,
   last_completed_date, next_due, created_at, updated_at, deleted_at
  FROM maint_tasks;
DROP TABLE maint_tasks;
ALTER TABLE maint_tasks_new RENAME TO maint_tasks;
CREATE INDEX idx_maint_tasks_user_asset
  ON maint_tasks(user_id, asset_id, deleted_at);
CREATE INDEX idx_maint_tasks_user_due
  ON maint_tasks(user_id, next_due, deleted_at);

-- Step 3: recreate the child with exactly its 0006 definition and
-- copy the staged rows back.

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

-- ---- maint_mileage_readings: updated_at ----

CREATE TABLE maint_mileage_readings_new (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES core_users(id),
  asset_id    TEXT NOT NULL REFERENCES maint_assets(id),
  reading     INTEGER NOT NULL,                  -- >= 0
  recorded_on TEXT NOT NULL,                     -- YYYY-MM-DD
  created_at  TEXT NOT NULL,
  updated_at  TEXT,                              -- backfilled from created_at; see header
  deleted_at  TEXT                               -- soft delete only
);
INSERT INTO maint_mileage_readings_new
  (id, user_id, asset_id, reading, recorded_on, created_at, updated_at, deleted_at)
  SELECT id, user_id, asset_id, reading, recorded_on, created_at, created_at, deleted_at
  FROM maint_mileage_readings;
DROP TABLE maint_mileage_readings;
ALTER TABLE maint_mileage_readings_new RENAME TO maint_mileage_readings;
CREATE INDEX idx_maint_mileage_user_asset
  ON maint_mileage_readings(user_id, asset_id, deleted_at);

-- ---- core_flag_targets: target_type / percent CHECKs ----

CREATE TABLE core_flag_targets_new (
  id          INTEGER PRIMARY KEY,
  flag_id     INTEGER NOT NULL REFERENCES core_flags(id),
  target_type TEXT NOT NULL CHECK (target_type IN ('user', 'group', 'percent')),
  user_id     INTEGER REFERENCES core_users(id),
  group_id    INTEGER REFERENCES core_groups(id),
  percent     INTEGER CHECK (percent IS NULL OR (percent BETWEEN 0 AND 100)),
  enabled     INTEGER NOT NULL DEFAULT 0,  -- user/group targets only;
                                           -- percent targets ignore it
  created_at  TEXT NOT NULL
);
INSERT INTO core_flag_targets_new
  (id, flag_id, target_type, user_id, group_id, percent, enabled, created_at)
  SELECT id, flag_id, target_type, user_id, group_id, percent, enabled, created_at
  FROM core_flag_targets;
DROP TABLE core_flag_targets;
ALTER TABLE core_flag_targets_new RENAME TO core_flag_targets;
CREATE INDEX idx_core_flag_targets_flag
  ON core_flag_targets(flag_id);
CREATE UNIQUE INDEX idx_core_flag_targets_user
  ON core_flag_targets(flag_id, user_id) WHERE target_type = 'user';
CREATE UNIQUE INDEX idx_core_flag_targets_group
  ON core_flag_targets(flag_id, group_id) WHERE target_type = 'group';
CREATE UNIQUE INDEX idx_core_flag_targets_percent
  ON core_flag_targets(flag_id) WHERE target_type = 'percent';
