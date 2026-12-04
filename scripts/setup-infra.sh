#!/usr/bin/env bash
# setup-infra.sh — idempotent infrastructure bootstrap for Toolbox (Uinta).
#
# CI note: the GitHub workflows supply auth via the CLOUDFLARE_API_TOKEN
# and CLOUDFLARE_ACCOUNT_ID secrets. Those are plarea ORGANIZATION
# secrets scoped to "Private repositories", which is why this repository
# is private: as a public repo it received neither secret and every
# Setup/Deploy run failed preflight with "not authenticated"
# (diagnosed 2026-12-03). If this repo ever goes public again, add
# repo-level copies of both secrets first.
#
# Creates or verifies every Cloudflare resource the service needs, in
# order, and is safe to re-run any number of times:
#
#   1. Preflight   node + wrangler present, Cloudflare auth works
#   2. D1          database "toolbox" exists (created only if missing);
#                  its real database_id is written into wrangler.toml
#                  (the file is rewritten only when the value differs)
#   3. KV          namespace "toolbox-oauth" exists (created only if
#                  missing) — OAuth grant storage for the provider in
#                  src/oauth.js; its real id is written into
#                  wrangler.toml the same way as the database_id
#   4. Migrations  `wrangler d1 migrations apply toolbox --remote`
#                  (wrangler tracks applied migrations, so re-runs no-op)
#   5. Deploy      `wrangler deploy` — creates/updates the Worker and the
#                  toolbox.txe.app custom-domain route from wrangler.toml
#   6. Verify      polls https://toolbox.txe.app/health until HTTP 200
#   7. Secrets     warns about missing optional Worker secrets; it never
#                  sets secret values itself
#
# It never deletes anything and never touches calorie.txe.app.
#
# Usage:
#   scripts/setup-infra.sh [--no-deploy] [--dry-run]
#     --no-deploy   stop after migrations (no deploy, no health check)
#     --dry-run     print what would happen; make no changes, no network
#                   calls, and require no Cloudflare credentials
#
# Auth: `wrangler login`, or set CLOUDFLARE_API_TOKEN (and optionally
# CLOUDFLARE_ACCOUNT_ID) in the environment — the GitHub Actions Setup
# workflow uses the org secrets of those names.
#
# Overrides (environment): DB_NAME (default "toolbox"),
# KV_NAME (default "toolbox-oauth"),
# HEALTH_URL (default "https://toolbox.txe.app/health").

set -euo pipefail

DB_NAME="${DB_NAME:-toolbox}"
KV_NAME="${KV_NAME:-toolbox-oauth}"
WRANGLER_TOML="wrangler.toml"
HEALTH_URL="${HEALTH_URL:-https://toolbox.txe.app/health}"
HEALTH_TIMEOUT_SECONDS=120
HEALTH_INTERVAL_SECONDS=5

# Worker secrets the app can use. All are OPTIONAL: the app runs without
# them (see README "Env"). The script only warns when one is missing.
EXPECTED_OPTIONAL_SECRETS=("USDA_API_KEY")

DRY_RUN=0
NO_DEPLOY=0
TOML_CHANGED=0
DB_ID=""
KV_ID=""

usage() {
  sed -n '2,35p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-deploy) NO_DEPLOY=1 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'error: unknown argument: %s\n\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

# Run from the repo root regardless of the caller's cwd.
cd "$(dirname "${BASH_SOURCE[0]}")/.."

log()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '    WARNING: %s\n' "$*" >&2; }
die()  { printf '\nerror: %s\n' "$*" >&2; exit 1; }

# run <cmd...>: execute a mutating command, or just print it in dry-run.
# Commands are invoked as `run wrangler ...`; the wrangler() function
# defined in the preflight step resolves that to the global wrangler or
# the npx fallback, in both the printed and the executed form.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "${1:-}" = "wrangler" ]; then
      printf '    [dry-run] would run: %s %s\n' "${WRANGLER_CMD[*]}" "${*:2}"
    else
      printf '    [dry-run] would run: %s\n' "$*"
    fi
    return 0
  fi
  printf '    $ %s\n' "$*"
  "$@"
}

# ---------------------------------------------------------------- preflight
log "[1/7] Preflight: node, wrangler, Cloudflare auth"

