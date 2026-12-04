-- Limited UX (issue #26): token last-used tracking for the Modules &
-- tokens table. authenticate() stamps this at most once per few
-- minutes per token (throttled in core/auth.js); it is display data
-- only and never affects auth decisions.

ALTER TABLE core_api_tokens ADD COLUMN last_used_at TEXT;
