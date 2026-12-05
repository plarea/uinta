# Toolbox infrastructure: the Cloudflare resources the Worker binds to.
#
# Terraform owns RESOURCE CREATION only. Wrangler owns the Worker code
# deploys and the D1 schema migrations; the deploy workflow renders
# wrangler.toml from this config's outputs (see wrangler.toml.template)
# so the Worker always binds to the ids Terraform reports.
#
# Production status (verified in the Cloudflare dashboard 2026-12-04):
# the D1 database already exists (created 2026-12-03) and is brought
# under Terraform by one-time import — it must never be recreated.
# (The account and database ids are deliberately not recorded here:
# the account id is never committed — see var.account_id below — and
# the import script resolves the database by name.) The KV namespace
# does NOT exist yet (the Dec 4 Setup run died before creating it), so
# the first apply creates it; the import
# script skips KV when it is absent and imports it if it is ever found
# outside state. scripts/terraform-import.sh runs in the deploy
# workflow before every apply and is a no-op once state is settled.
#
# Authentication: the Cloudflare provider reads CLOUDFLARE_API_TOKEN
# from the environment natively. The account is supplied explicitly via
# var.account_id (CI sets TF_VAR_account_id from the
# CLOUDFLARE_ACCOUNT_ID secret).

variable "account_id" {
  description = "Cloudflare account ID that owns the Toolbox resources. Supplied via TF_VAR_account_id; never committed."
  type        = string
}

provider "cloudflare" {
  # api_token comes from the CLOUDFLARE_API_TOKEN environment variable.
}

resource "cloudflare_d1_database" "toolbox" {
  account_id = var.account_id
  name       = "toolbox"

  # H4a (#42): the production database must never be destroyed by an
  # unattended apply. A rename or a provider change that would force
  # replacement now fails the plan instead of recreating the database.
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_workers_kv_namespace" "oauth" {
  account_id = var.account_id
  title      = "toolbox-oauth"

  lifecycle {
    prevent_destroy = true
  }
}

# Staging (issue #23): a fully isolated second deployment of the same
# Worker — its own D1 database and its own OAuth KV namespace, so no
# production data or grants are ever touched by the staging lane.
# Unlike the production pair above, these did not exist before
# Terraform, so there is nothing to adopt: the import script skips
# them when absent and the first apply creates them.
resource "cloudflare_d1_database" "toolbox_staging" {
  account_id = var.account_id
  name       = "toolbox-staging"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_workers_kv_namespace" "oauth_staging" {
  account_id = var.account_id
  title      = "toolbox-oauth-staging"

  lifecycle {
    prevent_destroy = true
  }
}

output "d1_database_id" {
  description = "Id of the toolbox D1 database; rendered into wrangler.toml as the DB binding's database_id."
  value       = cloudflare_d1_database.toolbox.id
}

output "kv_namespace_id" {
  description = "Id of the toolbox-oauth KV namespace; rendered into wrangler.toml as the OAUTH_KV binding's id."
  value       = cloudflare_workers_kv_namespace.oauth.id
}

output "staging_d1_database_id" {
  description = "Id of the toolbox-staging D1 database; rendered into the staging wrangler config as the DB binding's database_id."
  value       = cloudflare_d1_database.toolbox_staging.id
}

output "staging_kv_namespace_id" {
  description = "Id of the toolbox-oauth-staging KV namespace; rendered into the staging wrangler config as the OAUTH_KV binding's id."
  value       = cloudflare_workers_kv_namespace.oauth_staging.id
}
