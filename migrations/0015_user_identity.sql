-- Issues #41 (H3) and #48 (M5): user identity.
--
-- Numbering: 0015, not the next free number. 0012 and 0014 are taken
-- by open PRs that have not landed yet; numbers only need to be unique
-- and ordered.
--
-- 1. core_users.uid: an immutable, random per-user identifier.
--    core_users.id is a plain INTEGER PRIMARY KEY, so SQLite may hand a
--    deleted user's id to the next account. Anything that names a user
--    outside D1 (OAuth grant props in KV, which account deletion
--    cleans up best-effort) must also carry the uid, and resolution
--    rejects a uid mismatch, so an id that has been handed to someone
--    else never resolves to them. New accounts get their uid from
--    createUser (src/core/auth.js). ADD COLUMN cannot take a
--    non-constant default or a UNIQUE constraint, hence the three steps.
--    Every existing row is backfilled here, so ids freed before this
--    migration are covered as well.
--
-- 2. core_users.uid_backfilled: 1 for accounts that existed before this
--    migration (their uid was assigned here), 0 for every account
--    created afterwards. OAuth grants issued before this change carry
--    no uid; the legacy-grant policy in src/core/auth.js uses this flag
--    to decide whether such a grant may still resolve.
--
-- 3. Unique email (case-insensitive). Find-or-create by email (magic
--    link verify, invite accept) relies on it to be race-safe.
--    This index FAILS to build if duplicates exist; check first with
--      SELECT lower(email), COUNT(*) FROM core_users
--       GROUP BY 1 HAVING COUNT(*) > 1;
--    NULL emails (seed/dev users) are exempt.

ALTER TABLE core_users ADD COLUMN uid TEXT;
ALTER TABLE core_users ADD COLUMN uid_backfilled INTEGER NOT NULL DEFAULT 0;

UPDATE core_users
SET uid = lower(hex(randomblob(16))), uid_backfilled = 1
WHERE uid IS NULL;

CREATE UNIQUE INDEX idx_core_users_uid ON core_users(uid);

CREATE UNIQUE INDEX idx_core_users_email
  ON core_users(lower(email)) WHERE email IS NOT NULL;
