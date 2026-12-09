# Architecture

Toolbox is a suite of small, agent-first tools for personal-life admin
(calories, tasks, maintenance reminders, recipes, expense logging, notes) behind **one**
endpoint. The suite is the persistent layer: a user can switch AI
assistants (Claude, ChatGPT, or any MCP client), reconnect the same
endpoint, and pick up where they left off.

## Shape: modular monolith, not microservices

- One Cloudflare Worker, one MCP endpoint (`POST /mcp`), one REST API
  (`/api/v1/...`), one D1 (SQLite) database, one KV namespace (OAuth
  grants only).
- Tools are **modules** in `src/tools/<key>/`. Each module registers:
  - a list of MCP tools (name, terse description, input schema, handler), and
  - a list of REST routes implementing the same operations.
- Core (`src/core/`) owns everything shared: authentication, the tool
  registry, per-user enablement, DB helpers, time handling, and the
  standard error shape. Modules never re-implement any of it.
- Tables are prefixed per module (`core_`, `cal_`, `task_`, `exp_`,
  `maint_`, `recipe_`, `notes_`) inside the single database, with migrations in `migrations/`.

A module gets split into its own service only if it earns it (for example,
if expense bank-sync ever needs a separate security boundary). Extracting
a clean module from a monolith is easy; untangling premature services that
share auth and tenancy is not.

## Token-minimal design

The key design constraint is that Toolbox be cheap for an agent to use:

- **Only a user's enabled modules expose tools.** The MCP `tools/list`
  response for a user contains only the tools of modules that user has
  enabled, so the tool list (and its token cost in every conversation)
  stays small even as the suite grows.
- Tool descriptions are deliberately terse, and input schemas carry no
  optional decoration.
- Responses are plain data in the contract shapes — no envelopes beyond
  what the contracts specify.

## Entry points and request flow

There are two entry points over the same application:

- `src/worker.js` is the **deployed** Worker entry (`wrangler.toml`
  `main`). It wraps the app with the OAuth 2.1 provider
  (`@cloudflare/workers-oauth-provider`, wired in `src/oauth.js`) and
  also carries the daily `scheduled` handler (see "Platform services").
  The provider package imports `cloudflare:workers`, so only this entry
  can run in the Workers runtime alone.
- `src/index.js` is the **app-only** entry (`createApp()` in
  `src/app.js`) used by `npm run dev` and most tests. It has no OAuth
  wrapper. `npm run dev:full` serves the real `src/worker.js` locally
  (with an in-memory KV) for provider-path checks.

Inside the deployed Worker a request takes one of two paths:

```
                       +-> /mcp -----> OAuth provider (src/oauth.js)
request -> src/worker.js|                 accepts an OAuth access token or a
   (wrapped by         |                 tb_ token (resolveExternalToken), else
   guardProvider,      |                 answers the RFC 9728 401 challenge;
   core/throttle.js)   |                 then the API handler -> app
                       +-> everything -> default handler -> app (src/app.js)
                          else            /oauth/authorize is handled in
                                          src/oauth.js; the rest is the app
```

`guardProvider` sits in front of the provider. A `tb_` or
non-provider-shaped bearer on `/mcp` that fails more than
`FAILED_AUTH_LIMIT` times a minute from one client gets `429
rate_limited` plus `Retry-After: 60` instead of the 401 challenge;
provider-shaped OAuth tokens never do, so refresh keeps working from
shared egress IPs. `/oauth/register` has its own per-client budget.
Details: "Failed-auth logging and throttling (#89)" in
`docs/tenancy-and-auth.md`.

1. **Authenticate.** Every request is matched to exactly one entry of
   the route table in `src/app.js` (`src/core/routes.js`), and the
   route's declared auth class decides which credentials may reach it:
   `public` (none), `session` (the browser session cookie only, plus the
   `X-Toolbox-Page` header on writes), `data` (a `tb_` token, or an
   OAuth access token with the `toolbox` scope issued for this
   deployment) or `admin` (a session whose user is an admin). Bearer and
   OAuth credentials are data-plane only: `/mcp`, the module REST routes
   and the read endpoints. On `/mcp` the provider has already
   authenticated the caller and `src/oauth.js` has checked the scope.
   Why the provider fronts only `/mcp` is explained in
   `docs/tenancy-and-auth.md`.
