-- Test outbox (issue #23): staging-only support for deterministic
-- smoke tests of the REAL email flows (magic-link sign-in, invites).
--
-- When the TEST_OUTBOX=1 var is set (staging only — the production
-- wrangler template never contains it, and the deploy pipeline fails
-- if it ever appears in a production render), the mail senders ALSO
-- store a copy of each outgoing message here, and the app registers
-- GET /__test__/outbox so the smoke suite can read the sign-in link
-- and complete the genuine flow. Without the var nothing is written
-- and the route 404s like any unknown route, so in production this
-- table simply exists, empty and unreadable.

CREATE TABLE IF NOT EXISTS core_test_outbox (
  id         TEXT PRIMARY KEY,
  to_email   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_core_test_outbox_email_created
  ON core_test_outbox(to_email, created_at);