command -v node >/dev/null 2>&1 || die "node not found on PATH. Install Node >= 22 first."
NODE_VERSION="$(node --version)"
info "node $NODE_VERSION"
NODE_MAJOR="$(printf '%s' "$NODE_VERSION" | sed -E 's/^v?([0-9]+).*/\1/')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  warn "package.json wants Node >= 22; you have $NODE_VERSION."
fi

# Prefer a global wrangler; fall back to npx (downloads wrangler on first
# use). In dry-run we only report which one would be used — npx is never
# executed, so a dry run makes no network calls.
if command -v wrangler >/dev/null 2>&1; then
  WRANGLER_CMD=(wrangler)
  WRANGLER_DESC="wrangler (global)"
elif command -v npx >/dev/null 2>&1; then
  WRANGLER_CMD=(npx --yes wrangler)
  WRANGLER_DESC="npx --yes wrangler (no global wrangler found)"
else
  die "neither wrangler nor npx found on PATH. Install wrangler (npm i -g wrangler) or Node (which ships npx)."
fi
info "wrangler via: $WRANGLER_DESC"
wrangler() { "${WRANGLER_CMD[@]}" "$@"; }

if [ "$DRY_RUN" -eq 1 ]; then
  info "[dry-run] would run: ${WRANGLER_CMD[*]} whoami  (verifies login / CLOUDFLARE_API_TOKEN)"
else
  WHOAMI_OUT=""
  if ! WHOAMI_OUT="$(wrangler whoami 2>&1)"; then
    printf '%s\n' "$WHOAMI_OUT" >&2
    die "wrangler whoami failed. Log in with \`wrangler login\` or set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID) in the environment, then re-run."
  fi
  if printf '%s' "$WHOAMI_OUT" | grep -qi "not authenticated"; then
    printf '%s\n' "$WHOAMI_OUT" >&2
    die "wrangler is not authenticated. Log in with \`wrangler login\` or set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID) in the environment, then re-run."
  fi
  info "authenticated:"
  printf '%s\n' "$WHOAMI_OUT" | sed 's/^/      /' | head -n 15
fi

# ----------------------------------------------------------------------- D1
log "[2/7] D1 database '$DB_NAME'"

# Print the uuid of the database named $DB_NAME from `wrangler d1 list
# --json` output on stdin; prints nothing when absent/unparseable. Uses
# node (always present here) instead of jq.
d1_id_from_list() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const start = s.indexOf("["), end = s.lastIndexOf("]");
      if (start < 0 || end < start) return;
      let arr;
      try { arr = JSON.parse(s.slice(start, end + 1)); } catch { return; }
      const db = Array.isArray(arr) ? arr.find((x) => x && x.name === process.argv[1]) : null;
      if (db) process.stdout.write(String(db.uuid || db.id || ""));
    });
  ' "$DB_NAME"
}

CURRENT_TOML_ID="$(sed -nE 's/^[[:space:]]*database_id[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' "$WRANGLER_TOML" | head -n 1 || true)"
info "wrangler.toml database_id is currently: ${CURRENT_TOML_ID:-<none found>}"

if [ "$DRY_RUN" -eq 1 ]; then
  info "[dry-run] would run: ${WRANGLER_CMD[*]} d1 list --json"
  info "[dry-run] if '$DB_NAME' were missing, would run: ${WRANGLER_CMD[*]} d1 create $DB_NAME"
  info "[dry-run] would then write the real database_id into $WRANGLER_TOML (only if it differs from the value above)."
else
  LIST_JSON=""
  if ! LIST_JSON="$(wrangler d1 list --json 2>&1)"; then
    printf '%s\n' "$LIST_JSON" >&2
    die "wrangler d1 list failed (see above)."
  fi
  DB_ID="$(printf '%s' "$LIST_JSON" | d1_id_from_list)"
  if [ -z "$DB_ID" ]; then
    info "database '$DB_NAME' not found; creating it."
    run wrangler d1 create "$DB_NAME"
    LIST_JSON="$(wrangler d1 list --json 2>&1)" || die "wrangler d1 list failed after create."
    DB_ID="$(printf '%s' "$LIST_JSON" | d1_id_from_list)"
    [ -n "$DB_ID" ] || die "database '$DB_NAME' was created but its id could not be read back from \`wrangler d1 list\`."
    info "created database '$DB_NAME' with id $DB_ID"
  else
    info "database '$DB_NAME' already exists (id $DB_ID); not recreating."
  fi

  # Write the real id into wrangler.toml, only when it differs. The whole
  # line is rewritten, which also drops the stale "replace me" comment.
  if [ "$CURRENT_TOML_ID" = "$DB_ID" ]; then
    info "$WRANGLER_TOML already has the correct database_id; leaving it unchanged."
  else
    sed -E "s|^([[:space:]]*)database_id[[:space:]]*=.*\$|\1database_id = \"$DB_ID\"|" \
      "$WRANGLER_TOML" > "$WRANGLER_TOML.tmp"
    mv "$WRANGLER_TOML.tmp" "$WRANGLER_TOML"
    TOML_CHANGED=1
    info "wrote database_id $DB_ID into $WRANGLER_TOML (was: ${CURRENT_TOML_ID:-<none>})."
  fi
