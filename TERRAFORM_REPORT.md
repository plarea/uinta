# Terraform adoption — report

Date: 2026-12-04. Branch: `terraform-infra` (from `main` @ 69d64bc).
PR: see the branch's pull request on github.com/plarea/uinta —
**do not merge until the bootstrap below is done.**

## What changed and why

The hand-rolled infrastructure machinery (setup script rewriting
`wrangler.toml` in place, a separate Setup workflow, and two
resolve-by-sed steps in the Deploy workflow) is replaced by Terraform
for resource creation plus a single ordered deploy pipeline. The
immediate trigger was the 2026-12-04 Setup failure in the
ID-replacement machinery; the structural fix is to stop patching ids
around and let Terraform state be the one source of truth for them.

## Files changed

Added:

- `infra/versions.tf` — Terraform `>= 1.10` (required for S3
  `use_lockfile`), `cloudflare/cloudflare` provider pinned `~> 5.0`.
- `infra/backend.tf` — S3 backend against the shared account-level R2
  bucket `terraform-state`, key `uinta/terraform.tfstate`, partial
  backend configuration (no endpoint, no credentials committed).
- `infra/main.tf` — `cloudflare_d1_database.toolbox` (name `toolbox`),
  `cloudflare_workers_kv_namespace.oauth` (title `toolbox-oauth`),
  outputs `d1_database_id` / `kv_namespace_id`. Provider auth from the
  `CLOUDFLARE_API_TOKEN` env var; account via `TF_VAR_account_id`.
- `scripts/terraform-import.sh` — idempotent import-once adoption of
  the two pre-existing production resources.
- `wrangler.toml.template` — the committed `wrangler.toml` with
  `${D1_DATABASE_ID}` / `${KV_NAMESPACE_ID}` in place of the
  placeholder ids; CI renders the real file from it.
- `.github/workflows/terraform-plan.yml` — credential-free PR checks
  for `infra/**` (`fmt -check`, `init -backend=false`, `validate`).

Changed:

- `.github/workflows/deploy.yml` — rewritten as one pipeline:
  verify → changes (paths filter) → infra (Terraform, gated) →
  deploy (render, migrate, deploy, health check), with the
  `deploy-production` concurrency group kept.
- `docs/infrastructure.md` — rewritten for the Terraform model
  (boundary, shared state bucket, import-once, bootstrap).
- `README.md` — CI/CD section, secrets table, layout, one-time setup.
- `package.json` — removed the `setup:infra` script.
- `.gitignore` — Terraform local state/cache and `backend.hcl`.

Deleted:

- `.github/workflows/setup.yml`
- `scripts/setup-infra.sh`

Deliberately untouched: all of `src/`, `tests/`, `migrations/`, and
the committed `wrangler.toml` (kept as-is for local dev; its header
comments still mention the retired setup script — the docs carry the
current truth, and `wrangler.toml.template` must stay byte-identical
to it except for the two id lines).

## Design decisions

- **Shared state bucket, per-project keys.** One R2 bucket
  (`terraform-state`) per Cloudflare account serves every project;
  each project uses its own state key (`uinta/terraform.tfstate`).
  Tyler's other projects adopt Terraform later by reusing the bucket
  and its credentials with a new key — the bootstrap is paid once.
