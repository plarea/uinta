# Smoke Fix Report — staging MCP 401 (issue #23)

## What failed

Deploy run 47430010112 (the first run of the staging lane, PR #34)
deployed staging, ran the smoke suite, and failed at step 9:

```
SMOKE FAIL: MCP: initialize carries instructions; tools/list + list_lists:
initialize: got 401, instructions missing
```

Steps 1–8 (health, docs, llms.txt, magic-link login via the test
outbox, token minting, modules, calories, tasks, maintenance — all
REST) passed. Production promotion was correctly skipped. This PR is
the fix.

## Root cause

`src/oauth.js` pinned the OAuth canonical resource to the production
origin: `RESOURCE = "https://toolbox.txe.app"`, used both as the
provider's configured `resourceMetadata.resource` and as the
`audience` returned by `resolveExternalToken` for tb_ tokens.

The workers-oauth-provider (1.4.0) does not stop at comparing that
audience to the configured resource. In `handleApiRequest` it then
checks the audience against the **actual request URL**
(`audienceMatches`: the request URL's origin must equal the audience
origin, library reason `external_audience_mismatch`). On staging the
request origin is `https://staging.toolbox.txe.app`, which never
equals the pinned production origin — so the provider rejected every
/mcp token with 401 before the app ever saw the request. Production
works only because its request origin happens to equal the constant.

Evidence (reproduced locally through the real provider, in Node with
the tests' KV stub, before the fix):

- Origin `https://staging.toolbox.txe.app`, valid tb_ token,
  `initialize` → **401**
  `{"error":"invalid_token","error_description":"Token audience does not match resource server"}`
- Same request at `https://toolbox.txe.app` → **200** with
  instructions.

Why only the MCP step failed: REST requests go to the app
(defaultHandler) and authenticate at the app layer, which never
performs the provider's request-URL audience check. Only /mcp is
fronted by the provider's check.

Suspects checked and ruled out:

- **(b) Staging bindings**: `wrangler.staging.toml.template` binds
  OAUTH_KV to staging's own namespace correctly and already sets
  `APP_BASE_URL = "https://staging.toolbox.txe.app"` — the deployment
  declared its own origin; the OAuth layer never read it.
- **(c) resolveExternalToken / fresh KV**: the token lookup itself
  was fine. The rejection happened *after* successful resolution, in
  the audience-vs-request-URL check. (Provider-issued OAuth tokens
  had the same latent failure on staging: their stored audience
  resolves to the configured resource and hits the identical check.
  The fix covers both; a new test proves the full OAuth flow at a
  non-production origin.)

## The fix

Each deployment is its own OAuth resource server, identified by its
own origin:

- `src/oauth.js`: new `resourceFromEnv(env)` — the deployment origin
  from `APP_BASE_URL` (the same source `magic-links.js` already uses
  for absolute links), trailing slashes trimmed, falling back to the
  production origin. `createOAuthProvider(env)` configures the
  provider with that resource, and `resolveExternalToken` returns it
  as the audience. New `providerForEnv(env)` resolves (and caches)
  the provider per deployment resource.
- `src/worker.js`: the deployed entry now calls
  `providerForEnv(env).fetch(...)` instead of a module-level
  singleton built without env — a singleton is what made the
  production pinning silent.

Production behavior is unchanged: the production template sets no
APP_BASE_URL, so the resource is the same `https://toolbox.txe.app`
as before, and all pre-existing OAuth tests pass unmodified in what
they assert.

No smoke assertions were weakened — `scripts/smoke.mjs` logic is
untouched (only its header documentation changed, below). The suite
still asserts initialize returns instructions and tools/list +
list_lists work with a valid tb_ token, and it still fails when MCP
auth is genuinely broken (bogus token through the full entry → 401;
cross-origin token → 401, both verified).

## Why local verification missed it, and the guards added

The staging build's local smoke run used `src/local/server.js`,
which serves the app directly (`src/index.js`) and **bypasses the
OAuth provider entirely** — the one layer that was broken. Guards:

1. **Unit regression tests** (`tests/oauth.test.js`, +4, run by CI's
   verify job before any deploy): resource metadata at a
   non-production origin names that origin; tb_ initialize /
   tools/list / tools/call succeed at the staging origin; the full
   OAuth authorization-code flow's token works on /mcp at the
   staging origin; and strictness tests — a staging-configured
   provider rejects the same token at the production origin, and a
   production-configured provider rejects a valid token at a foreign
   origin (audiences are bound per deployment, not loosened).
2. **Full-entry local server** (`src/local/server-full.js`,
   `npm run dev:full`): serves the deployed entry (`src/worker.js`,
   provider included) over node:http with the local D1 adapter and
   an in-memory OAUTH_KV, so the smoke suite can run against the
   exact hosted code path locally. The procedure is documented in
   the header of `scripts/smoke.mjs` as the pre-merge gate for
   auth/pipeline changes.

## Verification

- Unit suite: **173 passing / 0 failing** (169 pre-existing + 4 new).
- Smoke suite against `dev:full` locally (TEST_OUTBOX=1, fresh DB):
  **SMOKE PASS, all 10 steps**, including the MCP step that failed
  hosted.
- Negative checks: bogus tb_ token → 401 through the full entry;
  cross-origin audience tests above.
- `node --check` clean on all touched files.

After this merges, the next Deploy run re-executes the full lane —
staging deploy, hosted smoke, promotion — which is the remaining
hosted verification of this fix.