fi

# ----------------------------------------------------------------------- KV
log "[3/7] KV namespace '$KV_NAME' (OAuth grant storage)"

# Print the id of the namespace titled $KV_NAME from `wrangler kv
# namespace list` JSON output on stdin; prints nothing when absent.
kv_id_from_list() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const start = s.indexOf("["), end = s.lastIndexOf("]");
      if (start < 0 || end < start) return;
      let arr;
      try { arr = JSON.parse(s.slice(start, end + 1)); } catch { return; }
      const ns = Array.isArray(arr) ? arr.find((x) => x && x.title === process.argv[1]) : null;
      if (ns) process.stdout.write(String(ns.id || ""));
    });
  ' "$KV_NAME"
}

CURRENT_TOML_KV_ID="$(sed -nE 's/^[[:space:]]*id[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' "$WRANGLER_TOML" | head -n 1 || true)"
info "wrangler.toml KV namespace id is currently: ${CURRENT_TOML_KV_ID:-<none found>}"

if [ "$DRY_RUN" -eq 1 ]; then
  info "[dry-run] would run: ${WRANGLER_CMD[*]} kv namespace list"
  info "[dry-run] if '$KV_NAME' were missing, would run: ${WRANGLER_CMD[*]} kv namespace create $KV_NAME"
  info "[dry-run] would then write the real KV namespace id into $WRANGLER_TOML (only if it differs from the value above)."
else
  KV_LIST_JSON=""
  if ! KV_LIST_JSON="$(wrangler kv namespace list 2>&1)"; then
    printf '%s\n' "$KV_LIST_JSON" >&2
    die "wrangler kv namespace list failed (see above)."
  fi
  KV_ID="$(printf '%s' "$KV_LIST_JSON" | kv_id_from_list)"
  if [ -z "$KV_ID" ]; then
    info "KV namespace '$KV_NAME' not found; creating it."
    run wrangler kv namespace create "$KV_NAME"
    KV_LIST_JSON="$(wrangler kv namespace list 2>&1)" || die "wrangler kv namespace list failed after create."
    KV_ID="$(printf '%s' "$KV_LIST_JSON" | kv_id_from_list)"
    [ -n "$KV_ID" ] || die "KV namespace '$KV_NAME' was created but its id could not be read back from \`wrangler kv namespace list\`."
    info "created KV namespace '$KV_NAME' with id $KV_ID"
  else
    info "KV namespace '$KV_NAME' already exists (id $KV_ID); not recreating."
  fi

  if [ "$CURRENT_TOML_KV_ID" = "$KV_ID" ]; then
    info "$WRANGLER_TOML already has the correct KV namespace id; leaving it unchanged."
  else
    sed -E "s|^([[:space:]]*)id[[:space:]]*=.*\$|\1id = \"$KV_ID\"|" \
      "$WRANGLER_TOML" > "$WRANGLER_TOML.tmp"
    mv "$WRANGLER_TOML.tmp" "$WRANGLER_TOML"
    TOML_CHANGED=1
    info "wrote KV namespace id $KV_ID into $WRANGLER_TOML (was: ${CURRENT_TOML_KV_ID:-<none>})."
  fi
fi

# ---------------------------------------------------------------- migrations
log "[4/7] D1 migrations (remote)"
info "wrangler tracks applied migrations in the database, so this is a no-op when everything is already applied."
run wrangler d1 migrations apply "$DB_NAME" --remote

