# Staging lane — build report (issue #23)

**⚠ STAGING IS NOT YET ACCESS-GATED.** Everything in this PR is built,
but the Cloudflare Access application and CI service token could not
be created from here: the CI Cloudflare API token's permission set
(Workers Scripts, D1, KV, DNS, Workers Routes, Queues) has no Access /
Zero Trust scope, and Access applications are dashboard work in this
account. Until the joint dashboard session below is done, the staging
hostname — once this pipeline first runs — is publicly reachable with
signups open and the test outbox readable (it exposes sign-in links
sent to *staging* addresses; staging holds no production data and its
accounts are throwaway, but anyone who finds the hostname could sign
in as a staging account). Keep staging unadvertised and do the Access
session as the immediate follow-up to this merge. The exact steps are
in "Access: exact manual follow-ups" below. The workers.dev half of
the design IS done in code: the staging config sets
`workers_dev = false`, so the custom domain is the only route.

## What was built

### Test outbox (the login-flow seam)
- Migration `0010_test_outbox.sql`: `core_test_outbox` (id, to_email,
  subject, body, created_at). It exists in production's schema too
  and stays empty and unreadable there.
- `src/core/test-outbox.js`: `testOutboxEnabled(env)` (strict
  `TEST_OUTBOX === "1"`), `recordOutboxMessage`, and the
  `GET /__test__/outbox?email=` handler (latest message for the
  address as JSON; 400 without the parameter, 404 when none).
- Both mail senders — `sendMagicLinkEmail` (magic-links.js) and
  `sendInviteEmail` (invites.js) — store a copy of each outgoing
  message when the var is set. An outbox write failure is logged and
  never affects the real send.
- The route is registered in `src/app.js` only when the var is set;
  without it, the path 404s like any unknown route (verified by test).
  There is no permanent magic link, no auth bypass, and no test-only
  login endpoint: the smoke suite exercises the production code path.

### Staging environment
- Terraform (`infra/main.tf`): `cloudflare_d1_database
  .toolbox_staging` (name `toolbox-staging`) and
  `cloudflare_workers_kv_namespace.oauth_staging` (title
  `toolbox-oauth-staging`), alongside the production pair in the same
  state (uinta key in the shared bucket), with outputs
  `staging_d1_database_id` / `staging_kv_namespace_id`.
  `scripts/terraform-import.sh` gained staging sections in the
  skip-if-absent style: the staging resources are Terraform-native,
  so absence is expected and the first apply creates them; the
  lookups only adopt a same-named resource if one somehow exists
  outside state. `terraform fmt` is clean and `terraform validate`
  passes (verified locally with `init -backend=false`).
- `wrangler.staging.toml.template`: the staging Worker's full config
  — name `toolbox-staging`, route `staging.toolbox.txe.app` (custom
  domain), `workers_dev = false`, its own D1/KV placeholders, the
  EMAIL binding, Workers Logs on, **no Cron Triggers** (the daily
  maintenance job is a production concern), and staging-only vars:
  `APP_BASE_URL=https://staging.toolbox.txe.app`,
  `ADMIN_EMAIL=<owner email>`, `TEST_OUTBOX=1`. (Since moved to a
  Worker secret; see docs/infrastructure.md.)
- Signups on staging: a fresh database seeds `signups_enabled=true`,
  and the deploy-staging job additionally re-asserts it after every
  migration run (`scripts/staging-settings.sql`) so the setting is
  deterministic, not dashboard residue.
- Seed data: none. The smoke suite creates everything it needs.

### Smoke suite (`scripts/smoke.mjs`, `npm run smoke`)
Zero-dependency Node script; env: `SMOKE_BASE_URL` (default
`https://staging.toolbox.txe.app`) and optional
`CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` (sent on every
request when set). Ten fixed steps: /health; /docs + /llms.txt; the
full magic-link login through the outbox (baseline-timestamp polling
so a stale link from an earlier run can never pass; verify redeemed
with the JSON accept for token + session cookie; `GET
/api/v1/account` with the cookie); mint a `tb_` token via the account
API; modules list + enable tasks/maintenance; calories create +
today read-back; tasks list/task create, complete, read back;
maintenance asset/task create + due read-back; MCP initialize
(asserts the instructions string), tools/list, and a `list_lists`
call; negative checks (no-auth → 401, admin endpoint with the
non-admin smoke token → 404). Everything created is named with the
run id and cleaned up best-effort at the end (cleanup failures never
mask the result). A failing step exits 1 with the step named.

One production behavior to know: magic-link requests are rate-limited
to 5 per email per hour, so the suite can run ~5×/hour against one
staging — far above pipeline cadence, and it is the real limit doing
its job, not something the suite works around.

### Pipeline (`.github/workflows/deploy.yml`)
```
verify ──► changes ──► infra (only when infra inputs changed)
        ──► deploy-staging ──► smoke ──► deploy-production
```
- verify and changes are unchanged, except the infra paths filter
  also watches `wrangler.staging.toml.template` and
  `scripts/render-wrangler.mjs`. infra is unchanged except it also
  exports the two staging ids.
- deploy-staging carries the old deploy job's gating verbatim
  (verify success + infra success-or-skipped), resolves the staging
  ids from the infra job's outputs or read-only from state, renders
  the staging template over the runner's `wrangler.toml`, applies
  migrations to `toolbox-staging`, asserts the staging settings,
  deploys, and health-checks the staging host (sending the Access
  service-token headers when the secrets exist).
- smoke needs deploy-staging and runs the suite; failure fails the
  run and production is never reached.
