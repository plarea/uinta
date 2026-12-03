-- Calories module. All user-data tables prefixed cal_ and scoped by user_id.
-- Day totals are NEVER stored; they are always derived by summing entries.

CREATE TABLE IF NOT EXISTS cal_entries (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES core_users(id),
  date          TEXT NOT NULL,             -- YYYY-MM-DD, America/Denver
  occurred_at   TEXT NOT NULL,             -- RFC 3339 UTC
  meal          TEXT NOT NULL,             -- breakfast|lunch|dinner|snack
  description   TEXT NOT NULL,
  quantity      REAL NOT NULL,             -- > 0, in units of serving_label
  serving_label TEXT NOT NULL,
  kcal          INTEGER NOT NULL,          -- totals for the quantity logged
  protein_g     REAL NOT NULL,
  carbs_g       REAL NOT NULL,
  fat_g         REAL NOT NULL,
  source        TEXT NOT NULL,             -- usda|openfoodfacts|estimate|manual|cache
  upc           TEXT,
  food_ref      TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL,
  deleted_at    TEXT                       -- soft delete only
);
CREATE INDEX IF NOT EXISTS idx_cal_entries_user_date
  ON cal_entries(user_id, date, deleted_at);

CREATE TABLE IF NOT EXISTS cal_weights (
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  date       TEXT NOT NULL,                -- YYYY-MM-DD, America/Denver
  weight_lb  REAL NOT NULL,                -- > 0, 1dp
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, date)
);

CREATE TABLE IF NOT EXISTS cal_settings (
  user_id          INTEGER PRIMARY KEY REFERENCES core_users(id),
  target_kcal      INTEGER,                -- null until the user sets it
  target_protein_g REAL,
  goal             TEXT,                   -- lose|maintain|gain|null
  timezone         TEXT NOT NULL DEFAULT 'America/Denver'
);

-- Shared nutrition cache. Deliberately NOT user-scoped: it holds public
-- nutrition facts keyed by UPC / normalized name, never user data.
CREATE TABLE IF NOT EXISTS cal_foods_cache (
  food_ref      TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  name_norm     TEXT NOT NULL,
  brand         TEXT,
  upc           TEXT,
  serving_label TEXT NOT NULL,
  kcal          INTEGER NOT NULL,          -- per serving
  protein_g     REAL NOT NULL,
  carbs_g       REAL NOT NULL,
  fat_g         REAL NOT NULL,
  source        TEXT NOT NULL,             -- usda|openfoodfacts
  fetched_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cal_foods_cache_upc ON cal_foods_cache(upc);
CREATE INDEX IF NOT EXISTS idx_cal_foods_cache_name ON cal_foods_cache(name_norm);

CREATE TABLE IF NOT EXISTS cal_idempotency (
  user_id         INTEGER NOT NULL REFERENCES core_users(id),
  operation       TEXT NOT NULL,           -- log_entry|log_weight
  idem_key        TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, operation, idem_key)
);
