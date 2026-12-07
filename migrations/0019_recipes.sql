-- Recipes module (issue #166). All user-data tables prefixed recipe_
-- and scoped by user_id. Soft deletes via deleted_at, matching the
-- other modules. Ingredients and instructions are JSON arrays of
-- strings, stored as TEXT.

CREATE TABLE IF NOT EXISTS recipe_recipes (
  id                  TEXT PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES core_users(id),
  title               TEXT NOT NULL,
  source              TEXT,                    -- free text, e.g. "cookbook, by Camille"
  source_url          TEXT,
  servings            INTEGER,                 -- null when only a yield note exists
  yield_note          TEXT,                    -- e.g. "enough sauce for ~2 lb pasta"
  ingredients         TEXT NOT NULL,           -- JSON array of strings
  instructions        TEXT NOT NULL,           -- JSON array of step strings
  notes               TEXT,                    -- house modifications and tips
  nutrition_kcal      INTEGER,                 -- per-serving, all nullable
  nutrition_protein_g REAL,
  nutrition_carbs_g   REAL,
  nutrition_fat_g     REAL,
  nutrition_note      TEXT,                    -- basis, e.g. "excludes cheese and tortilla chips"
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  deleted_at          TEXT                     -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_recipe_recipes_user
  ON recipe_recipes(user_id, deleted_at);

CREATE TABLE IF NOT EXISTS recipe_idempotency (
  user_id         INTEGER NOT NULL REFERENCES core_users(id),
  operation       TEXT NOT NULL,           -- create_recipe
  idem_key        TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, operation, idem_key)
);

-- Rollout gate (issue #166): the module ships dark. Creating the
-- module:recipes flag definition with default OFF makes the registry
-- gate the module for every user (flag AND user enablement) until the
-- owner turns it on in /admin. No other module has such a flag, so no
-- other module's behavior changes.
INSERT OR IGNORE INTO core_flags (key, description, default_enabled, created_at, updated_at)
VALUES ('module:recipes', 'Recipes module rollout gate (issue #166)', 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
