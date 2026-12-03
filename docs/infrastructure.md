# Infrastructure

Toolbox runs on Cloudflare. This document describes what exists, how to
create it from scratch, and how to re-run setup safely. The short version:
**`npm run setup:infra` does everything, and it is idempotent.**

## Resources

| Resource | What it is |
| --- | --- |
| Worker `toolbox` | One Cloudflare Worker (`src/index.js`) serving REST (`/api/v1/...`), MCP (`POST /mcp`), and `GET /health`. Defined in `wrangler.toml`. |
| D1 database `toolbox` | One D1 database for the whole suite, bound to the Worker as `DB`. Tables are prefixed per module (`core_`, `cal_`, `task_`, `exp_`, `maint_`). Schema lives in `migrations/` and is applied with `wrangler d1 migrations apply toolbox --remote`. |
| Custom domain route `toolbox.txe.app` | Declared in `wrangler.toml` as a `custom_domain` route; `wrangler deploy` creates/updates the Worker and the route (including its DNS) together. |
| Worker secret `USDA_API_KEY` (optional) | Enables USDA FoodData Central in `search_food`. Without it, search falls back to the foods cache + Open Food Facts. Set with `wrangler secret put USDA_API_KEY` — never committed, never set by the setup script. |

`calorie.txe.app` is a separate, pre-existing service. Nothing here
creates, modifies, or deletes it; Toolbox deploys in parallel on its own
domain.

## Bootstrap from scratch

Either route works; both run the same script
(`scripts/setup-infra.sh`).

### Local

```sh
wrangler login            # or export CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
npm run setup:infra
```

### GitHub Actions

Run the **Setup infrastructure** workflow
(`.github/workflows/setup.yml`) from the Actions tab. It is
`workflow_dispatch` only — it never runs on push. It uses the org/repo
secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. An optional
`no_deploy` input stops after migrations.

### What the script does, in order

1. **Preflight** — checks node (>= 22) and wrangler (global, else
   `npx wrangler`), and verifies auth with `wrangler whoami`. If you are
   not logged in and no `CLOUDFLARE_API_TOKEN` is set, it stops with the
   exact fix.
2. **D1** — lists databases; creates `toolbox` only if it is missing.
   Then writes the real `database_id` into `wrangler.toml`, replacing the
   `REPLACE_WITH_REAL_D1_DATABASE_ID` placeholder — and only rewrites the
   file when the value actually differs.
3. **Migrations** — `wrangler d1 migrations apply toolbox --remote`.
4. **Deploy** — `wrangler deploy` (skipped with `--no-deploy`).
5. **Verify** — polls `https://toolbox.txe.app/health` until it returns
   HTTP 200 (up to 120s). `GET /health` is the app's one unauthenticated
   route; it returns `{ ok: true, ... }` and no user data. Skipped when
   deploy is skipped.
6. **Secrets check** — lists Worker secrets and warns about any missing
   optional ones (currently just `USDA_API_KEY`), printing the exact
   `wrangler secret put ...` command for each.

Flags: `--no-deploy` stops after migrations; `--dry-run` prints every
step it would take without changing anything, making network calls, or
needing credentials:

```sh
npm run setup:infra -- --dry-run
npm run setup:infra -- --no-deploy
```

### After the first successful run: commit `wrangler.toml`

The script writes the real `database_id` into `wrangler.toml`, and the
ongoing Deploy workflow reads the id from the committed file. So after a
first run that created the database, **commit the `wrangler.toml`
change**. If you bootstrapped via GitHub Actions, the updated file only
exists inside that run — copy the database_id from the run log into
`wrangler.toml` and commit it (or just run the script locally, where the
updated file is already in your working tree). Until that commit lands,
the Deploy workflow will keep failing on the placeholder id.

## Re-running safely

The script is idempotent by construction:

- An existing D1 database is detected and never recreated.
- `wrangler.toml` is rewritten only when its `database_id` differs from
  the real one.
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
- **Issue user API tokens.** Bearer <redacted> are issued out-of-band (see
  `docs/tenancy-and-auth.md`).

## Ongoing deploys

Once bootstrapped, day-to-day deployment is the Deploy workflow
(`.github/workflows/deploy.yml`): on push to `main` (or manual dispatch)
it runs the tests, applies D1 migrations, then deploys the Worker. The
setup script/workflow is the bootstrap and repair path, not a
replacement for it.
