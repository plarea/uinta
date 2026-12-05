-- Issue #51 (M8): a maintained per-user-per-day call counter so the
-- daily-cap check is a primary-key lookup instead of a COUNT(*) over
-- the day's core_request_log rows (whose cost grows with volume).
--
-- The counter is written by the same atomic batch as the request-log
-- insert (src/core/observability.js logRequest), so for rows logged
-- through the app it can never drift from the log. It is deliberately
-- NOT backfilled here: countUserCallsToday treats a missing row as
-- "not yet initialized" and seeds it from an exact COUNT over the log
-- on first read, which keeps enforcement exact across this deploy
-- (including for same-day rows logged before the counter existed).
-- Rows are pruned by the daily maintenance job once they are a week
-- old; the cap only ever reads today's row, and core_usage_daily is
-- the long-term record.
CREATE TABLE IF NOT EXISTS core_usage_counter (
  user_id INTEGER NOT NULL,
  date    TEXT NOT NULL, -- Denver calendar date, YYYY-MM-DD
  calls   INTEGER NOT NULL,
  PRIMARY KEY (user_id, date)
);