# -------------------------------------------------------------------- deploy
log "[5/7] Deploy Worker + route ($HEALTH_URL)"
if [ "$NO_DEPLOY" -eq 1 ]; then
  info "--no-deploy given: skipping deploy."
else
  info "creates/updates the Worker and the toolbox.txe.app custom-domain route declared in $WRANGLER_TOML."
  run wrangler deploy
fi

# -------------------------------------------------------------------- verify
log "[6/7] Verify deployment"
if [ "$DRY_RUN" -eq 1 ]; then
  info "[dry-run] would poll $HEALTH_URL until HTTP 200 (up to ${HEALTH_TIMEOUT_SECONDS}s)."
elif [ "$NO_DEPLOY" -eq 1 ]; then
  info "--no-deploy given: skipping health check."
else
  http_status() {
    if command -v curl >/dev/null 2>&1; then
      curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$HEALTH_URL" || true
    else
      node -e '
        fetch(process.argv[1]).then((r) => console.log(r.status)).catch(() => console.log("000"));
      ' "$HEALTH_URL"
    fi
  }
  DEADLINE=$(( $(date +%s) + HEALTH_TIMEOUT_SECONDS ))
  ATTEMPT=0
  while :; do
    ATTEMPT=$((ATTEMPT + 1))
    CODE="$(http_status)"
    if [ "$CODE" = "200" ]; then
      info "health check OK: GET $HEALTH_URL -> 200 (attempt $ATTEMPT)"
      break
    fi
    if [ "$(date +%s)" -ge "$DEADLINE" ]; then
      die "health check failed: GET $HEALTH_URL did not return 200 within ${HEALTH_TIMEOUT_SECONDS}s (last status: ${CODE:-none}). The Worker may still be propagating; check \`wrangler tail\` / the Cloudflare dashboard, then re-run this script."
    fi
    info "GET $HEALTH_URL -> ${CODE:-no response}; retrying in ${HEALTH_INTERVAL_SECONDS}s..."
    sleep "$HEALTH_INTERVAL_SECONDS"
  done
fi

# ------------------------------------------------------------------- secrets
log "[7/7] Worker secrets (check only — this script never sets secret values)"
if [ "$DRY_RUN" -eq 1 ]; then
  for SECRET_NAME in "${EXPECTED_OPTIONAL_SECRETS[@]}"; do
    info "[dry-run] would check \`wrangler secret list\` for optional secret $SECRET_NAME; if missing, would warn with: wrangler secret put $SECRET_NAME"
  done
else
  SECRET_LIST_OUT=""
  if SECRET_LIST_OUT="$(wrangler secret list 2>&1)"; then
    PRESENT_SECRETS="$(printf '%s' "$SECRET_LIST_OUT" | grep -oE '"name"[[:space:]]*:[[:space:]]*"[^"]+"' | sed -E 's/.*"([^"]+)"$/\1/' || true)"
    for SECRET_NAME in "${EXPECTED_OPTIONAL_SECRETS[@]}"; do
      if printf '%s\n' "$PRESENT_SECRETS" | grep -qx "$SECRET_NAME"; then
        info "optional secret $SECRET_NAME is set."
      else
        warn "optional secret $SECRET_NAME is not set. The app runs without it (search falls back to cache + Open Food Facts). To set it: wrangler secret put $SECRET_NAME"
      fi
    done
  else
    warn "could not list Worker secrets (the Worker may not be deployed yet). Skipping the secrets check; re-run after a deploy to check."
  fi
fi

# ------------------------------------------------------------------- summary
log "Setup complete"
if [ "$DRY_RUN" -eq 1 ]; then
  info "dry run only: nothing was created, changed, or deployed."
else
  [ -n "$DB_ID" ] && info "D1 database '$DB_NAME': $DB_ID"
  [ -n "$KV_ID" ] && info "KV namespace '$KV_NAME': $KV_ID"
  info "migrations: applied (or already up to date)."
  if [ "$NO_DEPLOY" -eq 1 ]; then
    info "deploy: skipped (--no-deploy). Health check skipped."
  else
    info "deploy: Worker live at $HEALTH_URL (health check passed)."
  fi
  if [ "$TOML_CHANGED" -eq 1 ]; then
    warn "$WRANGLER_TOML was updated with a real resource id (database_id and/or KV namespace id). Commit that change — the ongoing Deploy workflow reads the ids from the committed file."
  fi
fi
