# Toolbox

Agent-first MCP tool suite for personal-life admin: one Cloudflare Worker,
one MCP endpoint, small tools as modules. The suite is the persistent
layer — switch assistants (Claude, ChatGPT, any MCP client), reconnect,
and pick up where you left off.

Design constraints: easy for agents to use, **minimal token use**. Only a
user's **enabled** modules expose MCP tools or REST routes to that user,
so the tool list stays small as the suite grows.

**Building an agent integration? Start here:**
[`docs/agents.md`](docs/agents.md) — the agent guide (connect via OAuth
or a bearer token, the module catalog, conventions, errors, and how to
advise your human). The same guide is served at
<https://toolbox.txe.app/docs>, with a short summary for agents at
<https://toolbox.txe.app/llms.txt>.

Source-available under the [Functional Source License 1.1](LICENSE)
(FSL-1.1-ALv2): free to use, modify, and self-host for any purpose except
a competing commercial use; each version converts to Apache 2.0 two years
after release. The spec is public too — see [`docs/`](docs/).

## Status

- **Core**: multi-tenancy (`user_id` on every user-data table), per-user
  bearer-token auth, tool registry with per-user enablement.
- **Sign-in**: magic links (no passwords), browser sessions for the
  account pages, and OAuth 2.1 for directory-style MCP clients —
  existing `tb_` bearer tokens keep working throughout.
- **Calories**: implemented to the public contracts in
  [`docs/contracts.md`](docs/contracts.md) — `log_entry`, `get_today`,
  `get_range`, `search_food`, `log_weight`, `get_weights`, `undo_last`,
  `delete_entry`, `get_settings`, `update_target` — over REST (`/api/v1/...`) and MCP
  (`POST /mcp`) with identical names, arguments, and return shapes.
- **Tasks**: implemented — lists and tasks with due dates
  (`create_list`, `list_lists`, `create_task`, `list_tasks`,
  `update_task`, `delete_task`, `get_due`), REST under `/api/v1/tasks`.
- **Maintenance**: implemented — assets, recurring maintenance tasks,
  records, and mileage (13 tools), REST under `/api/v1/maintenance`.
- **Expenses**: implemented — accounts, transactions, balance
  snapshots, and recurring streams (20 tools), REST under
  `/api/v1/expenses`; gated behind the `module:expenses` flag.
- **Platform**: request logging with per-request ids, an owner admin
  page (`/admin`) with usage, errors, and kill switches (service pause,
  daily call cap, signup switch); invite-only entitlements with an
  admin batch-invite flow; a limited human UX (`/`, `/account`,
  `/tools`, `/connect`) in one shared design system, including account
  deletion with a full data cascade.

## Docs

- [`docs/agents.md`](docs/agents.md) — the agent guide: how an agent
  connects and what it should tell its human. Also served at
  <https://toolbox.txe.app/docs> (summary: `/llms.txt`).
- [`docs/architecture.md`](docs/architecture.md) — modular monolith,
  token-minimal design, entry points and request flow (including the
  OAuth wrapper), platform services, storage, deployment shape.
- [`docs/contracts.md`](docs/contracts.md) — the full MCP/REST contracts
  for core, calories, tasks and maintenance, including invariants. The
  tasks, maintenance and core examples are checked against real
  responses by `tests/contracts-docs.test.js`. The module catalog is in
  [`docs/agents.md`](docs/agents.md).
- [`docs/tenancy-and-auth.md`](docs/tenancy-and-auth.md) — tenancy rules,
  tool enablement, magic-link sign-in, browser sessions, and OAuth 2.1.
- [`docs/infrastructure.md`](docs/infrastructure.md) — the Cloudflare
  resources, Terraform, the deploy pipeline, and the staging lane
  (including its Cloudflare Access setup).
- [`AGENTS.md`](AGENTS.md) — instructions for coding agents (and humans)
  contributing to this repo: commands, layout, invariants, how to add a
  module, definition of done.
- [`docs/history/`](docs/history/) — archived builder hand-off reports
  and specs. Point-in-time records, not current docs.

## Run locally (no dependencies, Node >= 22)

```sh
npm test          # the full suite: contracts, tenant isolation, auth, OAuth, modules, observability, docs drift, ...
npm run seed      # creates ./toolbox-dev.db, prints local dev tokens
npm run dev       # http://localhost:8787 (PORT / TOOLBOX_DB overridable); the app without the OAuth wrapper
                  # binds to 127.0.0.1 only; TOOLBOX_HOST=0.0.0.0 opts in to LAN access (the seeded tokens are live)
npm run dev:full  # the deployed entry (OAuth provider included) locally; see scripts/smoke.mjs
```

Example:

