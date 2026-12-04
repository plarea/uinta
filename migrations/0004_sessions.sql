-- Browser sessions (Part 1 of OAuth + sessions): magic-link verify now
-- also signs the browser in with a session cookie, so the account pages
-- (/connect, /tools) recognize a returning user without a pasted token.
-- Only the SHA-256 hash of the session token is stored, same rule as
-- core_api_tokens. Sessions are revocable (revoked_at) and expire
-- 30 days after creation.
--
-- core_magic_links gains a nullable `next` column: the same-origin path
-- the verify step should redirect to after sign-in (the login flow's
-- continuation, e.g. /connect or an in-flight /oauth/authorize URL).
-- It is validated at store time and again at redirect time.

CREATE TABLE IF NOT EXISTS core_sessions (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES core_users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_core_sessions_user
  ON core_sessions(user_id, created_at);

ALTER TABLE core_magic_links ADD COLUMN next TEXT;
