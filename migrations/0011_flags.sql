-- Feature flags (issue #22): D1-backed flags with user, group, and
-- percentage targeting. Administration is owner-only (admin REST +
-- /admin page); there is NO MCP administration path. Callers may only
-- read their own effective flags (GET /api/v1/flags).
--
-- Evaluation precedence (src/core/flags.js), first match wins:
--   1. user target for (flag, user)
--   2. group targets for the user's groups (any on -> on; any
--      present with none on -> off)
--   3. percent target (deterministic FNV-1a bucket of
--      "flagKey:userId" mod 100; on when bucket < percent)
--   4. the flag's default_enabled
--
-- Target uniqueness (one target per flag+user, per flag+group, and
-- one percent target per flag) is enforced by the partial unique
-- indexes below and by upsert logic in src/core/flags.js.

CREATE TABLE IF NOT EXISTS core_flags (
  id              INTEGER PRIMARY KEY,
  key             TEXT NOT NULL UNIQUE,
  description     TEXT,
  default_enabled INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS core_groups (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS core_group_members (
  group_id INTEGER NOT NULL REFERENCES core_groups(id),
  user_id  INTEGER NOT NULL REFERENCES core_users(id),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_core_group_members_user
  ON core_group_members(user_id);

CREATE TABLE IF NOT EXISTS core_flag_targets (
  id          INTEGER PRIMARY KEY,
  flag_id     INTEGER NOT NULL REFERENCES core_flags(id),
  target_type TEXT NOT NULL,               -- user | group | percent
  user_id     INTEGER REFERENCES core_users(id),
  group_id    INTEGER REFERENCES core_groups(id),
  percent     INTEGER,                     -- 0-100, percent targets only
  enabled     INTEGER NOT NULL DEFAULT 0,  -- user/group targets only;
                                           -- percent targets ignore it
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_core_flag_targets_flag
  ON core_flag_targets(flag_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_core_flag_targets_user
  ON core_flag_targets(flag_id, user_id) WHERE target_type = 'user';
CREATE UNIQUE INDEX IF NOT EXISTS idx_core_flag_targets_group
  ON core_flag_targets(flag_id, group_id) WHERE target_type = 'group';
CREATE UNIQUE INDEX IF NOT EXISTS idx_core_flag_targets_percent
  ON core_flag_targets(flag_id) WHERE target_type = 'percent';
