# Tenancy & Auth Design

## Tenancy model

Toolbox is multi-tenant from the first commit. The rules are absolute:

1. **Every user-data table carries `user_id`.** Core tables
   (`core_users`, `core_api_tokens`, `core_user_tools`) and every module
   table (`cal_entries`, `cal_weights`, `cal_settings`,
   `cal_idempotency`, and future `task_*` / `exp_*` / `maint_*`).
2. **Every query is scoped by the authenticated user's id.** Handlers get
   the user from the auth context, never from request input. There is no
   `user_id` field in any request or response body — the tenant is
   implied by auth.
3. **Cross-tenant access is indistinguishable from absence.** Asking for
   another user's entry by id returns `404 entry_not_found`, exactly like
   a nonexistent id. Lists, totals, ranges, weights, settings, and
   `undo_last` only ever operate on the caller's own rows.
4. **Idempotency keys are per-user** (the idempotency table's primary key
   includes `user_id`), so two users can reuse the same key safely.
5. **The one exception is shared reference data.** `cal_foods_cache`
   holds public nutrition facts keyed by UPC / normalized name. It
   contains no user data and is deliberately global so all users benefit
   from one cache.
6. **Pre-auth data is keyed by email, not user_id.** `core_magic_links`
   (magic-link sign-in) exists before a user does: rows are keyed by the
   email address the link was sent to, and verification find-or-creates
   the user. It holds no user data beyond that email and the request IP.

These rules are enforced by tests in `tests/isolation.test.js` (user B
gets empty results everywhere and 404s on user A's ids, including via
MCP). Those tests are load-bearing: a cross-tenant leak in health or
finance data is the one trust-ending bug class in this product, and the
tests must never be deleted or weakened.

## Tool enablement

`core_user_tools(user_id, tool_key, enabled)` records which modules a
user has turned on. Enablement gates everything:

- MCP `tools/list` includes only enabled modules' tools.
- MCP `tools/call` for a disabled module's tool returns an error.
- REST routes of a disabled module return `404 tool_not_enabled`.
- `GET /api/v1/tools` reports each module's `implemented` and `enabled`
  state for the caller.

### Managing enablement

- `GET /api/v1/modules` (authenticated) returns the full module
  catalogue for the caller:
  `{ "modules": [{ "key", "name", "description", "implemented", "enabled" }] }`.
  `name`/`description` come from the module definitions; `enabled` is
  this user's state.
- `PATCH /api/v1/modules` (authenticated) with
  `{ "key": "<module key>", "enabled": true|false }` toggles one module
  for the caller and returns the updated entry as `{ "module": {...} }`.
  It is idempotent. An unknown key is a `404 module_not_found`; a
  malformed body is a `400 validation_error`. The tenant is always the
  token's user — there is no way to toggle another user's modules.
- `GET /tools` is a public page (it serves only a static shell; all
  data flows through the authenticated endpoints above). When the
  browser is signed in, the page loads through the session cookie (see
  "Browser sessions"); otherwise the user pastes their bearer token,
  or arrives with it in the URL fragment (`/tools#token=...`, which
  the magic-link verify page links to; the fragment is never sent to
  the server). The page lists one checkbox per module and PATCHes on
  toggle. A pasted token lives only in page memory — no web storage,
  and the page never reads or writes cookies itself.

### New-user default

A user created at magic-link verify starts with the `calories` module
enabled, so a first sign-in never lands on an empty tool list. The
default is applied exactly once, at user creation; verifying again
later never resets or re-enables anything the user has since changed.

## Authentication

There are three credential kinds, all resolving to the same user, and
module enablement (above) is the only permission layer for all of
them:

1. **Bearer tokens** (`tb_…`) — the original API credential, resolved
   by `authenticate()` in `src/core/auth.js`.
2. **OAuth 2.1 access tokens** — issued by the OAuth provider
   (below); accepted everywhere a bearer token is.
3. **Browser sessions** — a cookie for the account pages, accepted
   only by the account endpoints (`/api/v1/modules`, `/api/v1/tokens`).

The public routes are `GET /health`, `POST /auth/magic-link`,
`GET /auth/verify`, `POST /auth/logout`, `GET /tools`, and
`GET /connect` (page shells that hold no user data themselves; all
data flows through the authenticated endpoints).

### Bearer tokens

- Each user has one or more API tokens in `core_api_tokens`. Only the
  SHA-256 hash of a token is stored; the plaintext is shown once, when
  issued.
- Requests send `Authorization: Bearer <token>`. Missing or unknown
  tokens return `401` with the standard error shape
  (`{ "error": { "code": "unauthorized", "message": "..." } }`).