2. **Observe.** Authenticated requests run inside one observability
   wrapper in `src/app.js` that stamps a request id into every JSON
   error, enforces the kill switches (service pause, per-user daily
   call cap) and writes a request-log row.
3. **Enablement.** The registry (`src/core/registry.js`) resolves which
   modules this user may use: their `core_user_tools` rows, further
   narrowed by feature flags named `module:<key>`. Every surface reads
   enablement through that one place.
4. **Dispatch.** REST: the router matches the path against enabled
   modules' routes (a disabled module's route is `404
   tool_not_enabled`). MCP: `tools/list` is built from enabled modules
   plus the one core tool, `submit_feedback`, listed while the
   `feedback` feature flag resolves on for the user; `tools/call`
   dispatches to the owning module's handler, or errors if that
   module is not enabled. `submit_feedback` has no owning module:
   `app.js` dispatches it to `core/feedback.js` while its flag is on,
   and it is an unknown tool while the flag is off.
5. **Handle.** Handlers receive a context `{ db, user, env,
   foodProviders }` and return `{ status, body }`. All data access is
   scoped by `user.id`.

Admin (`/admin`, `/api/v1/admin/*`) is REST and a session-gated page
only. It is never exposed over MCP, and non-admins get `404` on every
admin surface.

## Platform services

Core infrastructure in `src/core/`, always on, no module registration:

- **Configuration**: every config var the service reads is listed,
  validated and normalized in `config.js` (`parseConfig(env)`).
  `APP_BASE_URL` is required, and a deployment with missing or invalid
  config answers 500 on every request rather than falling back to the
  production origin (see `docs/infrastructure.md`, "Configuration").
  Bindings stay raw on `env`.

