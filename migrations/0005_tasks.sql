-- Tasks module. All user-data tables prefixed task_ and scoped by user_id.
-- Soft deletes everywhere (deleted_at), matching the calories module.

CREATE TABLE IF NOT EXISTS task_lists (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT                       -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_task_lists_user
  ON task_lists(user_id, deleted_at);

CREATE TABLE IF NOT EXISTS task_items (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES core_users(id),
  list_id      TEXT NOT NULL REFERENCES task_lists(id),
  title        TEXT NOT NULL,
  notes        TEXT,
  due_date     TEXT,                    -- YYYY-MM-DD plain calendar date, or null
  priority     TEXT NOT NULL DEFAULT 'normal',  -- low|normal|high
  status       TEXT NOT NULL DEFAULT 'open',    -- open|done
  completed_at TEXT,                    -- set when status becomes done
  position     INTEGER NOT NULL,        -- ordering within a list
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT                     -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_task_items_user_list
  ON task_items(user_id, list_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_task_items_user_due
  ON task_items(user_id, status, due_date, deleted_at);

CREATE TABLE IF NOT EXISTS task_idempotency (
  user_id         INTEGER NOT NULL REFERENCES core_users(id),
  operation       TEXT NOT NULL,           -- create_list|create_task
  idem_key        TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, operation, idem_key)
);