- Tokens can be revoked by setting `revoked_at`.
- `authenticate()` only resolves token → user. It does not care how the
  token was issued, and nothing downstream changes when a new issuance
  path is added.

### Magic-link sign-in (the product's auth UX)

There are no passwords. Email is the identity proof
(`src/core/magic-links.js`, migration `0003_magic_links.sql`):

1. `POST /auth/magic-link` with `{ "email": "..." }`. For any
   well-formed email the response is always the same generic
   `200 { "ok": true }`, whether or not an account exists — the endpoint
   cannot be used to enumerate users. (A malformed email is a `400`;
   that leaks nothing.)
2. A single-use token (`ml_` + 256 bits of randomness) is created; only
   its SHA-256 hash is stored in `core_magic_links`, with a 15-minute
   expiry. The plaintext travels only in the emailed link
   (`https://toolbox.txe.app/auth/verify?token=...`), sent from
   `auth@txe.app` via the Cloudflare Email Sending binding
   (`env.EMAIL`; without the binding, local dev logs the link to the
   console instead). The token never appears in an API response.
3. Rate limits: at most 5 links per email per hour and 20 per request
   IP per hour. Over the limit the response is still the generic 200,
   but nothing is created or sent.
4. `GET /auth/verify?token=...` hashes and looks up the token. Unknown,
   expired, and already-used tokens all get the same error page
   ("invalid or expired", no oracle detail). On success the link is
   marked used (single use, claimed atomically), the user is found by
   email in `core_users` or created (name = email local part; emails
   are unique case-insensitively, and creation is
   `INSERT ... ON CONFLICT DO NOTHING` then re-select, so concurrent
   verifies or invite accepts for one email yield one account), and a
   normal API token is issued via `issueToken()` with label
   `magic-link`, shown exactly once: an HTML page with copy-paste
   instructions for the assistant's config, or JSON
   (`{ ok, email, token }`) when the request asks for JSON
   (`Accept: application/json`). JSON errors use the standard error
   shape (`invalid_magic_link`). (With
   `Accept: application/json` the verify response is JSON instead —
   `{ ok, email, token }` — for programmatic clients; the error cases
   return the standard error shape with code `invalid_magic_link`.)
   If the verify created the user, the `calories` module is enabled
   for them by default (see "New-user default" above), and the HTML
   page links to `/tools#token=<the issued token>` ("Choose your
   tools") so they can adjust module enablement right away.
5. Verify **also starts a browser session** (below) and sets its
   cookie on the response — the token page is otherwise unchanged.
6. `POST /auth/magic-link` accepts an optional `next`: a same-origin
   continuation path, stored on the link row. When present and valid,
   verify responds with a redirect to it (with the session cookie)
   instead of the token page. `next` is validated at store time and
   again at redirect time by `validateNextPath`
   (`src/core/sessions.js`): it must be a path beginning with a single
   `/` whose pathname is exactly `/tools`, `/connect`, or
   `/oauth/authorize` (query string preserved — the OAuth continuation
   needs it). Anything else is silently treated as absent; it never
   changes the generic request response.

Tokens are also still issued out-of-band for local dev
(`src/local/seed.js`).

### Browser sessions

For the browser pages (`/connect`, `/tools`), a session replaces the
pasted token (`src/core/sessions.js`, migration `0004_sessions.sql`):

- A session is a random token (`ts_` + 256 bits); only its SHA-256
  hash is stored in `core_sessions`, with a 30-day expiry and a
  `revoked_at` for logout. Sessions are created only by magic-link
  verify.
- The cookie is `tb_session`: `HttpOnly; Secure; SameSite=Lax;
  Path=/`, 30-day `Max-Age`.
- `POST /auth/logout` revokes the current session and clears the
  cookie. It is idempotent and needs no auth (a stale cookie must
  always be clearable).
- The account endpoints accept the session cookie in place of a
  bearer token. As a CSRF guard, non-GET requests authenticated by
  cookie must carry the header `X-Toolbox-Page: 1` (the pages set it;
  `SameSite=Lax` is the second layer). Bearer-authenticated requests
  are unaffected. Sessions are **not** accepted on module routes or
  `/mcp` — those are API surfaces, not browser ones.

### Account endpoints: API token management

`GET /api/v1/tokens` lists the caller's tokens as
`{ "tokens": [{ "id", "label", "created_at", "revoked_at" }] }` —
metadata only, never any token material (only hashes exist server-side
anyway). `POST /api/v1/tokens` with `{ "label": "..." }` (optional,
default `"api"`, max 80 chars) mints a `tb_` token and returns the
plaintext exactly once, in that `201` response.
`DELETE /api/v1/tokens/<id>` revokes one of the caller's tokens; it is
idempotent, and another user's id returns `404 token_not_found`, like
any nonexistent id. These endpoints accept either a bearer token or
the session cookie (with the CSRF header rule above). The tenant is
always the credential's user.

`GET /connect` is the account page: signed out, it renders the email
form (which requests a magic link with `next=/connect`, or with the
continuation it was given); signed in, it renders the user's email,
the module toggles, the token list with revoke buttons, and a
create-token form.

### OAuth 2.1 (directory-listed MCP clients)

OAuth is a protocol wrapper around the same sign-in, for MCP clients
(Claude, ChatGPT) that connect via OAuth instead of a pasted token. It
is implemented with Cloudflare's official
`@cloudflare/workers-oauth-provider` (pinned in `package.json`); the
protocol is the library's, the integration is `src/oauth.js`, and the
deployed entry is `src/worker.js`. Grants live in the `OAUTH_KV`
namespace (hashed tokens, encrypted props, managed by the library).

- **Endpoints**: authorize `GET|POST /oauth/authorize` (ours, in the
  default handler), token `POST /oauth/token`, registration
  `POST /oauth/register` (dynamic client registration), plus client ID
  metadata documents (CIMD). Discovery:
  `GET /.well-known/oauth-authorization-server`; RFC 9728 resource
  metadata: `GET /.well-known/oauth-protected-resource`. The
  canonical resource is the bare origin (`https://toolbox.txe.app`),
  whose audience covers every path.
- **Topology**: the provider fronts `/mcp` only, so an
  unauthenticated MCP request gets the provider's `401` with a
  `WWW-Authenticate` challenge naming the resource metadata — where
  MCP clients start sign-in. REST accepts OAuth tokens at the app
  layer (`env.OAUTH_PROVIDER.unwrapToken` in `src/app.js`), so an
  OAuth token works identically on `/api/v1/*` and `/mcp` without the
  provider's challenge shadowing the cookie-authenticated account
  endpoints.
- **Sign-in inside OAuth is the magic link**: with no browser session,
  `/oauth/authorize` redirects to `/connect` with the full authorize
  URL as the continuation; it travels through the magic link's `next`
  (above) and verify lands the browser back on `/oauth/authorize`
  with a session. With a session, the authorize endpoint renders a
  consent page (client name from its registration/CIMD metadata, the
  requested scopes, the account email, and the currently enabled
  modules). Approve completes the authorization; deny redirects to
  the client with `error=access_denied`.
- **Grant props** are `{ "userId", "uid", "email" }`. `uid` is the
  user's immutable random identifier (`core_users.uid`, migration
  0015). `core_users.id` can be reused after an account is deleted and
  grant cleanup in KV is best-effort, so a grant resolves only when its
  `uid` matches the row that currently holds `userId`
  (`userForGrantProps` in `src/core/auth.js`, used by the `/mcp` API
  handler, REST's OAuth path and the token-refresh callback). On a
  mismatch, `/mcp` and REST answer `401` and a refresh answers
  `invalid_grant`, which revokes the grant. Grants issued before
  0015 carry no `uid`; `acceptLegacyGrant` decides whether they still
  resolve (currently: only for accounts that existed before 0015,
  `uid_backfilled = 1`), and an accepted one gains the `uid` at its
  next refresh. The API handler then runs the app's post-auth
  surface; module enablement remains the permission layer.
- **Scopes**: `toolbox` (required — the suite is one resource) and
  `offline_access` (refresh tokens; the library also issues refresh
  tokens on code exchange by default). Per-module scopes were
  considered and rejected: enablement already gates modules per user,
  for every credential kind.
- **`tb_` coexistence (hard rule)**: existing bearer tokens keep
  working on `/mcp` and `/api/v1/*` exactly as before. They are not
  in the provider's token format, so the provider passes them to
  `resolveExternalToken`, which validates them against
  `core_api_tokens` (same hash check as `authenticate()`) and returns
  the same props shape. Revoked tokens fail there too. This is
  covered by an explicit regression test in `tests/oauth.test.js`.

One expectation from the earlier design sketch did **not** survive
contact with the library, deliberately: OAuth access tokens are not
minted into `core_api_tokens`. The provider keeps its own grants in
KV (hashed, with expiry and revocation built in); forcing them into
the token table would have meant re-implementing the provider's
storage. `core_api_tokens` remains the home of human-issued `tb_`
tokens, and both kinds resolve to the same user at the same auth
points.

## Appendix: deployment notes and decisions (ported from the archived build reports)

This section was moved in from the point-in-time reports now archived
under `docs/history/`. Where it disagrees with an earlier section of
this file, this section is the correction.

### OAuth: why the topology is what it is

- **The provider fronts `/mcp` only (`apiRoute: "/mcp"`).** The library
  can front several routes, but it answers a request that carries no
  bearer token with its own 401 challenge before any handler runs. The
  account endpoints (`/api/v1/modules`, `/api/v1/tokens`, ...) must
  accept the browser session cookie with no `Authorization` header, so
  fronting `/api/v1/*` would make cookie sign-in impossible. REST gets
  OAuth support at the app layer instead (`env.OAUTH_PROVIDER
  .unwrapToken`), and one OAuth token still works identically on
  `/mcp` and `/api/v1/*`.
- **The canonical resource is the deployment's own origin, not a fixed
  production URL.** `src/oauth.js` derives it from the `APP_BASE_URL`
  var (default `https://toolbox.txe.app`). This corrects the
  "canonical resource is the bare origin (`https://toolbox.txe.app`)"
  wording in the OAuth section above: the library also checks a
  token's audience against the actual request URL, so a pinned
  production origin made every `/mcp` call 401 on staging. Each
  deployment is its own resource server; staging tokens are valid only
  on staging and production tokens only on production. Every
  deployment must therefore set `APP_BASE_URL` to its own origin.
- **Entry split.** The provider package imports `cloudflare:workers`,
  which exists only in the Workers runtime. To keep the app importable
  in plain Node (local dev and the test suite), the application lives
  in `src/app.js`, `src/index.js` is the app-only entry, and
  `src/worker.js` (wrangler `main`) wraps the app with the provider.
  `npm run dev` therefore has no OAuth endpoints; `npm run dev:full`
  serves the real `src/worker.js` locally with an in-memory KV stub,
  and the OAuth tests drive the real provider against the same stub.
- **Grants live in KV, not `core_api_tokens`.** The comments in
  `src/core/auth.js` and `migrations/0001_core.sql` that say OAuth
  access tokens will be minted into `core_api_tokens` describe an
  earlier design sketch and are stale. The migration is applied and
  immutable, so the correction lives here; `core_api_tokens` holds only
  human-issued `tb_` tokens. The provider keys grants
  `grant:<userId>:<grantId>` and tokens
  `token:<userId>:<grantId>:<tokenId>` in `OAUTH_KV`; account deletion
  enumerates and removes both prefixes.

### Signups, invites and the admin role

- **Gating rule.** At magic-link verify (the one place accounts come
  into existence) creating an account for a new email is allowed when
  `signups_enabled` is `true` **or** a pending invite exists for that
  email (not accepted, not revoked, not expired). Otherwise the refusal
  is the same 403 `signups_disabled` as ever. Existing users never hit
  the check, and verify does not consume the invite.
- **Invites** (`src/core/invites.js`, `core_invites`): `inv_` tokens
  with only a SHA-256 hash stored, 30-day expiry, status derived from
  timestamps rather than stored. Admins invite in batches (cap 100) and
  can resend (revoke-and-replace) or revoke. Acceptance
  (`GET /invite/:token`, `POST /invite/:token/accept`) find-or-creates
  the account (calories enabled for a new one), claims the invite
  atomically, starts a session and lands on `/account`. Unknown,
  expired, revoked and accepted tokens all get the same generic error
  page.
- **Admin.** `core_users.is_admin` is set when the signing-in email
  matches `ADMIN_EMAIL` (a Worker secret, never committed; at magic-link verify, and on invite
  acceptance). Non-admin users get `404` on every admin surface,
  anonymous callers `401`, and admin is never exposed over MCP. Admin
  settings (`signups_enabled`, `service_paused`, `daily_call_cap`) are
  kill switches: a paused service returns `503` for everything except
  the admin endpoints and `/health`; the daily cap (per user, Denver
  day, admins exempt) returns `429 daily_cap_exceeded`.

### Account deletion

`DELETE /api/v1/account` removes every user-data table keyed by
`user_id` (the table list lives in `src/core/account.js`; any new
module's user tables must be added there), then `core_magic_links` by
email, then the user's OAuth grants and tokens from KV, then the
`core_users` row. `cal_foods_cache` is shared public data and is never
touched. The KV cleanup is best-effort: KV list is eventually
consistent and has no transactions, so failures are logged (user id and
counts only) and swallowed so a KV hiccup cannot strand a
half-deleted account. A surviving grant cannot reach anyone else even
if a later account is given the same id: grants are bound to the
user's `uid` (see Grant props above), and the next refresh of a
surviving grant revokes it.
