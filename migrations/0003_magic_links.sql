-- Magic-link sign-in: email is the identity proof, there are no passwords.
-- A row is created for every well-formed sign-in request (whether or not
-- an account exists, so responses cannot enumerate users). Only the
-- SHA-256 hash of the token is stored; the plaintext travels only in the
-- emailed link. Links expire 15 minutes after creation and are single-use
-- (used_at is set on successful verification).
--
-- This table is deliberately keyed by email, not user_id: it is a
-- pre-auth table, and the user row may not exist yet (verification
-- find-or-creates it). Rate limits count rows per email / per IP.

CREATE TABLE IF NOT EXISTS core_magic_links (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  request_ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_core_magic_links_email_created
  ON core_magic_links(email, created_at);
CREATE INDEX IF NOT EXISTS idx_core_magic_links_ip_created
  ON core_magic_links(request_ip, created_at);
