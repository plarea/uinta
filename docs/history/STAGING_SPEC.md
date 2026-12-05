# Staging lane + smoke-test gate + auto-promotion (issue #23)

Tyler's direction 2026-12-04: build the staging environment next. Merges
deploy to staging, a deterministic smoke suite runs against it (including
a real login flow), and only a green suite promotes the exact same build
to production. This is also the autonomy mechanism: once the gate exists,
routine merges no longer need Tyler per-merge; the gate is the control.
Follow repo conventions; where this spec and the code disagree, flag it in
the report rather than silently choosing.

## Staging environment (Terraform + wrangler, existing patterns)

- A second Worker deployment for staging on hostname
  `staging.toolbox.txe.app`, with its OWN D1 database and its OWN KV
  namespace for OAuth (full isolation; no production data, no production
  secrets). Provision the D1 + KV through the existing Terraform setup
  (same state bucket, uinta state key; new resources alongside the
  production ones, names clearly staging). The wrangler template gains a
  staging environment section rendered by the same pipeline mechanism.
- Staging config differences, set as staging-only vars/bindings:
  - `ADMIN_EMAIL` = the owner's email (same owner; now a Worker secret).
  - Signups OPEN on staging (the smoke suite creates its own account;
    staging sits behind Cloudflare Access, see below).
  - `TEST_OUTBOX=1` (see login-flow testing). This var must be impossible
    to set on production by construction: the production section of the
    template never contains it, and a pipeline check fails if it appears
    in a production render.
- Seed data: none required beyond what the smoke suite creates itself.
- Cloudflare Access in front of staging.toolbox.txe.app per the design
  already recorded on issue #23 (identity for humans; a service token for
  CI; the staging workers.dev route disabled). Access application and
  service token creation may be dashboard-only: if the CI token cannot
  create them via API/Terraform, build everything else and list the exact
  Access steps as manual follow-ups for a joint session with Tyler. Do
  NOT leave staging publicly reachable without Access as the final state
  of this PR without flagging it loudly in the report: if Access cannot
  be completed in this build, the PR must say so in its first paragraph
  and staging stays unadvertised until the joint session.

## Login-flow testing (the email problem)

Real email is not testable deterministically, so staging gets a test
outbox, available ONLY when `TEST_OUTBOX=1`:
- When TEST_OUTBOX=1, the mail sender additionally stores each outgoing
  message (to, subject, body, created_at) in a table `core_test_outbox`
  (migration; the table may exist in production's schema but stays empty
  and unreadable there because the routes below are never registered
  without the var).
- `GET /__test__/outbox?email=<addr>` returns the latest message for that
  address as JSON. Registered only when TEST_OUTBOX=1. It sits behind
  Access on staging; on any environment without the var it 404s like any
  unknown route.
- The smoke suite then runs the REAL flow: POST a magic-link request for
  the smoke account's email, read the link from the outbox, GET the
  verify URL, capture the session cookie, and call GET /api/v1/account
  with it expecting 200 and the smoke account's email. No permanent magic
  link, no auth bypass, no test-only login endpoint: the production code
  path is what gets tested.

## Smoke suite (deterministic; a script in the repo, e.g. scripts/smoke.mjs)

Runs from CI against the staging base URL with the Access service token
headers from CI secrets. Fixed assertions, no AI judgment, target under
3 minutes:
1. GET /health → 200.
2. GET /docs and /llms.txt → 200.
3. Full magic-link login via the test outbox (above) → session works.
4. Create a tb_ token via the account API; with it:
   - GET /api/v1/modules → 200; enable tasks + maintenance if off.
   - Calories: create an entry (idempotency key from the run id), read
     today back, expect the entry present.
   - Tasks: create a list and a task, complete the task, read it back.
   - Maintenance: create an asset and a maintenance task, read due back.
   - MCP: initialize (expect the instructions string) and tools/list for
     the token's enabled modules; call one cheap tool (e.g. list_lists).
5. Negative checks: no-auth API call → 401; admin endpoint with the
   smoke (non-admin) token → 404.
6. Cleanup: delete what the run created where the APIs allow; the smoke
   account is fixed (smoke@toolbox.txe.app) and data is namespaced by
   run id so reruns are independent. Failing assertions exit non-zero
   with the failing step named.

## Pipeline (deploy.yml rework)

Current shape is verify → changes → infra → deploy(production). New
shape, same verify/infra jobs:
1. verify (unit tests, unchanged).
2. infra (Terraform apply when infra paths changed, unchanged semantics).
3. deploy-staging: render the staging config, run D1 migrations on the
   staging database, deploy the staging Worker.
4. smoke: run the smoke suite against staging. Failure blocks promotion
   and fails the run.
5. deploy-production: needs smoke success; renders and deploys
   production EXACTLY as today (same commit). Production D1 migrations
   run here as today.
- No other path to production: remove any manual production deploy job;
  keep workflow_dispatch able to run the full pipeline only. Branch
  protection and the PR flow do not change.
- Add CODEOWNERS: migrations (*.sql) and infra/ require Tyler's review.
  (If CODEOWNERS would block the auto-merge future we are building
  toward, note the tension in the report; add the file as specced.)

## Autonomy note (report, not code)

The report must state plainly what changes operationally once this
merges: Pip can merge ordinary PRs and the pipeline gates production;
auth-policy changes, destructive migrations, and billing still stop for
Tyler. This mirrors the proven Pineapple trial rule. (The standing
permission itself is Tyler's to confirm; the report frames it, the PR
does not enact it.)

## Tests and acceptance
- Unit suite stays green; new unit tests: outbox routes absent without
  TEST_OUTBOX (404), present with it; mail sender writes to the outbox
  only under the var; the production-render guard for TEST_OUTBOX.
- The smoke suite must pass against a locally run staging-configured
  instance before the PR opens (document how it was run).
- Report: STAGING_REPORT.md in the PR — pipeline diagram as built,
  Access status (done or exact manual steps), how the smoke suite was
  verified locally, deviations with reasons.