- **Throttling**: per-client bounds on failed-auth log rows and failed
  credentials, and a request budget on the public sign-in, invite and
  `/oauth/register` endpoints (`throttle.js`; see "Failed-auth logging
  and throttling (#89)" in `docs/tenancy-and-auth.md`).
- **Sign-in and sessions**: magic links, browser sessions and OAuth
  (`magic-links.js`, `sessions.js`, `oauth.js`; see
  `docs/tenancy-and-auth.md`).
- **Observability and admin**: per-request log rows (metadata only,
  never bodies or token material), daily usage rollups, an owner page
  and API, and the kill switches (`signups_enabled`, `service_paused`,
  `daily_call_cap`). A daily Cron Trigger (production only) runs the
  rollup and prunes log rows older than 90 days (`observability.js`,
  `admin.js`, `admin-page.js`).
- **Entitlements**: signups are open or invite-only; the admin batch
  invite flow lives in `invites.js`.
- **Feature flags**: D1-backed flags with user, group and percentage
  targeting (`flags.js`), administered by the owner only. A flag named
  `module:<key>` gates that module per user. A migration can also seed
  such a flag default-OFF, which is how a new module ships dark: the
  flag exists, but no user is targeted until the owner enables it
  (recipes, migration 0019, is the first module to ship this way).
- **Feedback**: in-product feedback that assistants file on their
  user's behalf (`feedback.js`): the `submit_feedback` MCP tool and
  `POST /api/v1/feedback`, gated by the `feedback` feature flag
  (seeded by migration 0020, default off) rather than module
  enablement, with a per-account daily cap enforced as a condition on
  the insert itself. The owner reads submissions through
  `GET /api/v1/admin/feedback` and the `/admin` page — never over
  MCP — and `core_feedback` rows are part of the account-deletion
  cascade (`account.js`).
- **Account self-service**: account pages, session management, OAuth
  connections (list and disconnect the user's grants through the
  provider's helpers; "sign out everywhere" also disconnects them,
  `connections.js`), and account deletion with a full data cascade,
  including OAuth KV grants (`account.js`). Endpoints:
  `GET|DELETE /api/v1/account`, `GET /api/v1/account/sessions`,
  `DELETE /api/v1/account/sessions/<id>`,
  `POST /api/v1/account/sessions/revoke-all`,
  `GET /api/v1/account/connections`,
  `DELETE /api/v1/account/connections/<id>`, all session-class (see
  `docs/tenancy-and-auth.md`).

## Telemetry: two layers

Telemetry is deliberately split in two (ADR 0001,
`docs/decisions/0001-cloudflare-native-observability.md`):

- **Operational telemetry — Cloudflare platform.** Workers Logs and
  Workers automatic tracing (both enabled in the wrangler
  `[observability]` blocks) cover *every* invocation, including the
  surfaces the app cannot log itself: `/oauth/authorize`,
  `/oauth/token`, and the sign-in pages. This is the debugging layer:
  when a connect flow fails, the trace is reconstructed here. Auth
  steps additionally emit structured `console.log` lines carrying a
  per-attempt **flow id** (`src/core/auth-flow-log.js`), so the five
  requests of one connect attempt can be pulled as one story. Read in
  the Cloudflare dashboard (Workers Logs / Traces) or via Cloudflare's
  SQL API with a scoped read-only token. Retention is 7 days;
  `head_sampling_rate` in the wrangler config is the cost dial. One
  sequencing caveat: the deploy pipeline's wrangler (3.114.17) does
  not yet understand `observability.traces`, so the Logs half —
  including the flow-id lines — is live from this change, while
  tracing takes effect with the wrangler 4.x bump (issue #180); the
  bundle check fails on any other unrecognized config field.
- **Domain telemetry — the D1 request log.** `core_request_log`
  (metadata only) plus its daily rollups power the product-facing
  numbers: the admin overview and error views, per-user daily caps,
  and usage history, retained 90 days. It is written only from the
  authenticated API surface by design — it is business telemetry, not
  a debug log, and new surfaces do not need to feed it to be
  debuggable.

The app's own lines in both layers (the `auth_flow` lines,
`core_request_log`) are metadata-only: no request bodies, tokens,
codes, or secrets. The platform layer additionally records each
request's URL, and two single-purpose credentials travel in URLs —
the magic-link and invite tokens — so those can sit in Cloudflare's
log store, and now in its trace store too. That is the standing #66
decision (`docs/tenancy-and-auth.md`); it also means read access to
the platform layer can see live emailed-link tokens, and the scoped
read-only token must be granted with that in mind.

## Tenancy and tokens

Every user-data table carries `user_id` and every query is scoped by
it; cross-tenant access is indistinguishable from absence. Only SHA-256
hashes of API tokens, magic-link tokens, invite tokens and session
tokens are stored. See `docs/tenancy-and-auth.md`.

## Storage

D1 in production; locally, `src/local/d1-adapter.js` exposes the same
D1-shaped API over `node:sqlite`, so application code is identical in
both environments. Day totals and other aggregates are always derived
from source rows at read time — never stored — so they cannot drift.

### Schema conventions

Every mutable user-data table carries `created_at`, `updated_at` and
`deleted_at` (soft delete only) columns. Closed enums and bounded
ranges that the API validates in code — `cal_entries.meal` / `source`,
`task_items.status` / `priority`, `maint_tasks.interval_unit`,
`core_flag_targets.target_type` / `percent` — also carry `CHECK`
constraints (migration 0018, via table rebuilds), so the database
itself rejects values the API would: a second writer (an importer, a
data-fix script) cannot store rows the API would then serve.
Migrations are append-only and are never edited once applied.

## Time

All day boundaries use `America/Denver` (`src/core/time.js`), regardless
of server timezone. Dates are local `YYYY-MM-DD`; timestamps are RFC 3339
UTC.

## Deployment

Two isolated deployments of the same code, both on Cloudflare, with
resources declared in Terraform (`infra/`) and code and migrations
shipped by wrangler:

- **Production**: Worker `toolbox` on `toolbox.txe.app`, D1 `toolbox`
  (binding `DB`), KV `toolbox-oauth` (binding `OAUTH_KV`), the email
  sending binding (`EMAIL`), and a daily Cron Trigger.
- **Staging**: Worker `toolbox-staging` on `staging.toolbox.txe.app`
  behind Cloudflare Access, with its own D1 `toolbox-staging` and KV
  `toolbox-oauth-staging`, no cron, and a test outbox so a smoke suite
  can run the real magic-link login.

One GitHub Actions workflow (`.github/workflows/deploy.yml`) is the
only path to production: verify (tests), Terraform apply when infra
inputs changed, deploy to staging, run the smoke suite against staging
(`scripts/smoke.mjs`), then promote the same commit to production. D1
migrations run before each Worker deploy. The committed `wrangler.toml`
carries placeholder ids for local dev only; CI renders the real config
from `wrangler.toml.template` / `wrangler.staging.toml.template` with
ids from Terraform state. Details, secrets and bootstrap steps:
`docs/infrastructure.md`.