- **Partial backend configuration.** The committed `backend.tf`
  declares bucket, key, region `auto`, `use_path_style`, and the five
  R2-required `skip_*` flags, plus `use_lockfile = true` (S3-native
  locking; R2 supports the conditional write it needs). The endpoint
  contains the account id and the keys are credentials, so both are
  supplied at init time: CI generates an endpoint-only `backend.hcl`
  from the `CLOUDFLARE_ACCOUNT_ID` secret and passes the R2 key pair
  as `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, which the S3
  backend reads natively.
- **Import, never recreate.** The D1 database holds all production
  data and the KV namespace holds live OAuth grants; both are adopted
  via `scripts/terraform-import.sh`, which resolves ids by name/title
  through wrangler and imports only what state lacks. It fails loudly
  if a resource cannot be found, so an apply can never silently plan
  a duplicate create.
- **Skipped infra must not block deploy; failed infra must.** The
  deploy job `needs` verify, changes, and infra, and runs under
  `always()` with explicit result checks: verify success, changes
  success, and infra `success` **or** `skipped`. When infra ran, the
  deploy job consumes its job outputs; when infra was skipped, the
  deploy job reads the ids from state with a read-only init. Caveat:
  the first pipeline run after bootstrap must be one that triggers
  the infra job (merging this PR does), otherwise state is still
  empty when a code-only deploy tries to read outputs from it.
- **Terraform plan checks need no credentials.** The PR workflow uses
  `init -backend=false`, so it validates config and formatting without
  secrets or state access and is safe for any PR.
- **Pinned Terraform 1.10.5 in CI** (setup-terraform), satisfying the
  `>= 1.10` lockfile requirement without floating to an untested
  major/minor.
- **Boundary kept explicit**: Terraform owns resource creation;
  wrangler owns code deploys and D1 migrations; Cloudflare-managed
  email DNS is never in Terraform.

## Validation (no Terraform binary on this VM, by instruction)

- Workflow YAML parsed with a YAML loader: `deploy.yml`,
  `terraform-plan.yml`, and `ci.yml` all parse; job graph, `needs`,
  gating expression, job outputs, and the concurrency group verified
  structurally from the parsed document.
- `bash -n scripts/terraform-import.sh` — syntax OK.
- Template render simulated: substituting the two placeholders into
  `wrangler.toml.template` yields exactly the current `wrangler.toml`
  shape with the two id lines replaced; no placeholder text remains.
  (The CI step uses `envsubst`, standard on GitHub's ubuntu runners.)
- HCL reviewed by inspection for `terraform fmt` conformance
  (alignment, indentation) before pushing.
- **Post-push update**: PR #9's `terraform-plan` workflow ran the
  first real Terraform validation — `terraform fmt -check`,
  `init -backend=false`, and `terraform validate` all **passed**
  (job `terraform-checks`, ~10s), as did both CI `test` jobs.
- `npm test` — **73/73 pass**, unchanged.
- `package.json` re-parsed after the script removal — valid JSON.

## Bootstrap checklist (verbatim, also in docs/infrastructure.md)

> ## One-time bootstrap (Tyler, before the first Terraform deploy)
>
> The pipeline cannot run until the shared state backend exists and CI
> can authenticate to it. This is a one-time, account-level setup; every
> future project reuses it.
>
> 1. **Create the R2 bucket `terraform-state`.** Either
>    `npx wrangler r2 bucket create terraform-state` with a token that
>    has R2 edit permission, or in the Cloudflare dashboard under
>    **R2** → **Create bucket**, named exactly `terraform-state`.
> 2. **Create a bucket-scoped R2 API token.** Cloudflare dashboard →
>    **R2** → **Manage API tokens** → **Create API token**, with
>    **Object Read & Write** permission scoped to the `terraform-state`
>    bucket only. Note the **Access Key ID** and **Secret Access Key**
>    it shows — the secret is shown once.
> 3. **Add the plarea ORG secrets** (organization level, so every
>    project repo can use them; GitHub → plarea → Settings → Secrets and
>    variables → Actions):
>    - `TF_STATE_R2_ACCESS_KEY_ID` — the token's Access Key ID
>    - `TF_STATE_R2_SECRET_ACCESS_KEY` — the token's Secret Access Key
> 4. **Confirm the existing `CLOUDFLARE_API_TOKEN` covers D1 + Workers
>    KV.** It already deploys both today (the old pipeline resolved and
>    used them), so no change is expected — the token needs Workers
>    Scripts, D1, and Workers KV Storage edit permissions on the
>    account, which the Terraform provider uses through the same token.
>
> Until steps 1–3 are done, do not merge the Terraform PR: the Deploy
> workflow's infra job cannot init without the backend secrets.
