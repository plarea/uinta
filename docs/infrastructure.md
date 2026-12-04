# Infrastructure

Toolbox runs on Cloudflare. This document describes what exists, how to
create it from scratch, and how to re-run setup safely. The short version:
**`npm run setup:infra` does everything, and it is idempotent.**

## Resources

| Resource | What it is |
| --- | --- |
| Worker `toolbox` | One Cloudflare Worker (entry `src/worker.js`: the app in `src/app.js` wrapped with the OAuth provider in `src/oauth.js`) serving REST (`/api/v1/...`), MCP (`POST /mcp`), `GET /health`, magic-link auth (`POST /auth/magic-link`, `GET /auth/verify`), the account pages (`/connect`, `/tools`), and OAuth 2.1 (`/oauth/*`, `/.well-known/*`). Defined in `wrangler.toml`. |
| D1 database `toolbox` | One D1 database for the whole suite, bound to the Worker as `DB`. Tables are prefixed per module (`core_`, `cal_`, `task_`, `exp_`, `maint_`). Schema lives in `migrations/` and is applied with `wrangler d1 migrations apply toolbox --remote`. |
| KV namespace `toolbox-oauth` | OAuth grant/token storage for `@cloudflare/workers-oauth-provider`, bound to the Worker as `OAUTH_KV`. Created by the setup script (step 3) only if missing; the committed `wrangler.toml` carries a placeholder id, resolved at deploy time exactly like `database_id` (see below). |
| Custom domain route `toolbox.txe.app` | Declared in `wrangler.toml` as a `custom_domain` route; `wrangler deploy` creates/updates the Worker and the route (including its DNS) together. |
| Worker secret `USDA_API_KEY` (optional) | Enables USDA FoodData Central in `search_food`. Without it, search falls back to the foods cache + Open Food Facts. Set with `wrangler secret put USDA_API_KEY` — never committed, never set by the setup script. |
| Email Sending binding `EMAIL` | Cloudflare Email Sending, bound in `wrangler.toml` as `env.EMAIL`. Used for exactly one thing: magic-link sign-in email from `auth@txe.app` (see `docs/tenancy-and-auth.md`). Requires the one-time domain onboarding below. Without the binding (local dev), the app logs sign-in links to the console instead. |

`calorie.txe.app` is a separate, pre-existing service. Nothing here
creates, modifies, or deletes it; Toolbox deploys in parallel on its own
domain.

## Bootstrap from scratch

Either route works; both run the same script
(`scripts/setup-infra.sh`).

### One-time dashboard step: Email Sending domain onboarding

Magic-link sign-in email needs the `txe.app` domain onboarded with
Cloudflare Email Sending. This is a manual dashboard step — the setup
script does not do it:

1. Cloudflare dashboard → **Compute** > **Email Service** >
   **Email Sending** → **Onboard Domain** → choose `txe.app`.
2. Cloudflare adds the DNS records it needs (MX on the `cf-bounce`
   subdomain, SPF, DKIM, and a DMARC record). Sending from
   `auth@txe.app` works once they propagate.
3. Note the plan limits: on Workers Free, Email Sending can only send
   to verified destination addresses (enough to test sign-in to your
   own inbox); sending to arbitrary user addresses requires Workers
   Paid (3,000 emails/month included, then $0.35 per 1,000), which the
   rest of the stack already assumes.

Until this is done, sign-in links cannot be emailed to real users;
everything else (Worker, D1, routes) works without it.

### Local

```sh
wrangler login            # or export CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
npm run setup:infra
```

### GitHub Actions

Run the **Setup infrastructure** workflow
(`.github/workflows/setup.yml`) from the Actions tab, or just merge a
change to the infrastructure definitions: it also runs automatically on
push to `main` when `scripts/setup-infra.sh`, `migrations/**`,
`wrangler.toml`, or the workflow itself changes. It uses the org/repo
secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. An optional
`no_deploy` input on manual dispatch stops after migrations.

