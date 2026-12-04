# OAuth 2.1 + Browser Sessions — Build Report

Branch: `oauth-sessions` (off `main`). Not merged, no PR opened, per
instructions. `npm test`: **73/73 green** (51 pre-existing, unweakened,
+ 13 session tests + 9 OAuth tests). No Cloudflare account is needed
to run the suite.

## Library

- **`@cloudflare/workers-oauth-provider` version 1.4.0**, pinned exact
  (`npm install --save-exact`). It is now the project's only runtime
  dependency. The protocol (discovery, DCR, CIMD, PKCE S256, code +
  refresh grants, RFC 9728 metadata, KV storage with hashed tokens and
  encrypted props) is entirely the library's; nothing OAuth-shaped was
  hand-rolled. Integration was feasible as designed, so the STOP
  condition never triggered.

## How apiRoute coverage was solved (decision worth review)

The task preferred covering both `/mcp` and `/api/v1/*` with
`apiRoute`. The installed version accepts a string or an array, so
both *can* be fronted — but doing so would break Part 1: the provider
answers bearer-less requests to apiRoutes with its own 401 challenge
before any handler runs, and the account endpoints
(`/api/v1/modules`, `/api/v1/tokens`) must accept the session cookie
with no `Authorization` header. Cookie sign-in through the provider's
front door is impossible.

