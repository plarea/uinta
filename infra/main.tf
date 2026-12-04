# Toolbox infrastructure: the Cloudflare resources the Worker binds to.
#
# Terraform owns RESOURCE CREATION only. Wrangler owns the Worker code
# deploys and the D1 schema migrations; the deploy workflow renders
# wrangler.toml from this config's outputs (see wrangler.toml.template)
# so the Worker always binds to the ids Terraform reports.
#
# The two resources below already exist in production. They were brought
# under Terraform by one-time import (scripts/terraform-import.sh, run
# by the deploy workflow before every apply; a no-op once state has
# them) — they must never be recreated.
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
}

resource "cloudflare_workers_kv_namespace" "oauth" {
  account_id = var.account_id
  title      = "toolbox-oauth"
}

output "d1_database_id" {
  description = "Id of the toolbox D1 database; rendered into wrangler.toml as the DB binding's database_id."
  value       = cloudflare_d1_database.toolbox.id
}

output "kv_namespace_id" {
  description = "Id of the toolbox-oauth KV namespace; rendered into wrangler.toml as the OAUTH_KV binding's id."
  value       = cloudflare_workers_kv_namespace.oauth.id
}
