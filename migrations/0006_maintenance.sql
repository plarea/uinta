-- Asset maintenance module. All user-data tables prefixed maint_ and
-- scoped by user_id. Soft deletes everywhere (deleted_at), matching the
-- calories and tasks modules. Domain model informed by Pineapple
-- (assets / recurring maintenance tasks / service records / mileage
-- readings); only the due-date semantics are ported, not its app
-- machinery (see MAINTENANCE_SPEC.md).

CREATE TABLE IF NOT EXISTS maint_assets (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  name       TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'other',  -- free text; suggested: home|vehicle|equipment|other
  details    TEXT,                           -- free text: make/model/year/VIN/serial notes
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT                            -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_maint_assets_user
  ON maint_assets(user_id, deleted_at);

CREATE TABLE IF NOT EXISTS maint_tasks (
  id                  TEXT PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES core_users(id),
  asset_id            TEXT NOT NULL REFERENCES maint_assets(id),
  title               TEXT NOT NULL,
  interval_value      INTEGER NOT NULL,      -- >= 1
  interval_unit       TEXT NOT NULL,         -- day|week|month|year
  last_completed_date TEXT,                  -- YYYY-MM-DD, or null
  next_due            TEXT NOT NULL,         -- YYYY-MM-DD
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  deleted_at          TEXT                   -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_maint_tasks_user_asset
  ON maint_tasks(user_id, asset_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_maint_tasks_user_due
  ON maint_tasks(user_id, next_due, deleted_at);

CREATE TABLE IF NOT EXISTS maint_records (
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
CREATE INDEX IF NOT EXISTS idx_maint_records_user_asset
  ON maint_records(user_id, asset_id, deleted_at);

CREATE TABLE IF NOT EXISTS maint_mileage_readings (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES core_users(id),
  asset_id    TEXT NOT NULL REFERENCES maint_assets(id),
  reading     INTEGER NOT NULL,                  -- >= 0
  recorded_on TEXT NOT NULL,                     -- YYYY-MM-DD
  created_at  TEXT NOT NULL,
  deleted_at  TEXT                               -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_maint_mileage_user_asset
  ON maint_mileage_readings(user_id, asset_id, deleted_at);

CREATE TABLE IF NOT EXISTS maint_idempotency (
  user_id         INTEGER NOT NULL REFERENCES core_users(id),
  operation       TEXT NOT NULL,           -- create_asset|create_maintenance_task|create_record|record_mileage
  idem_key        TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, operation, idem_key)
);
