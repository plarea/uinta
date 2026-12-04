# Infrastructure

Toolbox runs on Cloudflare. Its resources are managed with
**Terraform** (`infra/`), replacing the hand-rolled setup script and
the deploy-time ID patching that preceded it.

## The boundary

- **Terraform owns resource creation** — the D1 database and the KV
  namespace below, and any future Cloudflare resources, are declared
  in `infra/` and created/adopted by `terraform apply`.
- **Wrangler owns code** — Worker deploys and D1 schema migrations
  stay with wrangler. Terraform never manages the Worker script.
- **Cloudflare-managed DNS is never in Terraform** — in particular the
  Email Sending records for `txe.app` (MX/SPF/DKIM/DMARC on the
  `cf-bounce` subdomain) are created and locked by Cloudflare's own
  onboarding and must not be imported or declared.

## Resources

| Resource | What it is |
| --- | --- |
| Worker `toolbox` | One Cloudflare Worker (entry `src/worker.js`: the app in `src/app.js` wrapped with the OAuth provider in `src/oauth.js`) serving REST (`/api/v1/...`), MCP (`POST /mcp`), `GET /health`, magic-link auth (`POST /auth/magic-link`, `GET` + `POST /auth/verify`), the account pages (`/connect`, `/tools`), and OAuth 2.1 (`/oauth/*`, `/.well-known/*`). Deployed by wrangler from the rendered `wrangler.toml` (see below). |
| D1 database `toolbox` | One D1 database for the whole suite, bound to the Worker as `DB`. Terraform resource `cloudflare_d1_database.toolbox`. Exists in production (id `f5643ead-b0e4-4af2-a78f-1f63daaae2fa`, created 2026-12-03; verified in the dashboard 2026-12-04) and is adopted by import. Tables are prefixed per module (`core_`, `cal_`, `task_`, `exp_`, `maint_`). Schema lives in `migrations/` and is applied with `wrangler d1 migrations apply toolbox --remote` — migrations are wrangler's job, not Terraform's. |
| KV namespace `toolbox-oauth` | OAuth grant/token storage for `@cloudflare/workers-oauth-provider`, bound to the Worker as `OAUTH_KV`. Terraform resource `cloudflare_workers_kv_namespace.oauth`. Does **not** exist yet (verified 2026-12-04: the failed Dec 4 Setup run died before creating it) — the first `terraform apply` creates it. |
| Terraform state bucket `terraform-state` (R2) | Shared, account-level — see "State" below. Not project infrastructure; created once by hand (bootstrap below). |
| Custom domain route `toolbox.txe.app` | Declared in `wrangler.toml` as a `custom_domain` route; `wrangler deploy` creates/updates the Worker and the route (including its DNS) together. |
| Worker secret `USDA_API_KEY` (optional) | Enables USDA FoodData Central in `search_food`. Without it, search falls back to the foods cache + Open Food Facts. Set with `wrangler secret put USDA_API_KEY` — never committed, never managed by Terraform. |
| Email Sending binding `EMAIL` | Cloudflare Email Sending, bound in `wrangler.toml` as `env.EMAIL`. Used for exactly one thing: magic-link sign-in email from `auth@txe.app` (see `docs/tenancy-and-auth.md`). Requires the one-time domain onboarding below. Without the binding (local dev), the app logs sign-in links to the console instead. |

`calorie.txe.app` is a separate, pre-existing service. Nothing here
creates, modifies, or deletes it; Toolbox deploys in parallel on its
own domain.

## State: one bucket for every project

Terraform state lives in a single R2 bucket named **`terraform-state`**
in the Cloudflare account, shared by every project that adopts
Terraform — set up once, reused forever. Each project keeps its own
state object in the bucket under its own key; this project's key is
**`uinta/terraform.tfstate`** (see `infra/backend.tf`). A future
project (Pineapple, or anything else in this account) reuses the same
bucket and the same R2 credentials and just picks a new key, e.g.
`pineapple/terraform.tfstate`.

Mechanics:

- The backend is Terraform's S3 backend pointed at R2's S3 endpoint,
  with S3-native locking (`use_lockfile`, needs Terraform >= 1.10) —
  no lock table required.
- `infra/backend.tf` uses **partial backend configuration**: the
  committed block declares the bucket, key, and R2 compatibility flags
  only. The endpoint and credentials are never committed. CI generates
  an endpoint-only `backend.hcl` from the `CLOUDFLARE_ACCOUNT_ID`
  secret and passes the R2 keys via the `AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY` environment variables, which the S3 backend
  reads natively.
- Locally, create the same file by hand (gitignored) and run
  `terraform init -backend-config=backend.hcl`:

  ```hcl
  # infra/backend.hcl — never commit this file
  endpoints = {
    s3 = "https://361062ddedd5f7e00c273012223fbb91.r2.cloudflarestorage.com"
  }
  access_key = "<R2 access key id for the terraform-state bucket>"
  secret_key = "<R2 secret access key for the terraform-state bucket>"
  ```

## Import-once: adopting the existing resources

The D1 database predates Terraform (created by the retired setup
script). It is **adopted, never recreated**: recreating it would
orphan all production data. The KV namespace is the opposite case —
it does not exist yet, so there is nothing to adopt and the first
apply simply creates it.

`scripts/terraform-import.sh` handles both, idempotently, before
every apply in the Deploy workflow:

- It checks `terraform state show` for each resource; anything already
  in state is skipped.
- **D1**: if missing from state, it resolves the id by name via
  `wrangler d1 list --json` and imports it. The expected import target
  is `f5643ead-b0e4-4af2-a78f-1f63daaae2fa` (verified in production
  2026-12-04). If no database named `toolbox` can be found at all, the
  script **fails loudly** — the database provably exists, so absence
  means wrong account or broken credentials, and letting an apply
  proceed would try to create a duplicate.
