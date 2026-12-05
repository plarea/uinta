# AGENTS.md: contributor instructions for coding agents

> **Two different "agent" docs.** This file is for agents (and humans)
> who **change this repo**. `docs/agents.md` is the guide for agents
> who **call the Toolbox API**; it is served at `/docs` and generated
> into `src/core/agents-guide-content.js`. Do not mix them up.

Toolbox is one Cloudflare Worker: REST (`/api/v1/*`) and MCP (`POST /mcp`)
over feature modules, D1 (SQLite) storage, OAuth via
`@cloudflare/workers-oauth-provider`. Plain ESM JavaScript, Node >= 22,
no build step, no runtime dependencies beyond the OAuth provider.

## Commands

```sh
npm ci                     # install (needed for the OAuth tests)
npm test                   # node --test tests/*.test.js (must pass before any PR)
npm run seed               # create ./toolbox-dev.db and print local dev tokens
npm run dev                # app-only server on :8787 (no OAuth wrapper)
npm run dev:full           # the deployed entry (src/worker.js, OAuth included) locally
npm run smoke              # smoke suite against SMOKE_BASE_URL (default: staging)
node scripts/build-docs.mjs   # regenerate src/core/agents-guide-content.js
```

Run the smoke suite locally against the full-entry server before
merging auth- or pipeline-touching changes:

```sh
rm -f /tmp/toolbox-full.db
TOOLBOX_DB=/tmp/toolbox-full.db TEST_OUTBOX=1 PORT=8791 npm run dev:full &
SMOKE_BASE_URL=http://localhost:8791 npm run smoke
```

`npm run check` (lint + typecheck) does not exist yet; it arrives with
issue #63. Until then CI runs a `node --check` syntax pass plus `npm test`.

## Layout

```
src/worker.js     deployed entry: OAuth provider wrapping the app (+ daily cron)
src/index.js      app-only entry for dev and tests
src/app.js        routing, auth, observability wrapper, MCP; the module registry is built here
src/oauth.js      OAuth provider wiring + /oauth/authorize
src/core/         auth, sessions, magic links, registry, account, admin, flags, db helpers, errors, pages
src/tools/<key>/  one directory per module (calories, tasks, maintenance, expenses stub)
src/local/        node:sqlite D1 adapter, KV stub, dev servers, seed
migrations/       D1 migrations, append-only (core_ plus per-module prefixes)
tests/            node:test suites (tests/helpers.js sets up an in-memory DB with users A, B, C)
docs/             living docs; docs/history/ is an archive of old reports (not current)
infra/            Terraform (D1 + KV, production and staging)
.github/          CI, deploy pipeline (verify, staging, smoke, production), CODEOWNERS
scripts/          build-docs, smoke, render-wrangler, terraform-import
```

Read `docs/architecture.md` first, then `docs/tenancy-and-auth.md`
(tenancy and auth) and `docs/infrastructure.md` (pipeline and staging).

## Invariants (never break these)

1. **Every user-data query is scoped by `user_id`**, taken from the
   auth context, never from request input. Cross-tenant access is
   indistinguishable from absence (`404`, same as a missing id). The
   isolation tests in `tests/isolation.test.js` are load-bearing: never
   delete or weaken them.
2. **Only SHA-256 hashes of tokens are stored** (API tokens, magic
   links, invites, sessions). Plaintext is shown once and never logged.
3. **Module enablement is the permission layer** for every credential
   kind. Disabled module: tools absent from MCP `tools/list`, REST
   `404 tool_not_enabled`. Resolve enablement through the registry only.
4. **Admin is never exposed over MCP.** Admin is REST plus the `/admin`
   page only; non-admins get `404`, anonymous `401`.
5. **Migrations are append-only.** Never edit an applied migration,
   not even a comment. Add the next numbered file.
6. **No secrets or personal data in the repo**: no tokens, keys, real
   emails or account ids in code, tests, fixtures, docs or commits.
   Secrets are GitHub or Worker secrets (`docs/infrastructure.md`).
7. Production only ever deploys through the Deploy pipeline after the
   staging smoke gate. `TEST_OUTBOX` must never reach production.

## How to add a module

1. **Registry entry**: create `src/tools/<key>/index.js` exporting a
   module object (`key`, `name`, `description`, `implemented`,
   `mcpTools`, `routes`) and add it to the `Registry` in `src/app.js`.
   See `src/tools/tasks/index.js` for the pattern.
2. **MCP tool definitions**: terse descriptions, minimal schemas
   (token cost matters). Handlers get `{ db, user, env, foodProviders }`
   and scope every query by `user.id`.
3. **REST routes**: the same operations with identical names, arguments
   and return shapes as the MCP tools; one set of handlers serves both.
4. **Migration**: add `migrations/NNNN_<key>.sql` with a unique table
   prefix (`task_`, `maint_`, ...) and `user_id` on every user table.
5. **Account deletion**: add every new user table to the user-data
   table list in `src/core/account.js` (it is being moved to per-module
   `userTables`, issue #58; follow whichever mechanism is current).
6. **Tests** in `tests/<key>.test.js`, including a tenant-isolation
   case (user B cannot see or change user A's rows) and a
   disabled-module case. Update the agent guide (`docs/agents.md`).

## Where docs go

Docs go in `docs/`. **Never add root-level `*_REPORT.md` / `*_SPEC.md`
files.** Specs belong in the issue, reports in the PR description. Keep
`docs/architecture.md`, `docs/infrastructure.md` and
`docs/tenancy-and-auth.md` true when behavior changes. If you edit
`docs/agents.md`, run `node scripts/build-docs.mjs` and commit the
regenerated `src/core/agents-guide-content.js` (a test fails on drift).

## Definition of done

- `npm test` passes (and `npm run check`, once it exists).
- New behavior has tests, including tenant isolation where data is touched.
- Living docs updated; agent guide rebuilt if `docs/agents.md` changed.
- No applied migration edited; no secrets or personal data added.
- The PR description says what changed, how it was tested and any
  follow-ups. Do not merge your own PR.
- Non-draft PRs get an advisory Claude review (`docs/infrastructure.md`,
  "Claude review"). Its turn budget follows the diff size; for a large
  or cross-cutting change, add a `review-size:l` or `review-size:xl`
  label (`xs`/`s`/`m` for small ones) so the review is not cut short.

## Owner review required

Changes under `migrations/`, `infra/` or `.github/` need the owner's
review. CODEOWNERS lists `migrations/` and `infra/`, but the branch
ruleset does not enforce code-owner review yet (issue #43), so treat all
three paths as owner-review-required by convention. Say
"needs owner review" in the PR description. Infra path changes also
run a Terraform apply when merged.

## Multi-agent workflow (review-2026-12, epic #38)

Several agents work the sub-issues of epic #38 in parallel. Follow the
shared workflow (ownership labels, claim by draft PR, area ownership,
finish rules):
<https://github.com/plarea/uinta/issues/38#issuecomment-7426989922>.
In short: work only issues carrying your `agent:*` label, open a draft
PR with `Closes #N` before coding, stay inside your area's files, and
never merge or push to `main`.
