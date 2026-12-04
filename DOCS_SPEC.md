# Documentation — agent-first docs (new issue, file it as part of this work)

Tyler's direction 2026-12-04, ASAP: Toolbox needs documentation geared
towards AGENTS: how an agent gets up and running, and how the agent should
advise its human about the system. Accuracy rule for everything below:
derive every tool name, endpoint, and behavior from the code (registry,
router, module sources), never from memory or from the other spec files.
If the code and this spec disagree, the code wins and the report flags it.

## Deliverables

### 1. `docs/agents.md` in the repo — the canonical agent guide
Sections:
- **What Toolbox is** — one short paragraph: agent-first personal admin
  modules behind one MCP endpoint; the data layer is the persistent part;
  the human's account, the agent connects to it.
- **Connect** — the MCP endpoint URL; OAuth Sign in flow (discovery,
  dynamic client registration, what the human sees and approves, canonical
  resource = bare origin); the tb_ bearer-token fallback and where the
  human creates one (/tools); the /connect page's role.
- **The module model** — only modules the human has enabled are registered
  as tools; how an agent can tell what is enabled (account API); what to
  do when a needed module is off: tell the human to enable it at /tools,
  do not fail silently. Module catalog: for each shipped module
  (calories, tasks, maintenance) its purpose, its MCP tools (exact names
  from the registry), and its REST base paths.
- **Conventions an agent must know** — dates are America/Denver calendar
  days; create calls are idempotent where the modules say so (409 on key
  reuse with a different payload); soft deletes; tenant isolation (other
  tenants' ids return 404, do not probe); keep calls economical, batch
  reads over chatter (the token-frugality principle, stated plainly).
- **Errors and limits** — error body shape; request_id: quote it when
  reporting a failure to the human or the owner; status map (401, 403
  signups_disabled, 404, 409, 429 daily_cap_exceeded with the 2,000/day
  default, 503 service_paused) and what the agent should DO in each case
  (e.g. on 429 stop and tell the human; on 503 tell the human the service
  is paused, do not retry in a loop).
- **Advising your human** — the section Tyler explicitly asked for:
  - How sign-in works (magic link, no passwords); where things live
    (/, /account, /tools, /connect; /admin is owner-only, do not send
    ordinary users there).
  - Access is invite-only while open signups are off: if a human cannot
    create an account, they need an invite from the owner; agents cannot
    issue invites.
  - Tokens: a token is the agent's key; the human creates/revokes them at
    /tools; never ask the human to paste a token anywhere except their
    assistant's connector config; a token is shown once at creation.
  - Privacy facts the agent may state: users can delete their account and
    all their data at /account; data export is on the roadmap (issue #31,
    do not promise it as available); the service logs request metadata
    (route, status, timing, request id), never request bodies or tokens.
  - What agents must never do: flip feature flags or settings, use admin
    endpoints (they are not available to agents), or hold the human's
    credentials.
- **Support** — how a human gets help: in-product feedback is on the
  roadmap (#17); until then the owner is the contact. Keep this factual.

### 2. Served by the Worker
- GET /docs — the agent guide rendered as a page in the shared design
  system (server-rendered from the same source so web and repo cannot
  drift: embed the markdown at build time or keep one source file the
  Worker imports; choose the approach that fits the codebase and keeps a
  single source of truth).
- GET /llms.txt — a short plain-text summary for agents that fetch it:
  what Toolbox is, the MCP endpoint, the connect options, and the /docs
  URL. Brief by design.
- The landing page at / gains a "For agents" link to /docs. The /connect
  page links it too (that's where connecting agents land).

### 3. MCP server instructions
- The MCP initialize response gains an `instructions` string (the
  protocol supports it): 3-5 sentences covering what Toolbox is, the
  enabled-modules model, Denver dates, and the /docs URL for the full
  guide. Keep it short; it is sent on every connect.

### 4. Repo README
- Refresh README.md to link docs/agents.md prominently ("Building an
  agent integration? Start here") and state the source-available license
  wording correctly (FSL-1.1-ALv2, "source-available", never
  "open source").

## Out of scope
- Human end-user help center beyond the advising section; API reference
  generation tooling; documenting unbuilt features as if they exist
  (roadmap items are labeled roadmap or omitted); Pineapple.

## Tests and acceptance
- Tests: /docs renders 200 with the guide's key sections present;
  /llms.txt 200 text/plain with the required lines; MCP initialize
  returns the instructions string; existing suite green.
- Accuracy check in the report: state how each module's tool list was
  verified against the registry code.
- File the GitHub issue for this work first (title: "Documentation:
  agent guide, /docs page, MCP instructions"), reference it in the PR.
- Report: DOCS_REPORT.md in the PR — where the single source of truth
  lives, how drift is prevented, deviations.