```sh
curl -H "Authorization: Bearer <seed token>" \
  -H 'content-type: application/json' \
  -d '{"meal":"snack","description":"Ritz Original Crackers","quantity":2,
       "serving_label":"5 crackers (16g)",
       "nutrition":{"kcal":160,"protein_g":2,"carbs_g":20,"fat_g":9},
       "source":"usda"}' \
  http://localhost:8787/api/v1/entries
```

Local storage is SQLite via `node:sqlite` behind a D1-shaped adapter
(`src/local/d1-adapter.js`); in production the same code runs against a
real D1 binding with zero changes. The seed script creates a demo user 1
with the calories module enabled, plus a second user with nothing
enabled, so tenant isolation is easy to try by hand.

## Auth

Sign-in is by **magic link** — no passwords. `POST /auth/magic-link`
with an email always returns the same generic `200` (no account
enumeration), emails a single-use link that expires in 15 minutes, and
opening it (`GET /auth/verify`) only shows a "Continue signing in" page
and does **not** use the link, so mail scanners that pre-fetch links
cannot burn it. Confirming (`POST /auth/verify`) claims the link,
find-or-creates your user, and shows a bearer token exactly once. Only SHA-256 hashes of the link token, the
API token, and the session token are ever stored (`core_magic_links`,
`core_api_tokens`, `core_sessions`).

Verify also starts a **browser session** (30-day `HttpOnly` cookie),
which powers the account page at `/connect`: module toggles, and
listing / minting / revoking API tokens (`/api/v1/tokens`); those
account, token, module-toggle and admin endpoints take the browser
session only. Data-plane API and
MCP requests authenticate with `Authorization: Bearer <token>` —
either a per-user `tb_` token (per-user, revocable) or an **OAuth 2.1
access token**: OAuth is provided by Cloudflare's
`@cloudflare/workers-oauth-provider` for MCP clients that sign in
instead of pasting a token, with the magic link as its login step and
module enablement as the permission layer for every credential kind.
Email is sent via the Cloudflare Email Sending binding (`env.EMAIL`);
in local dev (a localhost `APP_BASE_URL`) the link is logged to the
console instead. See
[`docs/tenancy-and-auth.md`](docs/tenancy-and-auth.md).

## Env