- deploy-production needs smoke success (plus the same verify/infra
  checks). Its steps are the pre-lane production deploy unchanged —
  same template, same migrations on `toolbox`, same deploy, same
  health check — with one deliberate substitution: the render now
  runs `scripts/render-wrangler.mjs … --forbid=TEST_OUTBOX` instead
  of `envsubst`. The rendered output for the current template is
  identical; the script additionally fails on unresolved
  placeholders and enforces the TEST_OUTBOX guard.
- No other path to production exists: there is no manual
  production-deploy job, and `workflow_dispatch` runs this same full
  pipeline. The `deploy-production` concurrency group is unchanged,
  so pipelines still serialize exactly as before.

### CODEOWNERS (`.github/CODEOWNERS`)
`migrations/` and `infra/` require @snaveevans' review. The tension,
stated plainly: combined with the org ruleset's approval requirement,
migration and infra PRs can never be merged by Pip alone — which is
the intent (schema and infra are carve-outs, below), not an accident.
Ordinary code PRs are untouched by the file.

## Access: exact manual follow-ups (joint session with Tyler)
1. Cloudflare dashboard → Zero Trust → Access → Applications → Add
   an application → Self-hosted: name `Toolbox Staging`, application
   domain `staging.toolbox.txe.app` (all paths).
2. Policy `Owner`: Allow — Include: Emails →
   `<owner email>`.
3. Service token: Zero Trust → Access → Service credentials →
   Service Tokens → Create, name `toolbox-staging-ci`. Then a second
   policy on the same application, `CI smoke`: action **Service
   Auth** — Include: Service Token → `toolbox-staging-ci`.
4. Add the token's Client ID and Client Secret as GitHub secrets
   named exactly **`CF_ACCESS_CLIENT_ID`** and
   **`CF_ACCESS_CLIENT_SECRET`** (repository or plarea org level,
   wherever the other deploy secrets live). The pipeline already
   reads exactly these names in the smoke job and the staging health
   check; no other secret is needed (`SMOKE_BASE_URL` is set in the
   workflow itself, not a secret).
5. Re-run the Deploy workflow (or wait for the next merge) and
   confirm the smoke job passes with Access in front.

## Local verification (before this PR opened)
- Unit suite: **169 passing, 0 failing** (161 pre-existing + 8 new in
  `tests/staging.test.js`: outbox route absent without the var,
  senders store nothing without it, both senders store with it, the
  route's 200/400/404 behavior, the full login flow through the
  outbox in-process, the production template never mentioning
  TEST_OUTBOX, the render guard tripping on the staging render, and
  unresolved-placeholder failure). `node --check` clean across
  src/tests/scripts.
- Smoke suite against a locally run staging-configured instance:
  ```
  TEST_OUTBOX=1 APP_BASE_URL=http://localhost:8791 PORT=8791 \
    TOOLBOX_DB=/tmp/smoke-local.db node src/local/server.js
  SMOKE_BASE_URL=http://localhost:8791 node scripts/smoke.mjs
  ```
  (fresh SQLite file, so migrations apply on boot; the local server
  runs the same app the Worker wraps). **All 10 steps passed, twice
  in a row** against the same instance and the same fixed smoke
  account — proving rerun independence, including the outbox
  baseline logic and cleanup.
- Both pipeline renders were executed locally with dummy ids:
  production renders clean with the TEST_OUTBOX guard (0 occurrences
  of the string); staging renders with `TEST_OUTBOX = "1"` and the
  staging ids substituted.

## Operational autonomy note (framing, not enacted by this PR)
Once this merges, the operating picture Tyler described is in place:
Pip can merge ordinary PRs himself, and production is gated by the
pipeline — unit tests, a staging deploy of the exact commit, and the
deterministic smoke suite — instead of by a human watching each
merge. The carve-outs stand: auth/signup policy changes, destructive
migrations, and billing still stop for Tyler, and CODEOWNERS makes
migrations and infra stop for his review mechanically. The standing
permission itself is Tyler's to confirm; this PR builds the gate and
frames the rule, it does not grant the permission.

## Deviations from STAGING_SPEC.md
1. **Separate staging template instead of an `[env.staging]` section
   in one template.** The spec says the wrangler template "gains a
   staging environment section"; it is implemented as a second
   template file (`wrangler.staging.toml.template`) rendered by the
   same mechanism into the staging job's `wrangler.toml`. Reason:
   with one combined file, the rendered production config would
   literally contain `TEST_OUTBOX` (inside the staging section),
   making the spec's own production-render guard meaningless. The
   separate file makes "the production template never contains it"
   true by construction, keeps each deploy job's wrangler
   invocations identical in shape, and the staging config carries
   settings an env section cannot inherit cleanly (name, routes,
   `workers_dev`, no triggers).
2. **Production render switched from `envsubst` to
   `scripts/render-wrangler.mjs`.** Needed to enforce the TEST_OUTBOX
   guard and to fail on unresolved placeholders. Rendered output for
   the current production template is byte-identical in content; the
   production job's other steps are untouched.
3. **Outbox column is `to_email`, and `body` stores the plain-text
   body** (the spec's "(to, subject, body, created_at)"). `to` is a
   awkward column name and the text body is the one that carries the
   raw sign-in link the suite extracts.
4. **The outbox captures invite mail too**, not only magic links —
   the spec says the sender stores "each outgoing message", and
   there are exactly two senders.
5. **Access application/service token not created** (see the first
   paragraph): the available API token has no Access scope. All
   other Access-design elements that live in code — `workers_dev =
   false`, the pipeline reading the two named secrets — are done.
