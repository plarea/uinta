#!/usr/bin/env bash
# bundle-check.sh — build the deployed Worker bundle without deploying
# (issue #57, A2).
#
# Tests import src/index.js (the app without the OAuth wrapper) and the
# OAuth tests stub `cloudflare:workers`; until this check existed,
# nothing bundled the real entry point, src/worker.js, the way wrangler
# does — a bundling, import-resolution or wrangler-config error only
# surfaced in the deploy job, after merge. This script renders both
# wrangler templates with placeholder ids (the same render the deploy
# pipeline performs, scripts/render-wrangler.mjs) and runs
# `wrangler deploy --dry-run` against each, so the full bundle +
# config validation runs on every PR.
#
# Wrangler is pinned to the exact version the deploy pipeline's
# wrangler-action v3 line installs (3.114.17); bump it deliberately.
# Set WRANGLER=/path/to/wrangler to use a local binary instead of npx.
#
# The rendered configs and bundle output are temporary and removed on
# exit; the committed wrangler.toml is never touched.
set -euo pipefail
cd "$(dirname "$0")/.."

WRANGLER_VERSION="3.114.17"
if [ -n "${WRANGLER:-}" ]; then
  WRANGLER_CMD=("$WRANGLER")
else
  WRANGLER_CMD=(npx --yes "wrangler@${WRANGLER_VERSION}")
fi

# Format-valid placeholder ids: the render script rejects empty values
# and wrangler validates the UUID shape; nothing here talks to the API.
PLACEHOLDER_UUID="00000000-0000-4000-8000-000000000000"

PROD_CFG="wrangler.bundle-check.production.toml"
STAGING_CFG="wrangler.bundle-check.staging.toml"
OUT_DIR="dist/bundle-check"
cleanup() { rm -f "$PROD_CFG" "$STAGING_CFG"; rm -rf "$OUT_DIR"; }
trap cleanup EXIT

node scripts/render-wrangler.mjs wrangler.toml.template "$PROD_CFG" \
  "D1_DATABASE_ID=$PLACEHOLDER_UUID" \
  "KV_NAMESPACE_ID=$PLACEHOLDER_UUID" \
  --forbid=TEST_OUTBOX
node scripts/render-wrangler.mjs wrangler.staging.toml.template "$STAGING_CFG" \
  "STAGING_D1_DATABASE_ID=$PLACEHOLDER_UUID" \
  "STAGING_KV_NAMESPACE_ID=$PLACEHOLDER_UUID"

echo "== bundle check: production template =="
"${WRANGLER_CMD[@]}" deploy --dry-run --config "$PROD_CFG" --outdir "$OUT_DIR/production"
echo "== bundle check: staging template =="
"${WRANGLER_CMD[@]}" deploy --dry-run --config "$STAGING_CFG" --outdir "$OUT_DIR/staging"
echo "bundle check: both templates bundle cleanly"
