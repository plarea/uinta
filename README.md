# Toolbox

Agent-first MCP tool suite for personal-life admin: one Cloudflare Worker,
one MCP endpoint, small tools as modules. The suite is the persistent layer —
switch assistants, reconnect, pick up where you left off.

Design constraints: easy for agents to use, minimal token use. Only a user's
**enabled** modules expose MCP tools or REST routes to that user, so the tool
list stays small as the suite grows.

## Status (Phase A)

- **Core**: users/tenancy (`user_id` on every user-data table), per-user
  bearer-token auth, tool registry with per-user enablement.
- **Calories**: implemented to the calorie service v1 contracts
  (`log_entry`, `get_today`, `get_range`, `search_food`, `log_weight`,
  `undo_last`, `delete_entry`, `get_settings`, `update_target`) over REST
  (`/api/v1/...`) and MCP (`POST /mcp`), same names/args/return shapes.
- **Tasks / Expenses / Maintenance**: registered stubs only, no tools yet.

## Run locally (no dependencies, Node >= 22)

```sh
npm test          # 28 tests: contracts, tenant isolation, registry/auth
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
(`src/local/d1-adapter.js`); in production the same code runs against a real
D1 binding with zero changes.

## Auth

Every request requires `Authorization: Bearer <token>`. Tokens are per-user;
only SHA-256 hashes are stored (`core_api_tokens`). Phase A tokens are for
local/dev. For remote MCP (Claude/ChatGPT), an OAuth 2.1 flow will mint
tokens into the same table — the auth middleware already just resolves
token → user, so nothing downstream changes. See `src/core/auth.js`.

## Env

- `USDA_API_KEY` (optional): enables USDA FoodData Central in `search_food`.
  Without it, search falls back to the foods cache + Open Food Facts
  (no key needed). Search results are cached in `cal_foods_cache` before
  being returned; `log_entry` never calls an upstream source.

## Layout

```
src/index.js            Worker entry: REST routing + MCP endpoint
src/core/               auth, registry, db helpers, time (America/Denver), errors
src/tools/calories/     calories module (+ upstream providers)
src/tools/{tasks,expenses,maintenance}/   stubs
src/local/              node:sqlite D1 adapter, dev server, seed script
migrations/             D1 migrations (core_, cal_ prefixed tables)
tests/                  node:test suites
wrangler.toml           Worker + D1 binding (database_id is a placeholder)
```

## Deploy (not done in Phase A)

Needs a Cloudflare account: `wrangler d1 create toolbox`, paste the id into
`wrangler.toml`, `wrangler d1 migrations apply toolbox --remote`,
`wrangler deploy`, and a DNS record for `toolbox.txe.app`. The live
calorie.txe.app service is untouched by this repo.
