-- Core: users, auth tokens, per-user tool enablement.
-- Every user-data table in every module carries user_id. No exceptions.

CREATE TABLE IF NOT EXISTS core_users (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  email      TEXT,
  created_at TEXT NOT NULL
);

-- Bearer tokens for local/dev auth. Only the SHA-256 hash is stored.
-- Phase B: OAuth access tokens will be issued into this same table
-- (label records the grant type); the auth middleware does not change.
CREATE TABLE IF NOT EXISTS core_api_tokens (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  token_hash TEXT NOT NULL UNIQUE,
  label      TEXT NOT NULL DEFAULT 'dev',
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

-- Which tool modules a user has enabled. Only enabled modules expose
-- MCP tools or REST routes to that user (token-minimal design rule).
CREATE TABLE IF NOT EXISTS core_user_tools (
  user_id  INTEGER NOT NULL REFERENCES core_users(id),
  tool_key TEXT NOT NULL,
  enabled  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, tool_key)
);
