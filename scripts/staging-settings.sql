-- Staging settings asserted by the deploy-staging job after every
-- migration run (issue #23): staging is deliberately signup-open,
-- because the smoke suite creates its own account through the real
-- magic-link flow, and the host sits behind Cloudflare Access.
-- Re-asserting it here keeps the setting deterministic instead of
-- whatever a dashboard session last left behind. Production never
-- runs this file.
INSERT INTO core_settings (key, value, updated_at)
VALUES ('signups_enabled', 'true', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET value = 'true';
