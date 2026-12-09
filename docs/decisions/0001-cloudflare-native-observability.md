---
status: proposed
date: 2026-12-09
decision-makers: Tyler (owner)
---

# Use Cloudflare-native tracing and logs as the operational telemetry layer

## Context and Problem Statement

On 2026-12-09 a real connect attempt (Grok → Toolbox) failed, and the
service produced no usable trace of it. Investigation showed this was
structural, not a fluke: the only telemetry was the hand-rolled D1
request log (`core_request_log`, migration 0007), and it is written
only from the app's API surface. `/oauth/authorize` is handled in the
OAuth provider's default handler and `/oauth/token` inside the
provider library, so neither ever writes a row; the sign-in pages log
only failures. A flow that dies halfway leaves nothing.

How do we get operational telemetry that covers every request —
including the auth flow — without having to remember to instrument
each new surface by hand, while keeping the domain telemetry the
owner uses for product analytics?

## Decision Drivers

* Coverage must be automatic: a new endpoint or handler must be
  observed without anyone remembering to add logging to it.
* Debugging a failed multi-request flow (a connect attempt) must be
  possible after the fact, including its successful steps.
* The owner's agent needs standing read-only access to the
  operational logs for troubleshooting — no browser sessions on the
  owner's machines.
* Cost must stay proportionate: the service is small (~300 API calls
  in 30 days at decision time).
* Domain/business telemetry (usage rollups, caps, kill switches,
  admin overview) is a product feature, not debugging exhaust; it
  should not be conflated with operational logs.
* Metadata-only posture is an invariant: no request bodies, tokens,
  or secrets in any log.

## Considered Options

* Extend the custom D1 logging to the auth flow, plus a custom
  read-only log token for agent access
* Cloudflare-native tracing + Workers Logs as the operational layer;
  keep the D1 request log for domain telemetry
* Sentry (`@sentry/cloudflare`)
* Datadog

## Decision Outcome

Chosen option: "Cloudflare-native tracing + Workers Logs as the
operational layer; keep the D1 request log for domain telemetry",
because it is the only option where coverage is a property of the
platform rather than of our discipline: Workers automatic tracing
instruments every invocation at the runtime level (handlers, fetch,
D1/KV bindings) as OpenTelemetry spans, so `/oauth/authorize` and
`/oauth/token` are covered with zero application code, and Workers
Logs captures every `console.log` line alongside. The D1 log keeps
doing the job it is actually for.

Two complements ship with it (issue #178):

* A hand-rolled **flow id** still ties one connect attempt together
  across requests (platform traces are per-request): minted at the
  first authorize hit, carried through the sign-in round trip, and
  emitted as structured `console.log` JSON per auth step.
* Agent read access is a **scoped read-only Cloudflare API token**
  over Cloudflare's unified SQL API for logs/traces, minted by the
  owner — no custom credential class in our own code.

### Consequences

* Good, because every current and future route is traced without
  instrumentation work; the class of bug that hid the Grok failure
  cannot recur silently.
* Good, because no new dependency, vendor account, or SDK enters the
  Worker; traces are OpenTelemetry, so exporting to another provider
  later stays possible.
* Good, because the cost is effectively $0 at current volume under
  Cloudflare's unified observability pricing (in effect 2026-12-01;
  verified 2026-12-09): Paid plans include 50 GB ingestion per cycle,
  then $0.25/GB — Toolbox ingests megabytes per month. Sampling rates
  in the wrangler config are the dial if that ever changes.
* Bad, because the platform layer records request URLs — including
  the emailed-link tokens (magic-link ≤15 minutes, invites 30 days)
  that travel in them. That exposure was already accepted for Workers
  Logs in the #66 decision; tracing adds a second store of the same
  URLs. The scoped read-only API token (see More Information) must
  be granted knowing it can read those live credentials.
* Bad, because platform retention is short (7 days) versus the D1
  log's 90 days; operational debugging is a recent-past activity.
* Bad, because the traces half of this decision is inert until the
  deploy pipeline's wrangler is bumped from 3.114.17 to a 4.x that
  understands `observability.traces` (issue #180): 3.114.17 warns
  `Unexpected fields found in observability field: "traces"` and
  deploys anyway. Workers Logs — including the flow-id lines that
  close the Grok-shaped gap — work from this change alone; the
  bundle check fails on any *other* unrecognized config field so a
  silently-off setting cannot pass unnoticed again.
* Bad, because tracing is in open beta; its shape and pricing can
  move. The OTel export path is the hedge.
* Neutral, because the flow-id lines are still hand-rolled — a small,
  bounded exception, limited to the auth flow's step boundaries.

## Pros and Cons of the Options

### Extend the custom D1 logging to the auth flow, plus a custom read-only log token

* Good, because one store, one query path, 90-day retention, and no
  platform dependence.
* Bad, because coverage stays manual: every future surface must
  remember to log, which is exactly the failure mode that hid the
  Grok attempt.
* Bad, because it grows a new credential class (minting, hashing,
  revocation, endpoints) purely for log access — auth surface we then
  own forever.

### Cloudflare-native tracing + Workers Logs; keep the D1 request log for domain telemetry

* Good, because instrumentation is automatic and runtime-level;
  spans cover bindings and fetches, not just our handlers.
* Good, because Workers Logs was already enabled (#20); this adds
  the traces half and a config-only change.
* Bad, because retention is 7 days and the query surface is
  Cloudflare's, not ours.

### Sentry (`@sentry/cloudflare`)

* Good, because error grouping, alerting, and issue workflow are
  best-in-class, and the free tier (5k errors/month) fits.
* Bad, because it is an in-band SDK: it sees exceptions in our code,
  not silent flow drops (the Grok failure threw nothing), and it
  cannot see runtime-level kills at all.
* Bad, because it requires the `nodejs_compat` flag and adds a
  dependency and a second vendor to a deliberately small Worker.

### Datadog

* Bad, because on Workers it is only an OpenTelemetry export
  destination — no first-class instrumentation — at a price tier
  sized for much larger systems.

## More Information

* Issue #178 implements this decision; the wrangler
  `[observability]` blocks in both templates carry the sampling dial.
* Re-evaluate Sentry if *error alerting/grouping* (not flow
  debugging) becomes the pain; the two are complements, not rivals.
* The deferred custom log token returns only if the D1 domain log
  itself needs agent read access; that would be its own decision.
