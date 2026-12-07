-- Notes module (issue #18). All user-data tables prefixed notes_ and
-- scoped by user_id. Soft deletes (deleted_at), matching the other
-- modules. Tags are stored as a JSON array of strings in a TEXT
-- column; search matches title, body and each tag value (json_each) with LIKE.
--
-- Rollout: the module ships dark. The seed at the bottom creates the
-- module:notes flag definition with default OFF, so the registry's
-- flag gate (src/core/registry.js) ANDs every user's enablement with
-- "off" until the owner targets users from /admin. Agents never flip
-- flags; nothing here enables the module for any account. INSERT OR
-- IGNORE keeps the seed idempotent if the owner already created the
-- flag by hand, and the seed timestamp follows the 0007/0013
-- convention for seed rows.

CREATE TABLE IF NOT EXISTS notes_notes (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  title      TEXT NOT NULL,
  body       TEXT,                        -- markdown text, or null
  tags       TEXT NOT NULL DEFAULT '[]',  -- JSON array of strings
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT                         -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_notes_notes_user
  ON notes_notes(user_id, deleted_at, created_at);

CREATE TABLE IF NOT EXISTS notes_idempotency (
  user_id         INTEGER NOT NULL REFERENCES core_users(id),
  operation       TEXT NOT NULL,           -- create_note
  idem_key        TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, operation, idem_key)
);

INSERT OR IGNORE INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES
  ('module:notes', 'Notes module rollout gate (issue #18).', 0,
   '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
