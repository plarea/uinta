# Infrastructure

Toolbox runs on Cloudflare in two isolated deployments, production
(`toolbox.txe.app`) and staging (`staging.toolbox.txe.app`). Their
resources are managed with **Terraform** (`infra/`); code and schema
ship through one gated pipeline (`.github/workflows/deploy.yml`). There
is no setup script: the hand-rolled bootstrap script, its npm script and
the deploy-time ID patching were retired when Terraform landed (see
`docs/history/`).

## The boundary

- **Terraform owns resource creation** — the D1 databases and the KV
  namespaces below (production and staging), and any future Cloudflare resources, are declared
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
| D1 database `toolbox` | One D1 database for the whole suite, bound to the Worker as `DB`. Terraform resource `cloudflare_d1_database.toolbox`. It predates Terraform (production id `f5643ead-b0e4-4af2-a78f-1f63daaae2fa`) and was adopted by import, never recreated. Tables are prefixed per module (`core_`, `cal_`, `task_`, `exp_`, `maint_`, `recipe_`). Schema lives in `migrations/` and is applied with `wrangler d1 migrations apply toolbox --remote` — migrations are wrangler's job, not Terraform's. |
| KV namespace `toolbox-oauth` | OAuth grant/token storage for `@cloudflare/workers-oauth-provider`, bound to the Worker as `OAUTH_KV`. Terraform resource `cloudflare_workers_kv_namespace.oauth`. Created by Terraform; the import script adopts it instead if it is ever found outside state, so live OAuth grants are never orphaned. |
| Staging Worker `toolbox-staging` | A second, fully isolated deployment of the same code at `staging.toolbox.txe.app` (see "Staging" below). Rendered from `wrangler.staging.toml.template`; `workers_dev` disabled, no cron trigger, behind Cloudflare Access. |
| D1 database `toolbox-staging` | Staging's own database, bound as `DB` on the staging Worker. Terraform resource `cloudflare_d1_database.toolbox_staging`. Same migrations as production, applied before every staging deploy. |
| KV namespace `toolbox-oauth-staging` | Staging's own OAuth KV, bound as `OAUTH_KV`. Terraform resource `cloudflare_workers_kv_namespace.oauth_staging`. |
| Terraform state bucket `terraform-state` (R2) | Shared, account-level — see "State" below. Not project infrastructure; created once by hand (bootstrap below). |
| Custom domain route `toolbox.txe.app` | Declared in `wrangler.toml` as a `custom_domain` route; `wrangler deploy` creates/updates the Worker and the route (including its DNS) together. |
| Worker secret `USDA_API_KEY` (optional) | Enables USDA FoodData Central in `search_food`. Without it, search falls back to the foods cache + Open Food Facts. Set with `wrangler secret put USDA_API_KEY` — never committed, never managed by Terraform. |
| Email Sending binding `EMAIL` | Cloudflare Email Sending, bound in `wrangler.toml` as `env.EMAIL`. Used for exactly one thing: magic-link sign-in email from `auth@txe.app` (see `docs/tenancy-and-auth.md`). Requires the one-time domain onboarding below. Without the binding, the app logs sign-in links to the console only for a local `APP_BASE_URL` (or with the explicit `ALLOW_LOG_SIGNIN_LINKS=1` opt-in); anywhere else it logs an error without the link (issue #79). The admin overview (`/admin` and `GET /api/v1/admin/overview`, field `email_delivery_configured`) shows when the binding is missing. |

`calorie.txe.app` is a separate, pre-existing service. Nothing here
creates, modifies, or deletes it; Toolbox deploys in parallel on its
own domain.

## Configuration

Every config var the Worker reads is listed, validated and normalized
in one module, `src/core/config.js` (`parseConfig(env)`, issue #80).
Bindings (`DB`, `EMAIL`, `OAUTH_KV`, and `OAUTH_PROVIDER`, which the
OAuth provider injects) are not config and stay raw on `env`.

| Var | Required | Production | Staging | Meaning |
| --- | --- | --- | --- | --- |
| `APP_BASE_URL` | **yes** | `https://toolbox.txe.app` (`[vars]` in `wrangler.toml.template`) | `https://staging.toolbox.txe.app` (`[vars]` in `wrangler.staging.toml.template`) | The deployment's own origin: absolute links in email, and the OAuth resource that tokens are bound to. A bare `https` origin (plain `http` only for localhost). No fallback. |
| `ADMIN_EMAIL` | no | Worker secret | Worker secret | The owner's email; that account is promoted to admin at sign-in. Must be an email address when set. |
| `AUTH_SENDER_EMAIL` | no | unset (`auth@txe.app`) | unset | From address for sign-in and invite mail. |
| `USDA_API_KEY` | no | Worker secret, if set | Worker secret, if set | Enables USDA FoodData Central in `search_food`. |
| `TEST_OUTBOX` | no | **never** (render guard) | `1` | Test outbox for the smoke suite; on only for exactly `1` on a staging or loopback origin (issue #55). |
| `ALLOW_LOG_SIGNIN_LINKS` | no | **never** | unset | `1` allows logging sign-in links without an `EMAIL` binding on a non-local origin (issue #79). |
| `TRUST_X_FORWARDED_FOR` | no | **never** (no effect) | unset | `1` makes per-IP limits read the last `x-forwarded-for` entry instead of `cf-connecting-ip`, and only on a loopback `APP_BASE_URL` (issue #69). Anywhere else the header is ignored. |

A missing or invalid value is a boot failure, not a fallback. Both
Worker entries (`src/worker.js`, `src/index.js`) check the config
before serving anything. On failure they answer **500
`misconfigured` on every request**, `/health` included, and log
`[config] ... <VAR> ...`. The log names the variable but never its
value. The deploy job's post-deploy health check therefore fails a
lane with broken config instead of letting it serve another
deployment's origin. Any new deployment (a second staging lane, a
preview) must set `APP_BASE_URL` to its own origin. The local dev
servers (`npm run dev`, `npm run dev:full`) default it to their own
`http://localhost:<port>`.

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

The production D1 database predates Terraform (created by the retired
setup script). It is **adopted, never recreated**: recreating it would
orphan all production data. The KV namespaces and the staging D1 are
the opposite case: Terraform-native, so absence is expected and the
first apply simply creates them; the import script only adopts a
same-named resource if one somehow exists outside state.

`scripts/terraform-import.sh` handles all of these, idempotently, before
every apply in the Deploy workflow:

- It checks `terraform state show` for each resource; anything already
  in state is skipped.
- **Production D1** (`toolbox`): if missing from state, it resolves
  the id by name via `wrangler d1 list --json` and imports it
  (expected id `f5643ead-b0e4-4af2-a78f-1f63daaae2fa`). If no database
  named `toolbox` can be found at all, the script **fails loudly**:
  the database provably exists, so absence means wrong account or
  broken credentials, and letting an apply proceed would try to create
  a duplicate.
- **KV namespaces and staging D1**: if missing from state, it looks
  the resource up by name/title via wrangler. If one is found, it is
  imported (the path that protects live OAuth grants if a namespace
  is ever created outside Terraform). If none is found, the import is
  **skipped with a clear message** and the apply that follows creates
  it.

## How `wrangler.toml` gets its ids

The committed `wrangler.toml` keeps placeholder ids
(`REPLACE_WITH_REAL_D1_DATABASE_ID`, `REPLACE_WITH_REAL_KV_NAMESPACE_ID`)
and is used **only for local dev** — wrangler's local emulation
tolerates placeholder ids. CI never deploys with it.

`wrangler.toml.template` is the same file with `${D1_DATABASE_ID}` and
`${KV_NAMESPACE_ID}` placeholders (the two must stay identical apart
from those id lines), and `wrangler.staging.toml.template` is the
staging equivalent. The Deploy workflow renders the runner's
`wrangler.toml` from the right template using `terraform output`
values (via `scripts/render-wrangler.mjs`, which also fails on any
unresolved placeholder), then migrates and deploys with the rendered
file. Resource ids therefore flow from exactly one source of truth:
Terraform state.

## The pipeline

One workflow, `.github/workflows/deploy.yml`, is the **only** path to
production. Manual dispatch runs the same full pipeline; there is no
production-only entry point.

```
verify --> changes --> infra (only when infra inputs changed)
       --> deploy-staging --> smoke --> deploy-production
       --> gate-check (always runs)
```

1. **verify**: `npm ci` + `npm test`.
2. **changes**: path filter. Did `infra/**`, either wrangler template,
   `scripts/terraform-import.sh`, `scripts/render-wrangler.mjs` or the
   workflow change? (Always true on manual dispatch.)
3. **infra**: only when the filter says so. setup-terraform, init
   against the R2 backend, `scripts/terraform-import.sh`,
   `terraform apply -auto-approve`; exports the four resource ids.
4. **deploy-staging**: resolves the staging ids (from infra's outputs,
   or read-only from state when infra was skipped), renders
   `wrangler.staging.toml.template`, applies D1 migrations to
   `toolbox-staging`, asserts staging settings
   (`scripts/staging-settings.sql`), deploys, and health-checks
   `https://staging.toolbox.txe.app/health`.
5. **smoke**: `node scripts/smoke.mjs` against staging (see below).
6. **deploy-production**: only after smoke passed on the same commit.
   Renders `wrangler.toml.template` with the `--forbid=TEST_OUTBOX`
   guard, applies migrations to `toolbox`, deploys, and health-checks
   `https://toolbox.txe.app/health`.
7. **gate-check**: fails the run if deploy-staging succeeded but smoke
   or deploy-production did not.

**Gating rule: every job after `changes` carries an explicit `if` with
`always()` plus explicit result checks on its needs.** With GitHub's
implicit `success()` default, a *skipped* job anywhere in the needs
graph (normally `infra`, skipped on every code-only push) silently
skips the dependents even when their direct needs succeeded. That once
let a run conclude green with staging deployed but the smoke gate and
the production promotion both skipped. A failed or cancelled infra job
blocks the deploy; a skipped one does not. Do not remove an
`always()`, and keep `gate-check`: it is the backstop for exactly this
class of mistake.

All jobs share the `deploy-production` concurrency group, so pipelines
never overlap. Separately, `.github/workflows/terraform-plan.yml` runs
credential-free checks on PRs touching `infra/**`
(`terraform fmt -check`, `init -backend=false`, `terraform validate`)
with no secrets and no state access. `.github/CODEOWNERS` requires the
owner's review for `migrations/` and `infra/`.

### Claude review (advisory)

`.github/workflows/claude-review.yml` runs Claude as a PR reviewer on
`opened`, `synchronize`, `reopened` and `ready_for_review`. It is
**advisory and must not be added to the required checks**: an LLM
verdict is nondeterministic, so the gates that block a merge stay the
deterministic ones in `ci.yml` (`npm run check`, coverage floors, the
bundle dry run, the migration guard). Claude reads their results with
`gh pr checks` and spends its effort on what they cannot see: logic
bugs, `AGENTS.md` invariants, missing or non-deterministic tests, and
standards drift. Findings are inline comments plus one summary comment.
The job runs the action in agent mode (no `track_progress`): the prompt
is used as written and the action's own progress comment is not added.

- **Secret**: the repository (or plarea org) secret `CLAUDE_TOKEN`, an
  OAuth token created with `claude setup-token`.
  Only the action step receives it. Without the secret the job fails;
  it never blocks a merge.
- **Skipped**: draft PRs (the multi-agent claim PRs), Dependabot PRs
  (Dependabot runs get no repository secrets) and fork PRs (the action
  skips them by default).
- **Read-only**: the tool allowlist permits file reads and the `gh pr`
  subcommands view, diff, checks and comment; no `git` command is
  allowlisted, because prefix rules do not check flags (`git log
  --output=<file>` writes files). The action defaults to `--permission-mode auto`, where a
  classifier can approve commands outside the allowlist, so the workflow
  sets `--permission-mode dontAsk` (deny anything not allowlisted) and
  disallows the edit tools. Claude cannot run `npm` or `node`, so PR code
  never executes beside the token. Keep both flags when editing
  `claude_args`. The job holds `pull-requests: write` for comments and
  `checks: read`.
- **Auth path**: `github_token` is passed instead of the Claude GitHub
  App, so the job needs no `id-token` permission and does not depend on
  the App being installed.
- **Cost control**: one run per PR at a time (a new push cancels the
  in-flight review), a 45-minute timeout and a turn cap set by PR size
  (below).
- **Review size**: the turn budget is chosen per run. Apply one label to
  override it; with none, the budget comes from the diff (the larger of
  the changed-files tier and the changed-lines tier).

  | Label            | Turns | Typical PR                    |
  | ---------------- | ----- | ----------------------------- |
  | `review-size:xs` | 20    | up to 2 files and 100 lines   |
  | `review-size:s`  | 30    | up to 5 files and 300 lines   |
  | `review-size:m`  | 40    | up to 10 files and 800 lines  |
  | `review-size:l`  | 60    | up to 20 files and 2000 lines |
  | `review-size:xl` | 80    | anything larger               |

  If several labels are present the largest wins. Adding a
  `review-size:*` label re-runs the review with the new budget; any other
  label is ignored (it does not cancel an in-flight review). Create the
  five labels once in the repository so they appear in the picker. When
  the budget runs short the prompt tells Claude to post its summary
  first and list the files it did not read.
- Untrusted PR text is never interpolated into the prompt; only the
  repository name and PR number are. Keep it that way when editing.

## Staging

Staging is a fully isolated second deployment of the same code:
hostname `staging.toolbox.txe.app`, its own D1 and OAuth KV, no
production data and no production secrets.

- **Separate template, not `[env.staging]`.**
  `wrangler.staging.toml.template` is its own file (name
  `toolbox-staging`, route, `workers_dev = false`, own bindings, no
  cron triggers). With one combined file the rendered production config
  would literally contain staging-only vars, making the production
  guard below meaningless.
- **Vars.** `APP_BASE_URL` is the staging origin (each deployment is
  its own OAuth resource server; see `docs/tenancy-and-auth.md`),
  and `TEST_OUTBOX=1`. `ADMIN_EMAIL` (the owner's email) is a Worker
  secret, set once with `wrangler secret put ADMIN_EMAIL --name
  toolbox-staging`; it is never committed and never appears in deploy
  logs.
- **Test outbox.** With `TEST_OUTBOX=1`, outgoing mail (magic links,
  invites) is also stored in `core_test_outbox` and
  `GET /__test__/outbox?email=` is registered, so the smoke suite can
  run the real magic-link login. There is no auth bypass and no
  test-only login endpoint. The var must never reach production: the
  production template never contains it, and the production render
  runs with `--forbid=TEST_OUTBOX`. Without the var the route 404s and
  nothing is stored.
- **Settings.** A fresh database is invite-only (`signups_enabled`
  defaults to false, #47); staging opens it with
  `scripts/staging-settings.sql`, which the deploy job re-asserts on
  every deploy so it is deterministic, not dashboard residue.
- **Smoke suite** (`scripts/smoke.mjs`, `npm run smoke`): zero
  dependencies, env `SMOKE_BASE_URL` (default the staging URL) and
  optional `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`, sent on
  every request when set. It covers health, docs, the full magic-link
  login via the outbox, token minting, the OAuth consent redirect (the
  consent page's CSP `form-action` must allow the redirect an Approve
  to a loopback client, or a Deny to an https client, sends: browsers
  block it otherwise and a CLI such as Codex never hears back), module
  enablement, one
  create-and-read-back per module, MCP initialize/tools/list/call, and
  negative auth checks. Everything it creates is named with the run id
  and cleaned up best-effort (except the two OAuth client registrations
  the consent step makes: the provider has no HTTP deregistration, so
  those accumulate, like the per-run accounts). Each run logs in as a unique-per-run
  account (`smoke+gha-<run>-<attempt>@toolbox.txe.app` in CI): magic
  links are rate-limited to 5 per email per hour on the exact address,
  so the earlier fixed smoke account capped the suite at about five
  runs an hour and a burst of merges blocked its own promotion gate
  (issue #117). A `SMOKE_EMAIL` env var overrides the address for
  deliberate manual runs. To run it locally, start `npm run dev:full` with
  `TEST_OUTBOX=1` (and a fresh `TOOLBOX_DB`, with
  `scripts/staging-settings.sql` applied: a fresh database is
  invite-only), then `npm run smoke` with
  `SMOKE_BASE_URL` pointing at it (see the header of
  `scripts/smoke.mjs`).

### Cloudflare Access in front of staging

Staging is gated by Cloudflare Access: identity for humans, a service
token for CI. This is dashboard work (the CI API token has no Zero
Trust scope), so it is documented here for a from-scratch rebuild:

1. Zero Trust, Access, Applications, Add an application, Self-hosted:
   name `Toolbox Staging`, application domain `staging.toolbox.txe.app`
   (all paths).
2. Policy `Owner`: Allow, Include: Emails, the owner's email.
3. Zero Trust, Access, Service credentials, Service Tokens, Create,
   name `toolbox-staging-ci`. Add a second policy on the same
   application, `CI smoke`: action **Service Auth**, Include: Service
   Token, `toolbox-staging-ci`.
4. Add the token's Client ID and Client Secret as GitHub secrets named
   exactly `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`
   (repository or organization level). The staging health check and the
   smoke job read exactly these names and send the headers only when
   both are set.
5. Re-run the Deploy workflow and confirm the smoke job passes with
   Access in front.

Access is live on staging. `workers_dev = false` in the staging config
means the custom domain (behind Access) is the only way in.

## One-time bootstrap (owner, before the first Terraform deploy)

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

Until steps 1–3 are done the Deploy workflow's infra job cannot init
without the backend secrets, so the pipeline cannot run.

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

## Optional: Workers Rate Limiting binding

`src/core/throttle.js` (issue #89) uses a Workers Rate Limiting binding
named `AUTH_RATE_LIMIT` for the cross-isolate per-client limits on
failed API auth and on the public `/auth/*` and `/invite/*` pages. It is
optional: unbound, the code falls back to per-isolate counters (see
"Failed-auth logging and throttling" in `docs/tenancy-and-auth.md`).
To enable it, add this to `wrangler.toml.template` and
`wrangler.staging.toml.template` (needs wrangler 4.36 or later; period
must be 10 or 60; `namespace_id` is an integer, as a string, unique in
the Cloudflare account, so staging needs its own):

```toml
[[ratelimits]]
name = "AUTH_RATE_LIMIT"
namespace_id = "1001"

  [ratelimits.simple]
  limit = 60
  period = 60
```

The one limit applies to all three keys the code uses (`fail:<client>`,
`pub:<client>` and `reg:<client>`, the `/oauth/register` budget), so a lower
limit chosen to tighten failed auth also caps registration. The in-code per-isolate limits (30 failed auths, 60
public requests per minute) always apply as well, so the binding can
only tighten them: with `limit = 60` it adds a cross-isolate cap at
60 per minute for each key, and a lower limit would tighten the failed
auth limit below 30. This is a wrangler config change and needs owner
review.

## What Terraform does NOT do

- **Deploy the Worker or run migrations.** Wrangler's job, in the
  Deploy workflow.
- **Set secret values** (`USDA_API_KEY`, user tokens). Worker secrets
  are set with `wrangler secret put`; user API tokens are issued by
  magic-link sign-in (see `docs/tenancy-and-auth.md`).
- **Touch `calorie.txe.app`** or any resource outside the ones it
  declares.
- **Manage Email Sending DNS.** Cloudflare owns those records.
- **Delete anything on its own.** A resource removed from `infra/`
  would be proposed for destruction in a plan — review plans before
  anything applies them; applies on main are automatic, so the PR
  diff is the review.