### What the script does, in order

1. **Preflight** — checks node (>= 22) and wrangler (global, else
   `npx wrangler`), and verifies auth with `wrangler whoami`. If you are
   not logged in and no `CLOUDFLARE_API_TOKEN` is set, it stops with the
   exact fix.
2. **D1** — lists databases; creates `toolbox` only if it is missing.
   Then writes the real `database_id` into `wrangler.toml`, replacing the
   `REPLACE_WITH_REAL_D1_DATABASE_ID` placeholder — and only rewrites the
   file when the value actually differs.
3. **KV** — lists namespaces; creates `toolbox-oauth` only if it is
   missing, and writes its real id into `wrangler.toml` the same way
   (replacing the `REPLACE_WITH_REAL_KV_NAMESPACE_ID` placeholder on
   the KV binding's `id =` line, only when it differs).
4. **Migrations** — `wrangler d1 migrations apply toolbox --remote`.
5. **Deploy** — `wrangler deploy` (skipped with `--no-deploy`).
6. **Verify** — polls `https://toolbox.txe.app/health` until it returns
   HTTP 200 (up to 120s). `GET /health` returns `{ ok: true, ... }` and
   no user data. Skipped when deploy is skipped.
7. **Secrets check** — lists Worker secrets and warns about any missing
   optional ones (currently just `USDA_API_KEY`), printing the exact
   `wrangler secret put ...` command for each.

Flags: `--no-deploy` stops after migrations; `--dry-run` prints every
step it would take without changing anything, making network calls, or
needing credentials:

```sh
npm run setup:infra -- --dry-run
npm run setup:infra -- --no-deploy
```

### The resource ids in `wrangler.toml` stay placeholders

A D1 `database_id` (and a KV namespace id) is a random UUID Cloudflare
assigns at creation time; it cannot be chosen or derived from the
resource's name. Nothing needs either committed, though:
`wrangler d1 list --json` always returns each database's `uuid`
alongside its `name`, and `wrangler kv namespace list` returns each
namespace's `id` alongside its `title`, so every consumer resolves the
ids by name/title at run time. The setup script does this locally (and
updates your working-tree `wrangler.toml` as a convenience), and the
Deploy workflow patches its own runner copy the same way — the
"Resolve D1 database_id by name" and "Resolve KV namespace id by
title" steps — before migrating and deploying. The committed
placeholders are therefore permanent and harmless.

## Re-running safely

The script is idempotent by construction:

- An existing D1 database or KV namespace is detected and never
  recreated.
- `wrangler.toml` is rewritten only when a resource id in it differs
  from the real one.
- Wrangler tracks which migrations a database has already applied, so
  re-applying is a no-op.
- `wrangler deploy` updates the same Worker and route in place.
- The health check and secrets check are read-only.

Re-run it after pulling new migrations, whenever `wrangler.toml` may
have drifted, or just to confirm everything is in place.

## What the script does NOT do

- **Set secret values.** It only warns about missing optional secrets
  and prints the command for you to run.
- **Touch `calorie.txe.app`** or any other service, Worker, or database.
- **Delete anything.** There is no delete/drop/teardown path in it.
- **Create GitHub secrets or Cloudflare API tokens.** Those are one-time
  account setup (see the README's "Required GitHub secrets" table).
- **Onboard the Email Sending domain.** That is the one-time dashboard
  step above; the script cannot do it.
- **Issue user API tokens.** Users get tokens by signing in with a
  magic link (see `docs/tenancy-and-auth.md`); the script is not
  involved.

## Ongoing deploys

Once bootstrapped, day-to-day deployment is the Deploy workflow
(`.github/workflows/deploy.yml`): on push to `main` (or manual dispatch)
it runs the tests, resolves the D1 and KV ids by name/title into the
runner's `wrangler.toml`, applies D1 migrations, then deploys the
Worker. The setup script/workflow is the bootstrap and repair path, not
a replacement for it.
