# Toolbox

Agent-first MCP tool suite for personal-life admin: one Cloudflare Worker,
one MCP endpoint, small tools as modules. The suite is the persistent
layer — switch assistants (Claude, ChatGPT, any MCP client), reconnect,
and pick up where you left off.

Design constraints: easy for agents to use, **minimal token use**. Only a
user's **enabled** modules expose MCP tools or REST routes to that user,
so the tool list stays small as the suite grows.

Source-available under the [Functional Source License 1.1](LICENSE)
(FSL-1.1-ALv2): free to use, modify, and self-host for any purpose except
a competing commercial use; each version converts to Apache 2.0 two years
after release. The spec is public too — see [`docs/`](docs/).

## Status (Phase A)

- **Core**: multi-tenancy (`user_id` on every user-data table), per-user
  bearer-token auth, tool registry with per-user enablement.
- **Sign-in**: magic links (no passwords), browser sessions for the
  account pages, and OAuth 2.1 for directory-style MCP clients —
  existing `tb_` bearer tokens keep working throughout.
- **Calories**: implemented to the public contracts in
  [`docs/contracts.md`](docs/contracts.md) — `log_entry`, `get_today`,
  `get_range`, `search_food`, `log_weight`, `undo_last`, `delete_entry`,
  `get_settings`, `update_target` — over REST (`/api/v1/...`) and MCP
  (`POST /mcp`) with identical names, arguments, and return shapes.
- **Tasks / Expenses / Maintenance**: registered stubs only, no tools yet.

## Docs

- [`docs/architecture.md`](docs/architecture.md) — modular monolith,
  token-minimal design, request flow, storage, deployment shape.
- [`docs/contracts.md`](docs/contracts.md) — the full MCP/REST contracts
  for core + calories, including invariants.
- [`docs/tenancy-and-auth.md`](docs/tenancy-and-auth.md) — tenancy rules,
  tool enablement, magic-link sign-in, browser sessions, and OAuth 2.1.
- [`docs/infrastructure.md`](docs/infrastructure.md) — the Cloudflare
  resources, how to bootstrap them, and how to re-run setup safely.

## Run locally (no dependencies, Node >= 22)

```sh
npm test          # 73 tests: contracts, tenant isolation, registry/auth, magic links, module enablement, sessions, OAuth
npm run seed      # creates ./toolbox-dev.db, prints local dev tokens
npm run dev       # http://localhost:8787 (PORT / TOOLBOX_DB overridable)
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
opening it (`GET /auth/verify`) find-or-creates your user and shows a
bearer token exactly once. Only SHA-256 hashes of the link token, the
API token, and the session token are ever stored (`core_magic_links`,
`core_api_tokens`, `core_sessions`).

Verify also starts a **browser session** (30-day `HttpOnly` cookie),
which powers the account page at `/connect`: module toggles, and
listing / minting / revoking API tokens (`/api/v1/tokens`). API and
MCP requests authenticate with `Authorization: Bearer <token>` —
either a per-user `tb_` token (per-user, revocable) or an **OAuth 2.1
access token**: OAuth is provided by Cloudflare's
`@cloudflare/workers-oauth-provider` for MCP clients that sign in
instead of pasting a token, with the magic link as its login step and
module enablement as the permission layer for every credential kind.
Email is sent via the Cloudflare Email Sending binding (`env.EMAIL`);
in local dev the link is logged to the console instead. See
[`docs/tenancy-and-auth.md`](docs/tenancy-and-auth.md).

## Env

- `USDA_API_KEY` (optional): enables USDA FoodData Central in
  `search_food`. Without it, search falls back to the foods cache + Open
  Food Facts (no key needed). Search results are cached in
  `cal_foods_cache` before being returned; `log_entry` never calls an
  upstream source.

## Layout

```
src/worker.js           deployed Worker entry: the OAuth provider wrapping the app
src/index.js            app entry for local dev/tests (REST routing + MCP endpoint)
src/app.js              the application (routes, account API, MCP)
src/oauth.js            OAuth 2.1 provider wiring + authorize/consent endpoint
src/core/               auth, sessions, registry, db helpers, time (America/Denver), errors
src/tools/calories/     calories module (+ upstream providers)
src/tools/{tasks,expenses,maintenance}/   stubs
src/local/              node:sqlite D1 adapter, in-memory KV stub, dev server, seed script
migrations/             D1 migrations (core_, cal_ prefixed tables)
tests/                  node:test suites
docs/                   architecture, contracts, tenancy/auth, infrastructure
scripts/setup-infra.sh  idempotent infrastructure bootstrap (D1, KV, migrations, deploy, verify)
.github/workflows/      CI (tests on PR/push) + Deploy + Setup (manual bootstrap)
wrangler.toml           Worker route (toolbox.txe.app) + D1 and KV bindings
```

## CI/CD

- **CI** (`.github/workflows/ci.yml`): on every push and pull request —
  install, syntax check (no typechecker is configured; the codebase is
  plain ESM JavaScript with no build step), and the full test suite.
- **Deploy** (`.github/workflows/deploy.yml`): on push to `main` or
  manual dispatch — runs the tests, resolves the D1 and KV ids by
  name/title, applies D1 migrations
  (`wrangler d1 migrations apply toolbox --remote`), then deploys the
  Worker, using the official `cloudflare/wrangler-action`.
- **Setup infrastructure** (`.github/workflows/setup.yml`): runs the
  same idempotent bootstrap as `npm run setup:infra` (below) in CI —
  automatically on push to `main` when the setup script, migrations,
  `wrangler.toml`, or the workflow itself changes, and manually any
  time via dispatch.

### Required GitHub secrets

| Secret | What it is |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with Workers Scripts + D1 + Workers KV Storage edit permissions for the account |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID that owns the Worker and D1 database |

These can be set at repository or organization level. No other secrets
are needed; `USDA_API_KEY`, if used, is a Worker secret set with
`wrangler secret put USDA_API_KEY`, not a GitHub secret.

### One-time Cloudflare setup (before the first deploy)

```sh
wrangler login            # or export CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
npm run setup:infra       # creates D1 + the OAuth KV namespace, writes their
                          # ids into wrangler.toml, applies migrations,
                          # deploys, health-checks
```

The script (`scripts/setup-infra.sh`) is idempotent — safe to re-run
any time — and supports `--dry-run` and `--no-deploy`. The same
bootstrap is available in GitHub Actions as the
**Setup infrastructure** workflow, which also re-runs automatically
whenever the infrastructure definitions change on `main`. The resource
ids in the committed `wrangler.toml` stay clearly marked placeholders
on purpose: the real ids are random UUIDs assigned at creation, and
both the setup script and the Deploy workflow resolve them by name at
run time (`wrangler d1 list --json` returns `uuid` + `name`;
`wrangler kv namespace list` returns `id` + `title`). Full details:
[`docs/infrastructure.md`](docs/infrastructure.md).

## License

FSL-1.1-ALv2 — see [LICENSE](LICENSE).