**Shipped:** `apiRoute: "/mcp"` only. REST gets OAuth support at the
app layer: when `authenticate()` rejects a bearer token, the app tries
`env.OAUTH_PROVIDER.unwrapToken()` (injected into the default
handler's env by the provider) and resolves the grant's `userId` to
the same user row. The outcome the preference was for — one OAuth
token working identically on REST and MCP — is preserved and tested
(access token used on `/mcp`, `/api/v1/modules`, and `/api/v1/today`
in one flow). The reasoning is documented in `src/oauth.js`,
`src/app.js`, and `docs/tenancy-and-auth.md`.

Related choices:

- **Canonical resource is the bare origin** `https://toolbox.txe.app`.
  The library treats an origin (empty-path) audience as covering every
  path, so one audience covers `/mcp` and `/api/v1/*`. Consequence:
  the RFC 9728 document is served at
  `/.well-known/oauth-protected-resource` (no `/mcp` suffix) — which
  is exactly the URL the provider's `WWW-Authenticate` challenge on
  `/mcp` names, so clients following the challenge find it.
- **Entry split:** the provider package imports `cloudflare:workers`,
  which exists only in the Workers runtime. To keep the app importable
  in plain Node (local dev + the whole test suite), the app moved to
  `src/app.js`; `src/index.js` remains the app entry (re-exporting
  `createApp`/`registry`, so existing importers are untouched), and a
  new `src/worker.js` — now `wrangler.toml`'s `main` — is the deployed
  entry that wraps the app with the provider. The local dev server
  therefore serves the app *without* the OAuth wrapper; OAuth is
  exercised by the test suite against the real provider (below).
- **OAuth grants live in KV, not `core_api_tokens`** — a deliberate
  deviation from the older design sketch in the docs (now corrected
  there). The provider owns its grant storage (hashed tokens, expiry,
  revocation); mirroring grants into the token table would have meant
  re-implementing it. Both credential kinds resolve to the same user
  at the same auth points, and module enablement gates both.

## How tb_ coexistence was proven

The provider only calls `resolveExternalToken` for tokens it did not
issue, and `tb_` tokens (no colons, wrong shape) always miss its
internal format check and KV lookup, so they reach the resolver. The
resolver validates them against `core_api_tokens` with the same
SHA-256 hash check as `authenticate()` and returns props
`{ userId, email }` with the origin audience. Regression tests in
`tests/oauth.test.js` run **through the real provider**: a `tb_` token
lists tools on `/mcp` (the same 9 enabled calories tools an OAuth
token gets) and reads `/api/v1/modules`; after the token is revoked in
the DB, the same request returns 401. A garbage bearer on `/mcp`
returns the provider's `401 { error: "invalid_token" }`, and a
bearer-less `/mcp` request returns 401 with
`WWW-Authenticate: Bearer realm="OAuth", resource_metadata="https://toolbox.txe.app/.well-known/oauth-protected-resource", scope="toolbox"`.

## KV stub surface

`src/local/kv-stub.js` (`createMemoryKv()`), verified against the
installed dist source — the complete surface the library uses:

- `get(key)` and `get(key, { type: "json" })`
- `put(key, value, { expirationTtl | expiration, metadata })`
- `delete(key)`
- `list({ prefix, limit, cursor })` →
  `{ keys: [{ name, metadata?, expiration? }], list_complete, cursor? }`

(No `getWithMetadata` anywhere in 1.4.0.) Expiry is honored lazily.
In the OAuth tests the stub is wired exactly like the D1 adapter:
`env = { DB, OAUTH_KV: createMemoryKv(), EMAIL: stub }`, requests go
to `provider.fetch(request, env, ctx)`. One test-only shim: the
provider package's `cloudflare:workers` import is resolved to a
minimal `WorkerEntrypoint` stub via a Node module hook
(`tests/cloudflare-workers-hook.mjs`), and `globalThis.Cloudflare` is
stubbed with the `global_fetch_strictly_public` flag the library
checks for CIMD (the same flag is now in `wrangler.toml`).

## What shipped

**Sessions (Part 1)** — `migrations/0004_sessions.sql`
(`core_sessions`, `core_magic_links.next`); `src/core/sessions.js`
(create/resolve/revoke, `tb_session` cookie: HttpOnly, Secure,
SameSite=Lax, Path=/, 30 days; `validateNextPath` allowlist `/tools`,
`/connect`, `/oauth/authorize`, query preserved, validated at store
and redirect time, invalid silently ignored). Verify sets the cookie
in all variants and redirects to a valid `next`; the token page is
otherwise byte-identical. `POST /auth/logout` revokes + clears.

**Account API** — `/api/v1/modules` and `/api/v1/tokens` accept a
bearer token (either kind) or the session cookie; cookie writes
require `X-Toolbox-Page: 1` (else `403 csrf_check_failed`). Tokens:
list (metadata only), mint (plaintext once, `201`), revoke
(idempotent; cross-tenant/nonexistent → `404 token_not_found`).

**Pages (Part 2)** — new `GET /connect` (`src/core/connect-page.js`):
server-rendered per session state — sign-in form (magic link with the
continuation it was given) or the account view (email, module
toggles, token list + revoke, create-token form showing the token
once, sign-out). `/tools` now tries the session first and keeps the
paste/fragment flow as fallback; the page still contains no
`localStorage`/`document.cookie` usage (existing test asserts it).

**OAuth (Part 3)** — `src/oauth.js`: provider config
(`authorizeEndpoint /oauth/authorize`, `tokenEndpoint /oauth/token`,
`clientRegistrationEndpoint /oauth/register`, CIMD enabled,
`scopesSupported ["toolbox", "offline_access"]`,
`requiredScopes ["toolbox"]`). The authorize endpoint is session-gated:
signed out → 302 to `/connect?next=<full authorize URL>`; the
continuation survives the magic-link round trip (tested end to end)
and lands back on `/oauth/authorize`. Signed in → consent page
(client name, CIMD domain or "not verified", redirect host, loopback
warning, account email, enabled module names, per-scope checkboxes)
built on the library's `describeConsent`/`beginConsent` transaction;
approve → `approveConsent` + `completeAuthorization` with props
`{ userId, email }`; deny → the library's redirect with
`error=access_denied`. Errors that carry a validated redirect are
redirected; others render a local error page.

**Infra (Part 4)** — `wrangler.toml`: `[[kv_namespaces]]` binding
`OAUTH_KV` with placeholder id `REPLACE_WITH_REAL_KV_NAMESPACE_ID`
(resolved at deploy time like `database_id`) and
`compatibility_flags = ["global_fetch_strictly_public"]` (CIMD).
`scripts/setup-infra.sh`: new step 3 of 7 creates `toolbox-oauth`
only if missing (list-then-create, id written to the toml only when
different; `--dry-run` prints would-run lines, verified). 
`.github/workflows/deploy.yml`: "Resolve KV namespace id by title"
step mirroring the D1 step, failing loudly if Setup hasn't run.

## Tests

73 total, all green: 51 existing (untouched) + `tests/sessions.test.js`
(13) + `tests/oauth.test.js` (9) covering discovery shapes, the 401
challenge, DCR, the full code+PKCE flow (consent → exchange → `/mcp`
tools/list returning exactly the 9 calories tools → REST → refresh
grant), deny, the signed-out continuation, and the `tb_` regression.
Two expectations were corrected against observed library behavior
during development: DCR client ids are opaque 16-char strings (not
UUIDs), and `token_type` is returned lowercase (`bearer`, valid per
RFC 6749 case-insensitivity).

## Decisions worth Pip's review

1. **apiRoute fronts `/mcp` only** (rationale above) — the one place
   I departed from the task's stated preference, to protect the
   cookie-auth requirement in the same task.
2. **`src/worker.js` is the deployed entry**; `wrangler.toml` `main`
   changed accordingly. Local dev has no OAuth endpoints (the app
   only); production and tests run the real provider.
3. **Deploy prerequisite:** the `toolbox-oauth` KV namespace must
   exist before the first deploy of this code — the Setup workflow
   (which auto-runs when `wrangler.toml`/setup paths change on main)
   creates it, and Deploy now fails loudly if it's missing. The
   Cloudflare API token also needs **Workers KV Storage edit**
   permission (README updated); worth confirming the org token has it
   before merging.
4. **Consent scope checkboxes** default to the requested scopes
   (intersected with the supported list); a user can uncheck
   everything and approve, producing a grant with no scopes — the
   token exchange then can't satisfy `requiredScopes`. Harmless but
   slightly awkward UX; left as-is for v1.
5. Refresh tokens: 1.4.0 issues them on code exchange by default
   (30-day TTL) regardless of `offline_access`; the scope is still
   advertised and grantable. Noted in the docs.

## Files changed

New: `migrations/0004_sessions.sql`, `src/app.js`, `src/oauth.js`,
`src/worker.js`, `src/core/sessions.js`, `src/core/connect-page.js`,
`src/local/kv-stub.js`, `tests/sessions.test.js`,
`tests/oauth.test.js`, `tests/cloudflare-workers-hook.mjs`,
`tests/stubs/cloudflare-workers.mjs`, `OAUTH_REPORT.md`.
Modified: `src/index.js`, `src/core/auth.js`,
`src/core/magic-links.js`, `src/core/tools-page.js`, `package.json`,
`package-lock.json`, `wrangler.toml`, `scripts/setup-infra.sh`,
`.github/workflows/deploy.yml`, `docs/tenancy-and-auth.md`,
`docs/infrastructure.md`, `README.md`.
(23 files, +2102/−307 vs `main` before this report.)
