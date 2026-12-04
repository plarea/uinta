#!/usr/bin/env bash
# terraform-import.sh — one-time import of the pre-existing production
# resources into Terraform state.
#
# The D1 database `toolbox` was created before Terraform managed this
# project's infrastructure (by the retired scripts/setup-infra.sh).
# Terraform must adopt it, never recreate it: recreating it would
# orphan all production data. The KV namespace `toolbox-oauth` does not
# exist yet (verified 2026-12-04 — the Dec 4 Setup run died before
# creating it), so for KV this script imports only when a namespace IS
# found; once it exists and holds OAuth grants, recreating it would
# invalidate them all, which is why the import path stays.
#
# This script is idempotent and safe to run before every
# `terraform apply` (the deploy workflow does exactly that):
#   - a resource already in state is skipped;
#   - a resource missing from state is looked up by name/title via
#     wrangler and imported;
#   - the D1 database MUST exist (verified in production 2026-12-04,
#     id f5643ead-b0e4-4af2-a78f-1f63daaae2fa): if it cannot be found
#     that is a hard failure, because applying without it would try
#     to CREATE a duplicate and orphan all production data;
#   - the KV namespace legitimately may NOT exist yet (verified
#     2026-12-04: the Dec 4 Setup run died before creating it), so a
#     missing namespace is NOT an error: the import is skipped and the
#     first `terraform apply` creates it. Once it exists (created by
#     Terraform or by hand), this script imports it like the database
#     if it is ever missing from state — recreating it after it holds
#     live OAuth grants would invalidate them all.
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
  # A failed LIST call is not fatal here. The namespace is not in
  # state and may simply not exist yet (the expected first-run case),
  # in which case there is nothing to adopt and the apply that follows
  # creates it. If the failure is real (for example the API token
  # lacks Workers KV Storage permission), the apply's own provider
  # call fails with that error in full view, which is the right place
  # for it. Warn loudly and continue; never let the adoption check
  # block creation of a resource that does not exist yet.
  KV_ERR="$(mktemp)"
  if ! KV_JSON="$(npx --yes wrangler kv namespace list 2>"$KV_ERR")"; then
    echo "terraform-import: WARNING: wrangler kv namespace list failed; skipping the KV import check. If a 'toolbox-oauth' namespace already exists outside Terraform, this run will NOT adopt it. Wrangler output follows." >&2
    tail -n 8 "$KV_ERR" >&2 || true
    KV_JSON=""
  fi
  rm -f "$KV_ERR"
  KV_ID="$(json_id "$KV_JSON" "toolbox-oauth" "title" "id" || true)"
  if [ -z "${KV_ID:-}" ]; then
    # Expected on the very first run (verified 2026-12-04: the
    # namespace was never created). Not an error — there is nothing
    # to adopt, and the apply that follows this script creates it.
    echo "terraform-import: no KV namespace titled 'toolbox-oauth' exists yet; skipping import. The terraform apply that follows will create it."
  else
    echo "terraform-import: importing KV namespace 'toolbox-oauth' ($KV_ID)..."
    terraform import "cloudflare_workers_kv_namespace.oauth" "$ACCOUNT_ID/$KV_ID"
  fi
fi

# ------------------------------------- Staging (issue #23): toolbox-staging
# The staging resources are Terraform-native (they never existed
# outside it), so there is nothing that MUST be adopted: when a
# resource is missing from state AND missing from the account, the
# import is skipped and the apply creates it. The lookups below only
# adopt a resource that somehow already exists outside state (created
# by hand, or state was lost) — recreating a D1 database or KV
# namespace that already holds data would orphan it, staging or not.
if terraform state show cloudflare_d1_database.toolbox_staging >/dev/null 2>&1; then
  echo "terraform-import: cloudflare_d1_database.toolbox_staging already in state; skipping."
else
  D1_JSON="$(npx --yes wrangler d1 list --json)" \
    || fail "wrangler d1 list failed; cannot check for a pre-existing staging database."
  STAGING_DB_ID="$(json_id "$D1_JSON" "toolbox-staging" "name" "uuid" || true)"
  [ -n "${STAGING_DB_ID:-}" ] || STAGING_DB_ID="$(json_id "$D1_JSON" "toolbox-staging" "name" "id" || true)"
  if [ -z "${STAGING_DB_ID:-}" ]; then
    echo "terraform-import: no D1 database named 'toolbox-staging' exists yet; skipping import. The terraform apply that follows will create it."
  else
    echo "terraform-import: importing D1 database 'toolbox-staging' ($STAGING_DB_ID)..."
    terraform import "cloudflare_d1_database.toolbox_staging" "$ACCOUNT_ID/$STAGING_DB_ID"
  fi
fi

# --------------------------------- Staging KV namespace toolbox-oauth-staging
if terraform state show cloudflare_workers_kv_namespace.oauth_staging >/dev/null 2>&1; then
  echo "terraform-import: cloudflare_workers_kv_namespace.oauth_staging already in state; skipping."
else
  KV_ERR="$(mktemp)"
  if ! KV_JSON="$(npx --yes wrangler kv namespace list 2>"$KV_ERR")"; then
    echo "terraform-import: WARNING: wrangler kv namespace list failed; skipping the staging KV import check. If a 'toolbox-oauth-staging' namespace already exists outside Terraform, this run will NOT adopt it. Wrangler output follows." >&2
    tail -n 8 "$KV_ERR" >&2 || true
    KV_JSON=""
  fi
  rm -f "$KV_ERR"
  STAGING_KV_ID="$(json_id "$KV_JSON" "toolbox-oauth-staging" "title" "id" || true)"
  if [ -z "${STAGING_KV_ID:-}" ]; then
    echo "terraform-import: no KV namespace titled 'toolbox-oauth-staging' exists yet; skipping import. The terraform apply that follows will create it."
  else
    echo "terraform-import: importing KV namespace 'toolbox-oauth-staging' ($STAGING_KV_ID)..."
    terraform import "cloudflare_workers_kv_namespace.oauth_staging" "$ACCOUNT_ID/$STAGING_KV_ID"
  fi
fi

echo "terraform-import: done."
