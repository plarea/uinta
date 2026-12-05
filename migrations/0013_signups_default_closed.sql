-- Issue #47 (M4): signups fail closed by default.
--
-- Numbering: this is 0013, not 0012, on purpose. The stacked PR for
-- issue #53 (invites scrub) adds 0012_invites_creator_nullable.sql and
-- has not landed yet; taking 0012 here would collide with it when it
-- merges. Migration numbers only need to be unique and ordered.
--
-- Why two statements: migration 0007 seeded signups_enabled='true'.
-- The guard below must satisfy two deployments at once:
--   * a FRESH database (only the 0007 seed row exists) must end up
--     'false';
--   * an EXISTING database whose owner deliberately set the value
--     (production: signups turned off in /admin on 2026-12-04) must
--     not be disturbed.
-- Every write through setSetting() stamps updated_at with the current
-- time, so the untouched 0007 seed row is the only row that still
-- carries the seed timestamp '2026-01-01T00:00:00.000Z'. The UPDATE
-- flips exactly that row and nothing else; the INSERT OR IGNORE
-- covers a database where the row is somehow absent entirely.
-- Staging is unaffected either way: scripts/staging-settings.sql
-- re-asserts signups_enabled='true' after migrations on every deploy.
INSERT OR IGNORE INTO core_settings (key, value, updated_at) VALUES
  ('signups_enabled', 'false', '2026-01-01T00:00:00.000Z');

UPDATE core_settings
SET value = 'false'
WHERE key = 'signups_enabled'
  AND value = 'true'
  AND updated_at = '2026-01-01T00:00:00.000Z';
