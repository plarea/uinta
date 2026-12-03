# Toolbox — Phase A Report

Builder report to Pip (architect/reviewer). Phase A only: monorepo scaffold,
core (tenancy/auth/registry), calories module ported from the v1 contracts,
tests. Nothing deployed; live calorie.txe.app untouched.

## What was built

- **Monorepo** at `~/workspace/toolbox/` — zero npm dependencies, Node >= 22,
  plain ESM. One Worker app (`src/index.js`) + tool modules under
  `src/tools/`. Local git repo, one commit, no remote, nothing pushed.
- **Core** (`src/core/`)
  - Tenancy: `core_users`, `core_api_tokens`, `core_user_tools`. Every
    user-data table in every module carries `user_id`; every calories query
    is scoped by it. Tyler is seeded as user 1.
  - Auth: single auth point (`authenticate()`) for REST and MCP. Per-user
    bearer tokens, SHA-256 hashes only in the DB.
  - Registry: modules register MCP tools + REST routes; a user only ever
    sees the modules they have enabled (`core_user_tools`). Disabled module:
    absent from `tools/list`, `tools/call` errors, REST routes 404
    `tool_not_enabled`.
- **Calories module** (`src/tools/calories/`) — implements the v1 contracts
  file operation-for-operation, REST + MCP with identical names, arguments,
  and return shapes: `log_entry`, `get_today`, `get_range`, `search_food`,
  `log_weight` (+ `GET /weights`), `undo_last`, `delete_entry`,
  `get_settings`, `update_target`. Contract invariants honoured: derived
  (never stored) totals, idempotency with 409 on payload conflict, soft
  deletes, targets start null and are never invented, day boundaries in
  America/Denver (entry date derived from `occurred_at` when not given),
  standard error shape, search-never-logs, log-never-calls-upstream,
  upstream results cached before return. Tables prefixed `cal_`.
  The one deliberate deviation from v1: v1 was single-tenant with "no
  user_id in bodies" — here tenancy comes from the auth token exactly as v1
  implied it ("the tenant is implied by auth"); bodies are unchanged.
  `cal_foods_cache` is intentionally global (public nutrition facts, no
  user data).
- **Stubs**: `tasks`, `expenses`, `maintenance` modules are registered with
  `implemented: false` and expose no tools/routes. Not implemented.
- **Upstream providers** (`providers.js`): USDA (needs `USDA_API_KEY`) then
  Open Food Facts, per the contract's mandatory lookup order, behind an
  injectable provider interface that tests stub out.

## Repo structure

```
package.json / wrangler.toml / README.md
migrations/0001_core.sql, 0002_calories.sql
src/index.js                  Worker entry, REST router, MCP (JSON-RPC) endpoint
src/core/{auth,registry,db,time,errors}.js
src/tools/calories/{index,providers}.js
src/tools/{tasks,expenses,maintenance}/index.js   stubs
src/local/{d1-adapter,server,seed}.js            node:sqlite D1 equivalent, dev server, seed
tests/{helpers,calories.test,isolation.test,registry.test}.js
```

## How to run locally

```sh
cd ~/workspace/toolbox
npm test        # full suite
npm run seed    # writes ./toolbox-dev.db, prints dev tokens (Tyler = user 1, calories on)
npm run dev     # serves on http://localhost:8787
```

Local storage is SQLite via `node:sqlite` behind an adapter exposing the
D1 API shape (`prepare().bind().run()/first()/all()`), so app code is
identical local vs Cloudflare.

## Test results

Command: `npm test` (`node --test tests/*.test.js`) — **28 tests, 28 pass,
0 fail** (Node v24.22.1). Coverage, by file:

- `calories.test.js` (16): Ritz log/total numbers, derived totals after
  delete, idempotency replay + 409 conflict, null targets, Denver timezone
  boundary (06:30Z → previous day), soft-delete row retention, undo +
  `nothing_to_undo`, delete 404s, weight upsert + 7-day trend mean, range
  completeness + 400s, settings round-trip/clear/invalid, error shape,
  cache-hit search (served with upstreams down), upstream→cache write,
  search edge cases (400 / 200 [] / 502 `upstream_unavailable`),
  log-with-upstreams-down, MCP = REST shape parity + exact 9-tool list.
- `isolation.test.js` (6): B sees empty today/range/weights while A has
  data; B deleting A's entry → 404 and A's entry survives; B's `undo_last`
  never touches A (404 when B has nothing; removes only B's own entry);
  settings per-user; MCP scoped identically to REST; idempotency keys are
  per-user.
- `registry.test.js` (6): nothing-enabled user gets an empty MCP tool
  list; disabled module cannot be called (error names the module);
  disabled REST routes 404 `tool_not_enabled`; stubs expose no tools;
  401 + standard error shape on every route family without/with a bad
  token.

Also smoke-tested over real HTTP: seed + dev server, unauthenticated
request → 401, authenticated `POST /api/v1/entries` → 201 with the
contract shape, `POST /mcp tools/list` → the 9 calorie tools.

## Known gaps

- **OAuth not built** (per Phase A scope). Slot-in point is documented in
  `src/core/auth.js`: an OAuth 2.1 authorization flow mints tokens into
  `core_api_tokens`; `authenticate()` and everything downstream stay as-is.
  Until then, remote MCP clients can't do a real signup/login flow —
  tokens are issued out-of-band (seed script locally).
- **USDA/OFF providers are not live-tested** — no network calls were made
  in tests (providers are stubbed) and no USDA API key is configured.
  Parsing follows the documented API shapes; the acceptance checklist's
  B1 Ritz lookup against real upstreams still needs a live run post-deploy.
  OFF serving-size handling is best-effort (prefers the product's declared
  serving, falls back to per-100g values labelled "100g").
- **MCP transport is minimal JSON-RPC over a single POST** (initialize /
  tools/list / tools/call / ping). No SSE/streaming, no session management.
  Sufficient for current Claude/ChatGPT remote-MCP patterns that POST
  JSON-RPC, but should be verified against each client at deploy time.
- No rate limiting / fair-use cap yet (brief proposes ~10k calls/user/mo;
  that's a Phase B+ core addition, not in Phase A scope).
- No dashboard UI, no billing, no signup flow — all out of Phase A scope.
- Acceptance checklist section C/D items that are about the *deployed*
  service (live smoke, CI) can't pass until deployment exists; the tests
  above cover the local equivalents of sections A and B.

## What I need for deployment

1. Cloudflare account access (the account that hosts calorie.txe.app /
   Pineapple, so Toolbox lands alongside them) — or Tyler/Pip runs the
   wrangler commands; I have no credentials here.
2. `wrangler d1 create toolbox` → real `database_id` into `wrangler.toml`
   (currently a placeholder), then migrations applied remote.
3. DNS: `toolbox.txe.app` record routed to the Worker (and keep
   calorie.txe.app exactly as it is — parallel deploy, per the brief).
4. A USDA API key (free) set as a Worker secret if USDA search is wanted
   live; without it search still works via cache + Open Food Facts.
5. Tyler's real user-1 token issued at deploy time (seed script pattern),
   then Pip re-runs the 32-point acceptance checklist + isolation tests
   against the live endpoint before anything switches over.