Every var is listed and validated in `src/core/config.js`; the full
table, with what production and staging set, is in
[`docs/infrastructure.md`](docs/infrastructure.md#configuration).

- `APP_BASE_URL` (**required**): this deployment's own origin, e.g.
  `https://toolbox.txe.app`. Absolute links and the OAuth resource are
  built from it. There is no fallback: without it, or with an invalid
  value, the Worker answers 500 on every request and logs the
  variable's name. The production and staging wrangler templates set
  it; the local dev servers default it to `http://localhost:<port>`.
- `ADMIN_EMAIL` (optional, Worker secret): the owner's email; that
  account becomes admin at sign-in.
- `AUTH_SENDER_EMAIL` (optional): From address for auth mail
  (default `auth@txe.app`).
- `USDA_API_KEY` (optional): enables USDA FoodData Central in
  `search_food`. Without it, search falls back to the foods cache + Open
  Food Facts (no key needed). Search results are cached in
  `cal_foods_cache` before being returned; `log_entry` never calls an
  upstream source.
- `ALLOW_LOG_SIGNIN_LINKS` (optional, never in production): `1` lets
  the app print sign-in and invite links to the console when there is
  no `EMAIL` binding even though `APP_BASE_URL` is not a local origin.
  Local origins print them without it.

## Layout

```
src/worker.js           deployed Worker entry: the OAuth provider wrapping the app
src/index.js            app entry for local dev/tests (REST routing + MCP endpoint)
src/app.js              the application (routes, account API, MCP)
src/oauth.js            OAuth 2.1 provider wiring + authorize/consent endpoint
src/core/               config (every env var, validated), auth, sessions, registry, db helpers, time (America/Denver), errors
src/tools/calories/     calories module (+ upstream providers)
src/tools/tasks/        tasks module
src/tools/maintenance/  maintenance module
src/tools/notes/        notes module
src/tools/expenses/     expenses module
src/local/              node:sqlite D1 adapter, in-memory KV stub, dev servers, seed script
migrations/             D1 migrations (core_ plus per-module prefixed tables); append-only
tests/                  node:test suites
docs/                   agents guide, architecture, contracts, tenancy/auth, infrastructure
docs/history/           archived builder reports and specs (point-in-time, not current)
AGENTS.md               contributor instructions for coding agents (CLAUDE.md points to it)
scripts/build-docs.mjs  regenerates src/core/agents-guide-content.js from docs/agents.md (the served guide's single source of truth; a test fails if they drift)
scripts/smoke.mjs       the staging smoke suite (`npm run smoke`), the production promotion gate
scripts/render-wrangler.mjs  renders a wrangler config from a template (fails on unresolved placeholders or a forbidden string)
scripts/staging-settings.sql  staging's asserted settings, applied on every staging deploy
scripts/terraform-import.sh  idempotent one-time import of existing resources into Terraform state
infra/                  Terraform: production + staging D1 and KV, shared R2 state backend
.github/workflows/      CI (tests on PR/push) + Deploy (verify → Terraform → staging → smoke → production) + Terraform PR checks
wrangler.toml           Worker route (toolbox.txe.app) + D1 and KV bindings (placeholder ids; local dev only — CI renders wrangler.toml.template with Terraform outputs)
wrangler.toml.template, wrangler.staging.toml.template  the production and staging configs CI renders
```

## CI/CD

- **CI** (`.github/workflows/ci.yml`): on every push and pull request —
  install, syntax check (no typechecker is configured; the codebase is
  plain ESM JavaScript with no build step), and the full test suite.
- **Deploy** (`.github/workflows/deploy.yml`): on push to `main` or
  manual dispatch — the only path to production, one pipeline with
  ordered jobs: **verify** (tests) → **infra** (Terraform apply, only
  when `infra/**`, either wrangler template, the import or render
  scripts, or the workflow changed) → **deploy-staging** (render the
  staging config, migrate and deploy `toolbox-staging`, health-check)
  → **smoke** (`scripts/smoke.mjs` against
  `https://staging.toolbox.txe.app`) → **deploy-production** (render
  `wrangler.toml` from `wrangler.toml.template` using Terraform
  outputs, apply D1 migrations, deploy the Worker with the official
  `cloudflare/wrangler-action`, health-check), plus a **gate-check**
  job that fails the run if the gate was silently skipped. A failed
  infra job blocks the deploy; a skipped one does not. See
  [`docs/infrastructure.md`](docs/infrastructure.md).
- **Terraform plan checks** (`.github/workflows/terraform-plan.yml`):
  on PRs touching `infra/**` — credential-free `terraform fmt -check`,
  `init -backend=false`, and `validate` (no secrets, no state access).

### Required GitHub secrets

| Secret | What it is |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with Workers Scripts + D1 + Workers KV Storage edit permissions for the account |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID that owns the Worker and D1 database |
| `TF_STATE_R2_ACCESS_KEY_ID` | Access Key ID of the bucket-scoped R2 token for the shared `terraform-state` bucket (Terraform state backend only) |
| `TF_STATE_R2_SECRET_ACCESS_KEY` | Secret Access Key of the same R2 token |
| `CF_ACCESS_CLIENT_ID` | Client ID of the Cloudflare Access service token (`toolbox-staging-ci`) that lets the staging health check and smoke job through Access |
| `CF_ACCESS_CLIENT_SECRET` | Client Secret of the same service token |

These can be set at repository or organization level (organization
level recommended — every project in the account shares the state
bucket and its token). No other secrets are needed; `USDA_API_KEY`, if
used, is a Worker secret set with `wrangler secret put USDA_API_KEY`,
not a GitHub secret.

### One-time Cloudflare setup (before the first Terraform deploy)

Infrastructure is Terraform (`infra/`), with state in a shared,
account-level R2 bucket named `terraform-state` — one bucket for every
project in the account, each with its own state key (this project's is
`uinta/terraform.tfstate`). The one-time bootstrap:

1. Create the R2 bucket `terraform-state`
   (`npx wrangler r2 bucket create terraform-state`, or the dashboard).
2. Create a bucket-scoped R2 API token (dashboard → R2 → Manage API
   tokens; Object Read & Write on `terraform-state` only).
3. Add the plarea org secrets `TF_STATE_R2_ACCESS_KEY_ID` and
   `TF_STATE_R2_SECRET_ACCESS_KEY` from that token.
4. Confirm the existing `CLOUDFLARE_API_TOKEN` covers D1 + Workers KV
   (it already deploys both today).

The existing production D1 database is adopted by one-time import
(`scripts/terraform-import.sh`, run automatically by the Deploy
workflow before apply) — never recreated. The KV namespaces and the
staging D1 are Terraform-native: the import script skips them when
absent and the apply creates them. The committed
`wrangler.toml` keeps placeholder ids for local dev; CI renders its
own from `wrangler.toml.template` (production) or
`wrangler.staging.toml.template` (staging) with the ids from Terraform
state.
Terraform owns resource creation only; wrangler owns code deploys and
migrations; Cloudflare-managed email DNS is never in Terraform. Staging
sits behind Cloudflare Access; its setup steps are in the infrastructure
doc. Full details: [`docs/infrastructure.md`](docs/infrastructure.md).

## License

FSL-1.1-ALv2 — see [LICENSE](LICENSE).
