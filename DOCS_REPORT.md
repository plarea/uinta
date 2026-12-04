# Docs Report — agent-first documentation (issue #32)

## What shipped

- `docs/agents.md` — the canonical agent guide: what Toolbox is, how to
  connect (OAuth 2.1 sign-in and the `tb_` bearer-token fallback, the
  role of `/connect`), the enabled-modules model, the module catalog,
  conventions (America/Denver dates, idempotency, soft deletes, strict
  tenancy, economical calling), the error/limit status map with the
  action to take for each, an "Advising your human" section, and
  support.
- `GET /docs` — the guide rendered into the shared page shell
  (`src/core/docs-page.js`, with a minimal Markdown renderer covering
  exactly the constructs the guide uses).
- `GET /llms.txt` — short plain-text summary (endpoint, connect
  options, conventions, /docs URL), `text/plain`.
- "For agents" links to `/docs` on the landing page (both states) and
  on `/connect` (both states).
- MCP `initialize` now returns an `instructions` string (4 sentences:
  what Toolbox is, the enabled-modules model and where to enable a
  module, Denver dates, the /docs URL).
- `README.md` refreshed: the agent guide linked prominently near the
  top and in the Docs list; the stale Phase A status (tasks and
  maintenance as stubs, no `get_weights`, 73 tests) corrected to the
  shipped state; license wording unchanged (FSL-1.1-ALv2,
  "source-available").

## Single source of truth, and how drift is prevented

`docs/agents.md` is the only authored copy of the guide. The Worker
cannot read repo files at runtime and this codebase has no build step,
so `scripts/build-docs.mjs` generates `src/core/agents-guide-content.js`
(a JS module exporting the markdown verbatim) and `/docs` renders from
that module. Two tests in `tests/docs.test.js` make drift a CI failure:
one asserts the generated module's string equals `docs/agents.md`
byte-for-byte, and one asserts the committed generated file equals a
fresh regeneration. Editing either file without the other fails the
suite. `/llms.txt` is a separate, deliberately brief summary (a
hand-kept constant in `docs-page.js`); a test pins its required lines
(endpoint, /docs URL, OAuth mention).

## Accuracy: how every claim was verified against the code

- **Module catalog**: dumped programmatically from the registry itself
  (`registry.list()` over the real module definitions): keys, names,
  `implemented` flags, every MCP tool name, and every REST route
  (method + pattern) for calories, tasks, maintenance, and expenses.
  The guide's lists match that dump exactly. Expenses is documented as
  registered with `implemented: false` and no tools/routes, which the
  dump confirms.
- **Module model**: `registry.mcpToolsFor` (tools/list shows enabled
  modules only), `app.js` tools/call (JSON-RPC `-32602` with the
  "not enabled" message) and the REST gate (`404 tool_not_enabled`),
  `GET /api/v1/modules` / `GET /api/v1/tools` shapes from the router,
  and the brand-new-account calories default from
  `core/magic-links.js`.
- **Connect**: OAuth endpoints, scopes (`toolbox` required,
  `offline_access`), DCR + CIMD, the RFC 9728 metadata path, and the
  bare-origin canonical resource all read from `src/oauth.js`; the
  consent page's contents from its handler. Token facts (`tb_` prefix,
  shown once, hash-only storage, label 1–80) from `core/auth.js` and
  the tokens endpoints in `app.js`.
- **Conventions**: Denver dating from `core/time.js`; the idempotency
  convention (replay flag, `409 idempotency_conflict`) verified in all
  three module sources (calories, tasks, maintenance each carry the
  same implementation); soft deletes and tenant 404s from the module
  and router code.
- **Errors and limits**: the error body shape from `core/errors.js`
  plus the `request_id` stamping in `app.js`; `signups_disabled` (403)
  from `core/magic-links.js` including the invite exception;
  `daily_cap_exceeded` (429) with the 2,000 default and admin exemption
  from `core/observability.js` (`SETTING_DEFAULTS`) and the `observe()`
  pipeline; `service_paused` (503) from the same pipeline.
- **Advising facts**: magic-link TTL (15 minutes, single use) from
  `core/magic-links.js`; page inventory from the router; invite terms
  (30-day, single-use, owner-issued) from `core/invites.js` and the
  shipped #15 behavior; account deletion scope from the #26 cascade;
  the metadata-only logging claim from `core/observability.js`;
  export (#31) and feedback (#17) described as roadmap, not features.

## Deviations and notes

- The spec offered two single-source approaches; I chose the generated
  module + drift tests over a Wrangler text-module import because the
  test suite imports the app in plain Node, where a `.md` import would
  need a loader the codebase does not otherwise have. The generated
  file is clearly marked do-not-edit.
- The status map in the guide includes 400 and 500 rows in addition to
  the spec's listed statuses; both are real codes from `errors.js` and
  an agent needs to know not to retry a 400 unchanged.
- No spec/code disagreements were found. One README staleness the spec
  did not mention (its status section predated the tasks, maintenance,
  observability, UX, and invites builds) was corrected as part of the
  refresh and is listed above.
