-- L4 (#53): let account deletion anonymize the invites a user SENT.
--
-- core_invites.created_by was INTEGER NOT NULL. When a user (in
-- practice the admin) deletes their own account, invites they created
-- for OTHER people must survive — revoking a third party's pending
-- invite because its sender deleted their account would be wrong —
-- but the row may no longer carry the deleted user's id. So deletion
-- sets created_by to NULL, and this migration relaxes the column to
-- nullable. SQLite cannot drop a NOT NULL in place, so the table is
-- rebuilt; core_invites has no foreign keys, so the rebuild is safe.
-- Invites naming the user as the INVITEE are deleted outright by
-- deleteUserAccount; no schema change is needed for that half.

CREATE TABLE core_invites_new (
  id               TEXT PRIMARY KEY,
  email            TEXT NOT NULL,
  token_hash       TEXT NOT NULL UNIQUE,
  note             TEXT,
  created_by       INTEGER,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  accepted_at      TEXT,
  accepted_user_id INTEGER,
  revoked_at       TEXT
);
INSERT INTO core_invites_new
  (id, email, token_hash, note, created_by, created_at, expires_at, accepted_at, accepted_user_id, revoked_at)
  SELECT id, email, token_hash, note, created_by, created_at, expires_at, accepted_at, accepted_user_id, revoked_at
  FROM core_invites;
DROP TABLE core_invites;
ALTER TABLE core_invites_new RENAME TO core_invites;
CREATE INDEX idx_core_invites_email ON core_invites(email);
CREATE INDEX idx_core_invites_token_hash ON core_invites(token_hash);
