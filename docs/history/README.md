# History: archived builder hand-off documents

The `*_REPORT.md` and `*_SPEC.md` files in this directory are
**point-in-time records**, not current documentation. Each was written
by (or for) a builder agent when one piece of work was handed off: a
spec before the work, a report after it. They were moved here from the
repository root (issue #60) so nobody reads them as current truth.

They are kept unedited for the reasoning and the evidence they hold.
Expect them to be stale in places:

- **They describe the repo as it was on the day they were written.**
  For example, `STAGING_REPORT.md` opens with "STAGING IS NOT YET
  ACCESS-GATED"; Cloudflare Access is now live on staging.
- **They mention things that no longer exist.** `scripts/setup-infra.sh`,
  `npm run setup:infra` and `.github/workflows/setup.yml` were removed
  when Terraform landed (`INFRA_SETUP_REPORT.md`, `OAUTH_REPORT.md` and
  `TERRAFORM_REPORT.md` still refer to them).
- **Some cited documents were never committed**: `FLAGS_SPEC.md`,
  `TASKS_SPEC.md`, `MAINTENANCE_SPEC.md`, `OBSERVABILITY_SPEC.md` and
  `CALORIE_AUDIT_REPORT.md` are not in the repository. Source comments
  and `migrations/0006_maintenance.sql` that cite `MAINTENANCE_SPEC.md`
  point at one of these. (An applied migration is immutable, so that
  comment stays as is.)

**For current behavior, read the living docs instead:**

- [`../architecture.md`](../architecture.md): shape, request flow,
  platform services, deployment
- [`../tenancy-and-auth.md`](../tenancy-and-auth.md): tenancy rules,
  sign-in, sessions, OAuth, invites, admin
- [`../infrastructure.md`](../infrastructure.md): Terraform, the deploy
  pipeline, staging and its Cloudflare Access setup
- [`../contracts.md`](../contracts.md) and [`../agents.md`](../agents.md):
  the API contracts and the agent-facing guide

Still-true content from these files was ported into those docs when
they were archived. Do not add new reports or specs here or at the
repository root: put a spec in the issue and a report in the PR
description. See `AGENTS.md`.

| File | What it records |
| --- | --- |
| `PHASE_A_REPORT.md` | Phase A: the core, multi-tenancy and the calories module |
| `MAGIC_LINK_REPORT.md` | Magic-link sign-in |
| `MODULE_ENABLEMENT_REPORT.md` | Module enablement API and the `/tools` page |
| `OAUTH_REPORT.md` | OAuth 2.1 and browser sessions |
| `INFRA_SETUP_REPORT.md` | The retired setup script and Setup workflow |
| `TERRAFORM_REPORT.md` | Adoption of Terraform and the single deploy pipeline |
| `DOCS_SPEC.md`, `DOCS_REPORT.md` | The agent guide and its drift-checked build |
| `UX_SPEC.md`, `UX_REPORT.md` | The limited human UX and account deletion |
| `TASKS_REPORT.md` | The tasks module |
| `MAINTENANCE_REPORT.md` | The maintenance module |
| `SEARCH_FIX_REPORT.md` | `search_food` serving fix and `get_weights` |
| `OBSERVABILITY_REPORT.md` | Request log, admin, kill switches, cron |
| `ENTITLEMENTS_SPEC.md`, `ENTITLEMENTS_REPORT.md` | Invite-only entitlements |
| `FLAGS_REPORT.md` | Feature flags |
| `STAGING_SPEC.md`, `STAGING_REPORT.md` | The staging lane, test outbox, smoke suite |
| `SMOKE_FIX_REPORT.md` | Staging MCP 401 (per-deployment OAuth resource) |
| `PIPELINE_FIX_REPORT.md` | The silent skip of the smoke gate |
