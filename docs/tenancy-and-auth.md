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
  "Browser sessions"); otherwise the user pastes their bearer token. No token is ever read
  from (or placed in) a URL or fragment: history and sync would keep
  it. The page lists one checkbox per module and PATCHes on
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
`GET /auth/verify`, `POST /auth/verify`, `POST /auth/logout`, `GET /tools`, and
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
- Tokens may expire: `core_api_tokens.expires_at` (migration
  `0016_token_expiry.sql`) is nullable, `NULL` meaning never (every
  token minted before the migration). `authenticate()` refuses a token
  whose `expires_at` is at or before now, with the same `401
  invalid token` as an unknown or revoked one. The OAuth provider's
  `resolveExternalToken` (`src/oauth.js`) applies the same predicate,
  so an expired `tb_` token is refused on `/mcp` and REST alike.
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
4. `GET /auth/verify?token=...` hashes and looks up the token but does
   **not** claim it, create a session, or issue anything: mail
   security scanners (Outlook Safe Links, Mimecast, ...) pre-fetch GET
   links, and a GET that consumed the link would burn it or hand the
   scanner the session. It renders a "Continue signing in as <email>"
   page whose form `POST`s the token to `/auth/verify` (the same
   GET-page / POST-accept pattern as invites). Unknown, expired, and
   already-used tokens all get the same error page ("invalid or
   expired", no oracle detail). Any number of GETs leave the link
   redeemable. With `Accept: application/json` the GET returns
   `{ ok, email, redeem: { method, path } }` (still without claiming).
   `POST /auth/verify` redeems: the token is read from a form field
   (`application/x-www-form-urlencoded`, what the page posts) or a JSON
   body (`{ "token": "ml_..." }`). On success the link is marked used
   (single use, claimed atomically), the user is found by email in
   `core_users` or created (name = email local part), and a normal API
   token is issued via `issueToken()` with label `magic-link`, shown
   exactly once: an HTML page with copy-paste instructions for the
   assistant's config, or JSON (`{ ok, email, token }`) when the
   request asks for JSON (`Accept: application/json`). **Programmatic
   clients** therefore `GET` the emailed link only if they want to
   validate it, and `POST /auth/verify` with `Content-Type:
   application/json`, `Accept: application/json` and `{ "token": ... }`
   to sign in. JSON errors use the standard error shape
   (`invalid_magic_link`). Both responses are `Cache-Control: no-store`.
   If the verify created the user, the `calories` module is enabled
   for them by default (see "New-user default" above), and the HTML
   page links to plain `/tools` ("Choose your tools"; the session
   cookie signs that page in) so they can adjust module enablement
   right away.
   **A token is minted only when it is displayed**: the JSON response
   and the no-`next` token page. A redemption with a `next`
   continuation creates the session and redirects, and mints no
   `tb_` token at all (an unshown token would be a live credential
   nobody holds). Magic-link tokens expire after 90 days
   (`MAGIC_LINK_TOKEN_TTL_DAYS`); the page and the JSON response
   (`expires_at`) say when.
5. Redeeming **also starts a browser session** (below) and sets its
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
`{ "tokens": [{ "id", "label", "created_at", "last_used_at", "revoked_at", "expires_at" }] }` —
metadata only, never any token material (only hashes exist server-side
anyway). `POST /api/v1/tokens` with `{ "label": "..." }` (optional,
default `"api"`, max 80 chars) mints a `tb_` token and returns the
plaintext exactly once, in that `201` response, together with
`expires_at`. The body may also carry an optional expiry, either
`"expires_in_days": <integer 1–3650>` or `"expires_at": "<future
ISO-8601 timestamp, within 3650 days>"` (not both); omitted means the
token never expires. Anything else is a `400 validation_error`.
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
- **Grant props** are `{ "userId", "email" }`. The API handler
  resolves the user from `userId` and runs the app's post-auth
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
