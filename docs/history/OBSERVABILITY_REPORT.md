# Observability Report (issue #20)

Implements OBSERVABILITY_SPEC.md: developer observability (Pip can find
and debug any failure over REST) and owner observability (usage,
errors, users, and cost guardrails), as core infrastructure in
`src/core/`, always on, no module registration, no MCP admin tools.

## What was built

- **Migration `0007_observability.sql`**: `core_request_log` (request
  metadata only, indexes on ts / user+ts / status+ts),
  `core_usage_daily` rollups, `core_settings` seeded with
  `signups_enabled=true`, `service_paused=false`, `daily_call_cap=2000`,
  and `core_users.is_admin`.
- **Request pipeline (`src/app.js`)**: one `observe()` wrapper around
  every authenticated request (module REST, MCP, account API, admin
  API). It enforces the kill switches, stamps the `request_id` into
  every JSON error body, and writes the log row — via `waitUntil` where
  the runtime provides it (worker/oauth entry points thread it through),
  awaited in local/tests. `logRequest` swallows its own errors, so
  logging can never fail a request. Failed-auth attempts on `/api/v1/*`
  and `/mcp` are also logged, with `user_id` NULL.
- **Log names**: route templates (`PATCH /api/v1/tasks/:id`) for REST,
  tool names for MCP `tools/call`. MCP tool errors (HTTP 200 +
  `isError`) record the tool's error code/message and carry the
  `request_id` in the error body, so an MCP failure is findable exactly
  like a REST one.
- **Admin model**: `is_admin` on the user, threaded through bearer,
  session, and OAuth user loading. The account whose email matches the
  `ADMIN_EMAIL` Worker var is promoted at magic-link sign-in (verify is
  the only place accounts are created, and promotion also applies to
  later sign-ins). Non-admin authenticated users get 404 on every admin
  surface; anonymous gets 401.
- **Admin REST (`src/core/admin.js`)**: `GET /api/v1/admin/overview`
  (today / 7d / 30d calls, errors, active users; top errors and top
  users over 30d), `GET /api/v1/admin/errors` (since_hours, name,
  user_id, limit filters), `GET /api/v1/admin/usage` (per-day totals,
  per-module and per-tool breakdowns; history from `core_usage_daily`,
  today from the live log), `GET /api/v1/admin/users` (enablement,
  calls last 30d, last active), `GET|PATCH /api/v1/admin/settings`.
- **Owner page (`src/core/admin-page.js`)**: `GET /admin`,
  server-rendered like /connect — overview blocks, the 25 most recent
  errors, a 30-day usage-by-module table, and toggles for
  `signups_enabled` and `service_paused` (PATCH via session + page
  header). Session-gated, admin only; everyone else gets 404.
- **Cost guardrails (code side)**:
  - Daily call cap: per-user COUNT over the log for the current Denver
    day; at the cap, further calls return 429 `daily_cap_exceeded`.
    Admins exempt. The cap check runs before dispatch; the refused call
    is itself logged.
  - `service_paused=true`: all API/MCP requests return 503
    `service_paused`, except the admin endpoints and `/health` — the
    owner can always reach the switch that unpauses.
  - `signups_enabled=false`: magic-link verify refuses account
    creation with 403 `signups_disabled`; existing users still sign in.
  - Workers Logs: `[observability] enabled = true` added to both
    `wrangler.toml` and `wrangler.toml.template`.
- **Scheduled job**: `[triggers] crons = ["0 12 * * *"]` in both
  wrangler files (after Denver midnight in MST and MDT), plus a
  `scheduled` export on both entry points. It rolls the previous Denver
  day into `core_usage_daily` (idempotent — re-runs replace) and prunes
  log rows older than 90 days.

## Tests

`npm test`: **132 passing, 0 failing** (118 pre-existing + 14 new in
`tests/observability.test.js`): REST/MCP log rows and request_id
round-trip, bodies/token material absent from the log, null-user
failed-auth rows, admin 200/404/401 matrix across all five endpoints,
ADMIN_EMAIL promotion (and non-promotion of other emails), overview and
usage aggregation math on seeded rows, admin users view, cap 429 +
admin exemption + Denver-day reset, both kill switches end to end,
idempotent rollup + prune, /admin page gating, and DST boundary math
for Denver day ranges (23h spring-forward and 25h fall-back days).

## Deviations from the spec

1. **`module` column added** to `core_request_log` and
   `core_usage_daily`. The spec's per-module usage breakdown is not
   derivable from the log `name` alone: the calories REST routes are
   flat (`/api/v1/entries` has no module segment). The dispatcher knows
   the owning module, so it records it. Null for core routes.
2. **Unauthenticated rows are excluded from rollups** (the rollup's
   primary key requires a user). They remain queryable in
   `core_request_log` for 90 days, which is where failed-auth debugging
   happens.
3. **`src/worker.js` default export is now a thin wrapper object**
   whose `fetch` delegates to the OAuth provider instance, so the
   deployed Worker can also carry the `scheduled` handler. Provider
   behavior is unchanged.
4. **Settings API shape**: GET/PATCH use JSON booleans and a numeric
   cap (`{signups_enabled: true, service_paused: false,
   daily_call_cap: 2000}`); storage remains the spec's strings.

## Manual follow-ups for Tyler (not code)

1. **Set the `ADMIN_EMAIL` Worker secret/var to your email address**
   (Cloudflare dashboard or `wrangler secret put ADMIN_EMAIL`), then
   sign in once via a magic link. That sign-in promotes your account to
   admin; until the var is set, nobody is an admin and every admin
   surface 404s. This also unlocks Pip's debugging access via your
   token and the `/admin` page for you.
2. **Configure Cloudflare billing/usage alert thresholds** in the
   Cloudflare dashboard (Workers requests, D1, KV) per issue #20. The
   admin usage view now provides the data to pick sane thresholds;
   alerts themselves are account configuration, not code.
3. Nothing else is required for deploy: the migration, the cron
   trigger, and Workers Logs all ship with this PR's normal pipeline.
