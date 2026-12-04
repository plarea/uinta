#!/usr/bin/env bash
# terraform-import.sh — one-time import of the pre-existing production
# resources into Terraform state.
#
# The D1 database `toolbox` and the KV namespace `toolbox-oauth` were
# created before Terraform managed this project's infrastructure (by the
# retired scripts/setup-infra.sh). Terraform must adopt them, never
# recreate them: recreating the D1 database would orphan all production
# data, and recreating the KV namespace would invalidate every live
# OAuth grant.
#
# This script is idempotent and safe to run before every
# `terraform apply` (the deploy workflow does exactly that):
#   - a resource already in state is skipped;
#   - a resource missing from state is looked up by name/title via
#     wrangler and imported;
#   - a resource that cannot be found at all is a hard failure with
#     guidance, because applying without it would try to CREATE a
#     duplicate and either fail or, worse, succeed.
#
# Prerequisites: terraform init has already run (state is readable),
# and CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID are in the
# environment (wrangler and the provider both read them).
set -euo pipefail

cd "$(dirname "$0")/../infra"

fail() {
  echo "terraform-import: ERROR: $*" >&2
  exit 1
}

# Extract one field of the first JSON object in a wrangler list whose
# name/title field equals $2. Args: <json> <match-value> <match-field> <id-field>
json_id() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const start = s.indexOf("["), end = s.lastIndexOf("]");
      if (start < 0 || end < start) process.exit(1);
      let arr;
      try { arr = JSON.parse(s.slice(start, end + 1)); } catch { process.exit(1); }
      const item = arr.find((x) => x && x[process.argv[2]] === process.argv[1]);
      if (!item || !item[process.argv[3]]) process.exit(1);
      console.log(item[process.argv[3]]);
    });
  ' "$2" "$3" "$4" <<<"$1"
}

ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-}"
[ -n "$ACCOUNT_ID" ] || fail "CLOUDFLARE_ACCOUNT_ID is not set; the import addresses need it (they are account-scoped)."

# ------------------------------------------------------------- D1 toolbox
if terraform state show cloudflare_d1_database.toolbox >/dev/null 2>&1; then
  echo "terraform-import: cloudflare_d1_database.toolbox already in state; skipping."
else
  D1_JSON="$(npx --yes wrangler d1 list --json)" \
    || fail "wrangler d1 list failed; cannot resolve the toolbox database id."
  DB_ID="$(json_id "$D1_JSON" "toolbox" "name" "uuid" || true)"
  [ -n "${DB_ID:-}" ] || DB_ID="$(json_id "$D1_JSON" "toolbox" "name" "id" || true)"
  [ -n "${DB_ID:-}" ] || fail "no D1 database named 'toolbox' found in this account. Terraform must adopt the existing database, not create a new one. If it genuinely does not exist yet, create it once (npx wrangler d1 create toolbox) and re-run; otherwise check CLOUDFLARE_ACCOUNT_ID points at the account that owns it."
  echo "terraform-import: importing D1 database 'toolbox' ($DB_ID)..."
  terraform import "cloudflare_d1_database.toolbox" "$ACCOUNT_ID/$DB_ID"
fi

# ------------------------------------------------- KV namespace toolbox-oauth
if terraform state show cloudflare_workers_kv_namespace.oauth >/dev/null 2>&1; then
  echo "terraform-import: cloudflare_workers_kv_namespace.oauth already in state; skipping."
else
  KV_JSON="$(npx --yes wrangler kv namespace list)" \
    || fail "wrangler kv namespace list failed; cannot resolve the toolbox-oauth namespace id."
  KV_ID="$(json_id "$KV_JSON" "toolbox-oauth" "title" "id" || true)"
  [ -n "${KV_ID:-}" ] || fail "no KV namespace titled 'toolbox-oauth' found in this account. Terraform must adopt the existing namespace, not create a new one (a new namespace would invalidate every live OAuth grant). If it genuinely does not exist yet, create it once (npx wrangler kv namespace create toolbox-oauth) and re-run; otherwise check CLOUDFLARE_ACCOUNT_ID points at the account that owns it."
  echo "terraform-import: importing KV namespace 'toolbox-oauth' ($KV_ID)..."
  terraform import "cloudflare_workers_kv_namespace.oauth" "$ACCOUNT_ID/$KV_ID"
fi

echo "terraform-import: done."