- **KV**: if missing from state, it looks the namespace up by title
  via `wrangler kv namespace list`. If one is found, it is imported
  (the path that protects live OAuth grants if the namespace is ever
  created outside Terraform). If none is found, the import is
  **skipped with a clear message** — that is the expected initial
  state, and the apply that follows creates the namespace.

## How `wrangler.toml` gets its ids

The committed `wrangler.toml` keeps placeholder ids
(`REPLACE_WITH_REAL_D1_DATABASE_ID`, `REPLACE_WITH_REAL_KV_NAMESPACE_ID`)
and is used **only for local dev** — wrangler's local emulation
tolerates placeholder ids. CI never deploys with it.

`wrangler.toml.template` is the same file with `${D1_DATABASE_ID}` and
`${KV_NAMESPACE_ID}` placeholders. The Deploy workflow renders the
runner's `wrangler.toml` from the template using `terraform output`
values, then migrates and deploys with the rendered file. Resource ids
therefore flow from exactly one source of truth: Terraform state.

## The pipeline

One workflow, `.github/workflows/deploy.yml`, with ordered jobs:

1. **verify** — `npm ci` + `npm test`.
2. **infra** — only when `infra/**`, `wrangler.toml.template`,
   `migrations/**`, `scripts/terraform-import.sh`, or the workflow
   itself changed (always on manual dispatch): setup-terraform,
   init against the R2 backend, `scripts/terraform-import.sh`,
   `terraform apply -auto-approve`.
3. **deploy** — needs infra **success or skipped**: when infra ran it
   consumes that job's outputs; when infra was skipped it reads the
   ids from state with a read-only init. Then: render `wrangler.toml`,
   apply D1 migrations, `wrangler deploy`, health-check
   `https://toolbox.txe.app/health`. A **failed** infra job blocks the
   deploy; a skipped one does not.

All jobs share the `deploy-production` concurrency group, so pipelines
never overlap. Separately, `.github/workflows/terraform-plan.yml` runs
credential-free checks on PRs touching `infra/**`
(`terraform fmt -check`, `init -backend=false`, `terraform validate`)
— no secrets, no state access.

## One-time bootstrap (Tyler, before the first Terraform deploy)

The pipeline cannot run until the shared state backend exists and CI
can authenticate to it. This is a one-time, account-level setup; every
future project reuses it.

1. **Create the R2 bucket `terraform-state`.** Either
   `npx wrangler r2 bucket create terraform-state` with a token that
   has R2 edit permission, or in the Cloudflare dashboard under
   **R2** → **Create bucket**, named exactly `terraform-state`.
2. **Create a bucket-scoped R2 API token.** Cloudflare dashboard →
   **R2** → **Manage API tokens** → **Create API token**, with
   **Object Read & Write** permission scoped to the `terraform-state`
   bucket only. Note the **Access Key ID** and **Secret Access Key**
   it shows — the secret is shown once.
3. **Add the plarea ORG secrets** (organization level, so every
   project repo can use them; GitHub → plarea → Settings → Secrets and
   variables → Actions):
   - `TF_STATE_R2_ACCESS_KEY_ID` — the token's Access Key ID
   - `TF_STATE_R2_SECRET_ACCESS_KEY` — the token's Secret Access Key
4. **Confirm the existing `CLOUDFLARE_API_TOKEN` covers D1 + Workers
   KV.** It already deploys both today (the old pipeline resolved and
   used them), so no change is expected — the token needs Workers
   Scripts, D1, and Workers KV Storage edit permissions on the
   account, which the Terraform provider uses through the same token.

Until steps 1–3 are done, do not merge the Terraform PR: the Deploy
workflow's infra job cannot init without the backend secrets.

## One-time dashboard step: Email Sending domain onboarding

Magic-link sign-in email needs the `txe.app` domain onboarded with
Cloudflare Email Sending. This stays a manual dashboard step —
Terraform does not manage it or its DNS records:

1. Cloudflare dashboard → **Compute** > **Email Service** >
   **Email Sending** → **Onboard Domain** → choose `txe.app`.
2. Cloudflare adds the DNS records it needs (MX on the `cf-bounce`
   subdomain, SPF, DKIM, and a DMARC record). Sending from
   `auth@txe.app` works once they propagate.
3. Note the plan limits: on Workers Free, Email Sending can only send
   to verified destination addresses (enough to test sign-in to your
   own inbox); sending to arbitrary user addresses requires Workers
   Paid (3,000 emails/month included, then $0.35 per 1,000), which the
   rest of the stack already assumes.

(This onboarding was completed on 2026-12-03; it is documented here so
a from-scratch rebuild knows it exists.)

## Running Terraform by hand

```sh
cd infra
# backend.hcl as described under "State" above; plus:
export CLOUDFLARE_API_TOKEN=...        # provider auth
export TF_VAR_account_id=...           # = CLOUDFLARE_ACCOUNT_ID
terraform init -backend-config=backend.hcl
../scripts/terraform-import.sh         # no-op once adopted
terraform plan
terraform apply
```

## What Terraform does NOT do

- **Deploy the Worker or run migrations.** Wrangler's job, in the
  Deploy workflow.
- **Set secret values** (`USDA_API_KEY`, user tokens). Worker secrets
  are set with `wrangler secret put`; user API tokens are issued by
  magic-link sign-in (see `docs/tenancy-and-auth.md`).
- **Touch `calorie.txe.app`** or any resource outside the two it
  declares.
- **Manage Email Sending DNS.** Cloudflare owns those records.
- **Delete anything on its own.** A resource removed from `infra/`
  would be proposed for destruction in a plan — review plans before
  anything applies them; applies on main are automatic, so the PR
  diff is the review.
