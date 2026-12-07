-- In-product feedback (issue #17): a CORE feature, not a module —
-- no per-user enablement, no /tools toggle. Any connected assistant
-- can file feedback on its user's behalf (MCP tool submit_feedback,
-- POST /api/v1/feedback) with only the context the user approved
-- sharing; the owner reads submissions on /admin and through the
-- admin REST list. There is no user-facing read surface and no MCP
-- read path: feedback flows one way, to the owner.
--
-- Rollout is gated by the `feedback` feature flag seeded below,
-- default OFF (flags resolve per user, so the owner can target it
-- before opening it up; agents never flip flags). While the flag is
-- off for a user, the MCP tool is not listed for them and both
-- submission endpoints answer as unavailable.
--
-- category carries the same CHECK the API enforces in JS (the
-- migration-0018 pattern: the database and the API agree, so no
-- future writer can store a category the API would reject). The
-- value list is copied from CATEGORIES in src/core/feedback.js.
--
-- core_feedback has a user_id column, so it is part of the account
-- deletion promise: it is listed in CORE_USER_DATA_TABLES
-- (src/core/account.js) and a user's rows die with their account.

CREATE TABLE IF NOT EXISTS core_feedback (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  category   TEXT NOT NULL CHECK (category IN ('bug', 'feature_request', 'praise', 'other')),
  summary    TEXT NOT NULL,
  detail     TEXT,                       -- optional, submitter-written
  context    TEXT,                       -- optional, ONLY what the user approved sharing
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_core_feedback_user_created
  ON core_feedback(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_core_feedback_created
  ON core_feedback(created_at);

-- The gate. Default OFF; the fixed seed timestamp matches the other
-- migration-seeded rows (0007/0013). INSERT OR IGNORE: re-running or
-- a database where the owner already created the flag by hand keeps
-- the owner's row.
INSERT OR IGNORE INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES
  ('feedback', 'In-product feedback submissions (submit_feedback / POST /api/v1/feedback)', 0,
   '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
