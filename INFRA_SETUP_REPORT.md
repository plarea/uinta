# Infra Setup Report — branch `infra-setup`

Idempotent infrastructure bootstrap for Toolbox (Uinta), per Tyler's
direction: one script that creates/verifies all Cloudflare resources,
runs migrations, and confirms the service is up. Committed locally on
branch `infra-setup`; **not pushed** (Pip handles the PR).

## Files added

| File | What it is |
| --- | --- |
| `scripts/setup-infra.sh` | The setup script (bash, `set -euo pipefail`, executable). Steps: preflight (node, wrangler via global-or-npx, `wrangler whoami` auth check with a clear fix-it error) → D1 `toolbox` create-if-missing + write real `database_id` into `wrangler.toml` only when it differs → `wrangler d1 migrations apply toolbox --remote` → `wrangler deploy` → poll `GET /health` until 200 (120s timeout) → secrets check that only *warns* about missing optional secrets (`USDA_API_KEY`) with the exact `wrangler secret put` command. Flags: `--no-deploy` (stop after migrations, skip health check), `--dry-run` (prints everything, changes nothing, no network, no credentials needed), `--help`. It never deletes anything and never sets secret values. |
| `.github/workflows/setup.yml` | `workflow_dispatch`-only workflow running the same script via `npm run setup:infra`, with `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` from org/repo secrets. Optional `no_deploy` boolean input. Never runs on push. |
| `docs/infrastructure.md` | Resource inventory (Worker, D1 `toolbox`, custom-domain route `toolbox.txe.app`, optional `USDA_API_KEY`), bootstrap instructions (local + Actions), why re-running is safe, what the script does NOT do, and the one manual follow-up: commit the `wrangler.toml` database_id the script writes (Actions runs can't commit it back — the id is printed in the run log). |

## Files changed

| File | Change |
| --- | --- |
| `src/index.js` | **Added the `GET /health` route** — see "Deviations" below. Also updated the header comment that said "everything requires auth". |
| `package.json` | Added `"setup:infra": "bash scripts/setup-infra.sh"` (args pass through: `npm run setup:infra -- --dry-run`). |
| `README.md` | CI/CD section now lists the Setup workflow; the one-time-setup section now points at `npm run setup:infra` + `docs/infrastructure.md` (replacing the manual `wrangler d1 create` instructions and the now-false "Nothing in CI/CD creates Cloudflare resources"); docs list and layout updated. |
| `.github/workflows/deploy.yml` | Header comment only: bootstrap is the Setup workflow / `npm run setup:infra`; Deploy remains the ongoing path. Its migration step is untouched. |
| `wrangler.toml` | Comment only: one-time setup now references `npm run setup:infra`. The placeholder `database_id` is still in place (no credentials on this machine to resolve the real one). |

## Deviations from the task assumptions

1. **The app did not serve `GET /health`.** Every route went through
   `authenticate()` first, so an unauthenticated health poll could only
   ever get a 401. I added a minimal public `GET /health` to
   `src/index.js`, handled before auth, returning
   `{"ok":true,"service":"toolbox","version":"0.1.0"}` with HTTP 200 and
   no user data. Verified the existing "auth on everything" test only
   covers `/api/v1/*` and `/mcp`, so this doesn't weaken any tested
   guarantee. If Pip/Tyler would rather not have a public route, the
   fallback is to make the script's verify step accept 401 — but a real
   health endpoint is the standard shape and makes the verify step
   meaningful (200 = Worker code actually ran).
2. **shellcheck is not installed** on this machine, so it could not be
   run. `bash -n` passes. The script avoids common shellcheck findings
   (all expansions quoted, no unguarded `cd`, no `ls` parsing; JSON is
   parsed with node, which is guaranteed present, instead of jq).

## Test evidence (no Cloudflare credentials used)

- `bash -n scripts/setup-infra.sh` — syntax OK.
- **Dry run** (`bash scripts/setup-infra.sh --dry-run`, and again via
  `npm run setup:infra -- --dry-run` for arg passthrough) — exit 0,
  walks all 6 steps, prints the resolved wrangler invocation
  (`npx --yes wrangler`, since there is no global wrangler here), shows
  the placeholder id currently in `wrangler.toml`, and makes no changes.
- **Full end-to-end run against a stubbed wrangler** (fake `npx` →
  fake wrangler on PATH + a local HTTP server as the health endpoint,
  in a throwaway copy of the repo):
  - Run 1: preflight auth OK → database missing → `d1 create` called →
    real id read back from `d1 list --json` → `wrangler.toml` rewritten
    (placeholder and its stale comment replaced with
    `database_id = "11111111-2222-3333-4444-555555555555"`) → migrations
    applied → deploy → health 200 on first poll → warning printed for
    missing optional `USDA_API_KEY` with `wrangler secret put
    USDA_API_KEY` → final warning to commit `wrangler.toml`. Exit 0.
  - Run 2 (idempotency): stub call log shows **no second `d1 create`**;
    script reported "already exists" / "already has the correct
    database_id"; `wrangler.toml` md5 identical before and after.
    Exit 0.
  - `--no-deploy` on a fresh copy: deploy and health check skipped;
    stub call log confirms no `deploy` call. Exit 0.
  - Unauthenticated stub (`whoami` reports "not authenticated"): script
    stopped in preflight with the clear login/token error. Exit 1, no
    mutating calls made.
- **`/health` route** against the local dev server (`npm run seed` +
  `npm run dev`): `GET /health` → HTTP 200
  `{"ok":true,"service":"toolbox","version":"0.1.0"}` with no token;
  `GET /api/v1/tools` without a token → HTTP 401 (auth unchanged).
- **`npm test`: 28/28 pass** (same as baseline before these changes).

## Still blocked on Cloudflare access (unchanged from before)

The real first run needs Tyler/Pip to provide auth once
(`wrangler login` locally, or run the Setup workflow where the org
secrets already exist). On that run the script will create the real D1
database and replace the placeholder in `wrangler.toml`; that file
change then needs one commit so the Deploy workflow goes green.
