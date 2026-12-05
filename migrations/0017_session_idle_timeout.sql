-- Session idle timeout (issue #67): core_sessions gains last_seen_at,
-- the last time the session was used. resolveSession refreshes it at
-- most every few minutes (throttled, like core_api_tokens.last_used_at)
-- and a session idle for 14 days stops resolving, on top of the
-- existing 30-day absolute cap (expires_at).
--
-- Existing sessions are backfilled to the time this migration runs, so
-- signed-in users get a full idle window from deploy instead of being
-- signed out because their last use predates the column. Code treats a
-- NULL last_seen_at as created_at.

ALTER TABLE core_sessions ADD COLUMN last_seen_at TEXT;

UPDATE core_sessions
   SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE last_seen_at IS NULL;
