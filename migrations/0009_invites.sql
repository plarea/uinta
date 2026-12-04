-- Entitlements v1: invites (issue #15).
--
-- An invite is a single-use, expiring token emailed to one address.
-- Only the SHA-256 hash of the token is stored (same rule as magic
-- links and sessions); the plaintext travels only in the emailed link
-- (https://toolbox.txe.app/invite/<token>).
--
-- Lifecycle, derived from the timestamp columns (no status column):
--   pending  — accepted_at, revoked_at both NULL and expires_at > now
--   accepted — accepted_at set (accepted_user_id is the account)
--   revoked  — revoked_at set (an admin revoked it, or it was replaced
--              by a resend — resending revokes the old row and issues a
--              fresh one, so history is never rewritten)
--   expired  — expires_at <= now with no other terminal timestamp
--
-- A pending invite for an email is also a signup entitlement: while
-- open signups are off, magic-link verification may create an account
-- for an email that holds one (see src/core/magic-links.js).

CREATE TABLE IF NOT EXISTS core_invites (
  id               TEXT PRIMARY KEY,
  email            TEXT NOT NULL,
  token_hash       TEXT NOT NULL UNIQUE,
  note             TEXT,
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  accepted_at      TEXT,
  accepted_user_id INTEGER,
  revoked_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_core_invites_email
  ON core_invites(email);
CREATE INDEX IF NOT EXISTS idx_core_invites_token_hash
  ON core_invites(token_hash);
