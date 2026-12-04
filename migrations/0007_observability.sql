-- Observability (issue #20): request/error log, daily usage rollups,
-- core settings (kill switches + daily call cap), and the admin flag.
--
-- core_request_log holds METADATA ONLY: route/tool name, status,
-- duration, and (for failures) the error code and a truncated message.
-- Request and response bodies, tokens, and secrets are never written
-- here — see src/core/observability.js.
--
-- The `module` column is one addition to the spec's column list: the
-- per-module usage breakdown the admin usage view requires is not
-- derivable from `name` alone (the calories REST routes are flat —
-- /api/v1/entries carries no module segment), so the dispatcher records
-- the owning module key alongside the name. Null for core routes.

ALTER TABLE core_users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS core_request_log (
  id            INTEGER PRIMARY KEY,
  request_id    TEXT NOT NULL,
  ts            TEXT NOT NULL,
  user_id       INTEGER,
  surface       TEXT NOT NULL CHECK (surface IN ('rest', 'mcp')),
  name          TEXT NOT NULL,
  module        TEXT,
  status        INTEGER NOT NULL,
  duration_ms   INTEGER NOT NULL,
  error_code    TEXT,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_core_request_log_ts
  ON core_request_log(ts);
CREATE INDEX IF NOT EXISTS idx_core_request_log_user_ts
  ON core_request_log(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_core_request_log_status_ts
  ON core_request_log(status, ts);

-- Daily rollups of the request log, kept indefinitely. Written by the
-- scheduled job (src/core/observability.js runDailyMaintenance) for the
-- previous Denver day; unauthenticated log rows (user_id NULL) are not
-- rolled up — they stay available in the log itself for 90 days.
CREATE TABLE IF NOT EXISTS core_usage_daily (
  date    TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  surface TEXT NOT NULL,
  name    TEXT NOT NULL,
  module  TEXT,
  calls   INTEGER NOT NULL,
  errors  INTEGER NOT NULL,
  PRIMARY KEY (date, user_id, surface, name)
);

-- Core key/value settings: the owner's kill switches and guardrails.
-- Values are stored as strings ("true"/"false", decimal integers);
-- src/core/observability.js owns parsing and validation.
CREATE TABLE IF NOT EXISTS core_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO core_settings (key, value, updated_at) VALUES
  ('signups_enabled', 'true', '2026-01-01T00:00:00.000Z'),
  ('service_paused', 'false', '2026-01-01T00:00:00.000Z'),
  ('daily_call_cap', '2000', '2026-01-01T00:00:00.000Z');
