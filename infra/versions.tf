# Terraform + provider version pins for the Toolbox infrastructure.
#
# required_version >= 1.10 is load-bearing: the shared R2 state backend
# (backend.tf) uses S3-native state locking (`use_lockfile`), which the
# S3 backend only supports from Terraform 1.10 onward.
terraform {
  required_version = ">= 1.10"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}
