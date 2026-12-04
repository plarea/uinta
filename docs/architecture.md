# Architecture

Toolbox is a suite of small, agent-first tools for personal-life admin
(calories, tasks, maintenance reminders, expense logging) behind **one**
endpoint. The suite is the persistent layer: a user can switch AI
assistants (Claude, ChatGPT, or any MCP client), reconnect the same
endpoint, and pick up where they left off.

## Shape: modular monolith, not microservices

- One Cloudflare Worker, one MCP endpoint (`POST /mcp`), one REST API
  (`/api/v1/...`), one D1 (SQLite) database.
- Tools are **modules** in `src/tools/<key>/`. Each module registers:
  - a list of MCP tools (name, terse description, input schema, handler), and
  - a list of REST routes implementing the same operations.
- Core (`src/core/`) owns everything shared: authentication, the tool
  registry, per-user enablement, DB helpers, time handling, and the
  standard error shape. Modules never re-implement any of it.
- Tables are prefixed per module (`core_`, `cal_`, `task_`, `exp_`,
  `maint_`) inside the single database, with migrations in `migrations/`.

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

## Request flow

1. Every request is matched to one entry of the route table in
   `src/app.js` (`src/core/routes.js`), which declares its auth class
   (`public`, `session`, `data`, `admin`). Data-plane requests (REST
   modules and MCP) resolve the bearer through `authenticate()` in
   `src/core/auth.js` (or an OAuth token with the `toolbox` scope).
2. The registry (`src/core/registry.js`) checks which modules that user
   has enabled (`core_user_tools`).
3. REST: the router matches the path against enabled modules' routes.
   MCP: `tools/list` is built from enabled modules only; `tools/call`
   dispatches to the owning module's handler, or errors if that module
   is not enabled for the user.
4. Handlers receive a context `{ db, user, env, foodProviders }` and
   return `{ status, body }`. All data access is scoped by `user.id`.

## Storage

D1 in production; locally, `src/local/d1-adapter.js` exposes the same
D1-shaped API over `node:sqlite`, so application code is identical in
both environments. Day totals and other aggregates are always derived
from source rows at read time — never stored — so they cannot drift.

## Time

All day boundaries use `America/Denver` (`src/core/time.js`), regardless
of server timezone. Dates are local `YYYY-MM-DD`; timestamps are RFC 3339
UTC.

## Deployment

One Worker with a custom-domain route (`toolbox.txe.app`) and one D1
binding (`DB`). GitHub Actions deploys on push to `main` (or manually):
D1 migrations are applied first, then `wrangler deploy`. See the README
for required secrets and `wrangler.toml` for the config.
