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

- `GET /api/v1/modules` (a data credential or the session) returns the
  full module catalogue for the caller:
  `{ "modules": [{ "key", "name", "description", "implemented", "available", "enabled" }] }`.
  `name`/`description` come from the module definitions; `enabled` is
  this user's effective state. `available` is false while a
  `module:<key>` gate flag exists and resolves off for this user —
  the module cannot be enabled until the gate opens — and true when
  no such flag exists or the flag resolves on.
- `PATCH /api/v1/modules` (**browser session only**, with the
  `X-Toolbox-Page` header) with
  `{ "key": "<module key>", "enabled": true|false }` toggles one module
  for the caller and returns the updated entry as `{ "module": {...} }`.
  The returned `enabled` is the *effective* state, not merely the
  requested toggle: the gate can hold it at false even when the
  caller's stored toggle is on. Enabling a module whose gate flag
  resolves off for the caller is refused with a
  `400 module_not_available` and stores nothing; disabling is always
  allowed. It is idempotent. An unknown key is a
  `404 module_not_found`; a malformed body is a `400 validation_error`.
  The tenant is always the token's user — there is no way to toggle
  another user's modules.
- `GET /tools` is a public page (it serves only a static shell; all
  data flows through the authenticated endpoints above). When the
  browser is signed in, the page loads through the session cookie (see
  "Browser sessions"); otherwise the user pastes their bearer token. No token is ever read
  from (or placed in) a URL or fragment: history and sync would keep
  it. The page lists one checkbox per module and PATCHes on
  toggle. A pasted token lives only in page memory — no web storage,
  and the page never reads or writes cookies itself. A pasted token is
  **read-only** (it can list modules, nothing more): toggling and
  token management need the session, and verify always starts one.

### New-user default

A user created at magic-link verify starts with the `calories` module
enabled, so a first sign-in never lands on an empty tool list. The
default is applied exactly once, at user creation; verifying again
later never resets or re-enables anything the user has since changed.

## Authentication

There are three credential kinds, all resolving to the same user, but
they are NOT interchangeable (issue #39, #56):

1. **Bearer tokens** (`tb_…`) — the original API credential, resolved
   by `authenticate()` in `src/core/auth.js`. Data plane only.
2. **OAuth 2.1 access tokens** — issued by the OAuth provider
   (below). Data plane only, and only with the `toolbox` scope and
   this deployment's audience.
3. **Browser sessions** — a cookie for the pages. The ONLY credential
   for the account, token-management, module-toggle and admin
   endpoints.

Dynamic client registration and client ID metadata documents are
open, so any client a user approves once holds a token. That is why
OAuth (and `tb_`) credentials are confined to the **data plane**: a
connected assistant cannot persist itself by minting a never-expiring
token, delete the account, change module enablement, or take over the
owner's admin plane.

### The route table and auth classes

`src/app.js` builds one route table (`src/core/routes.js`). Every
entry is `{ method, path | pattern, auth, handler }` and `auth`
DECLARES the class; nothing depends on where a branch sits. A request
is matched to exactly one route (a test asserts no two routes claim
the same request), and the declared class alone decides which
credentials may reach it:

| Class | Accepts | Routes |
| --- | --- | --- |
| `public` | no credential | `GET /health`, `POST /auth/magic-link`, `GET` + `POST /auth/verify`, `POST /auth/logout`, `POST /invite/:token/accept`, `GET /invite/:token`, the page shells `GET /`, `/account`, `/tools`, `/connect`, `/admin`, `/docs`, `/llms.txt`, and `GET /__test__/outbox` only when `TEST_OUTBOX=1` |
| `session` | the browser session cookie only; non-GET also needs `X-Toolbox-Page: 1` | `GET\|POST /api/v1/tokens`, `DELETE /api/v1/tokens/:id`, `PATCH /api/v1/modules`, `/api/v1/account` and `/api/v1/account/*` |
| `session`\|`data` | either | `GET /api/v1/modules`, `GET /api/v1/flags` (the pages read them with the cookie, assistants with a token) |
| `data` | a `tb_` token, or an OAuth token with the `toolbox` scope and this deployment's audience; never the cookie | `/mcp`, `GET /api/v1/tools`, every module REST route (plus the module-enablement gate), and `POST /api/v1/feedback` (a core route, not a module route: gated by the `feedback` feature flag, not by module enablement) |
| `admin` | session + `is_admin`; never any bearer | `/api/v1/admin/*` |

The public page shells hold no user data: each renders per the
caller's session or gates inside its own handler (`/admin` is 404 for
non-admins). The exact public set is pinned by a test
(`tests/routes.test.js`); adding a public route is a deliberate edit
there. (The provider's own public endpoints, `/oauth/*` and
`/.well-known/*`, are served before the app and are outside this
table; `/oauth/authorize` is session-gated by `src/oauth.js`.) Unknown paths answer `401` without a credential and a `404
route_not_found` with a data credential, so they never confirm which
paths exist.

**Decision: `tb_` tokens do not keep account or admin powers.** A
`tb_` token is what gets pasted into an assistant's connector config;
if it could mint tokens, delete the account or call the admin API, one
leaked config would be a full account (and, for the owner, service)
takeover. So tokens are data-plane credentials like OAuth tokens, and
the account, token, module-toggle and admin endpoints are
session-only. A bearer on those routes is `401 unauthorized` (even the
owner's own, valid `tb_` token), and an OAuth token likewise. A
programmatic admin workflow (e.g. debugging the service over REST) no
longer works with a plain token; the intended replacement is a
separate, explicitly admin-scoped credential type that is never handed
to an assistant. That needs a schema change (a scope column on
`core_api_tokens`) and is tracked as a follow-up.

The OAuth `toolbox` scope is enforced by the app, not the provider:
`requiredScopes` on the provider does not block `/mcp` for a grant
approved without it (reproduced against `@cloudflare/workers-oauth-provider`
1.4.0). `apiHandler` in `src/oauth.js` (the `/mcp` path) and
`userFromOAuthToken` in `src/app.js` (the REST path) both require
`toolbox` and answer `403 insufficient_scope` with a
`WWW-Authenticate: Bearer error="insufficient_scope"` challenge so
clients can re-authorize. The REST path also checks the token's
audience against the deployment's own origin (`resourceFromEnv`).

### Failed-auth logging and throttling (#89)

Unauthenticated callers must not be able to grow `core_request_log` or
D1 write volume without limit, and `/auth`, `/invite` and `/mcp` need a
per-client limit that the per-user daily call cap (which skips failed
auth, and exempts admins) does not give. `src/core/throttle.js` does
both; the numbers are constants at the top of that file.

- **Log bound.** Each failed API authentication on the app (REST, and
  `/mcp` in the app-only dev entry) used to write one row. Now, per isolate per minute, a client gets at most
  5 rows, then one `auth_suppressed` summary row, then none; and all
  clients together get at most 120 rows. 1,000 failures from one client
  write 7 rows (`tests/failed-auth-throttle.test.js`).
- **Throttle.** After 30 failed API credentials (`401`s on a `tb_` token or a
  non-provider-shaped bearer) from one client in a minute, further failures are answered `429 rate_limited` with
  `Retry-After: 60` instead of `401` (one `auth_throttled` summary row
  is written when it trips). A request that **authenticates** is never
  throttled, so a noisy client cannot lock its own valid token out. Only a
  failed credential (`401`) counts: a `tb_` token that failed its lookup, or
  any bearer that is not shaped like a provider-issued token. A bearer
  sent to a session-only or admin route is refused without a lookup and
  is not counted. The count applies to every path
  (an unmatched route runs the same token lookup as `/api/v1/*`); only the
  log rows are limited to `/api/v1/*` and `/mcp`. A request with no
  `Authorization` header does not count (it guesses nothing, and the
  `/tools` page makes one on every anonymous load); it is still bounded by
  the log bound. A valid token with the
  wrong scope or plane (`403`, with its re-authorize challenge), a server
  fault, and an expired or revoked provider-shaped OAuth access token
  (`userId:grantId:secret`; it needs its `401` to refresh, and hosted
  connectors share egress IPs) keep their
  own response and are only subject to the log bound.
  `/auth/magic-link`, `/auth/verify` and `/invite/*` (not logout: it
  guesses nothing, and a stale cookie must always be clearable) share a budget of 60 requests per client per
  minute, then `429` (a page for the browser-facing `/auth/verify` and
  `/invite/*` requests, with `Retry-After`; JSON for `POST /auth/magic-link`
  and for any request that asks for JSON). Magic-link sending keeps its own per-email and
  per-IP limits (see above).
- **Deployed entry.** The OAuth provider authenticates `/mcp` itself, so
  a bad bearer there never reaches the app's auth path and writes no
  request-log row. A `401` for a credential that cannot be refreshed (a
  `tb_` token, which the provider checks against D1, or any bearer not
  shaped like a provider token) counts toward the same per-client budget
  as REST and becomes `429` once over it (`guardProvider` in
  `src/core/throttle.js`). A `401` for a provider-shaped token
  (`userId:grantId:secret`) or for no `Authorization` header is
  deliberately **not** counted or rewritten: it costs KV reads only, a
  `429` in place of the provider's `401` + `WWW-Authenticate` challenge
  would stop a client with an expired token from refreshing, and hosted
  MCP connectors share egress IPs, so one bad client could do that to the
  others. A broader per-client cap on `/mcp` belongs in a Cloudflare WAF
  rate-limiting rule (not in this repo). `src/worker.js` also puts the
  open `/oauth/register` endpoint (it writes to KV) under its own
  per-client budget of the same size (`429`), kept separate from the
  public sign-in and invite budget so a registration flood cannot lock
  the same IP out of sign-in. `/oauth/token` is deliberately not budgeted:
  hosted connectors refresh tokens from shared egress IPs, and a `429` in
  the app's error shape is not an RFC 6749 token error.
- **What the throttle is and is not.** The `429` is a client signal and
  a bound on log and D1 *writes* (the log bound); it is not a load
  limiter. The throttle decision follows the credential check, so a
  throttled request still costs one D1 token lookup (and, for a non-`tb_`
  bearer, one KV read), and only a provider-shaped OAuth bearer is never
  answered `429` (see above). Capping read load on `/api/v1/*` and `/mcp` is the job of
  an edge rule (Cloudflare WAF rate limiting, not in this repo). The
  decision is deliberately *after* the credential check, not before it:
  a valid token from a noisy shared IP must never be locked out, which a
  count-first pre-check would do. The provider-shaped exemption is by
  shape only (`x:y:z` is never counted, issued or not), so the throttle
  is trivially evadable by that shape and is not a hard limit: the log
  bound still holds for those requests, and the WAF rule is the real cap.
  A full counter table fails open (new clients are not admitted and so are
  never throttled), pinned by a test.
- **"Client"** is the caller's IP from `readClientIp` (`src/core/config.js`,
  the same source the magic-link limits use: `cf-connecting-ip` when
  deployed; with `TRUST_X_FORWARDED_FOR=1` and a local `APP_BASE_URL`,
  only the proxy's `x-forwarded-for`), IPv6 reduced to its /64 and an IPv4-mapped address (any of its three textual forms) keyed as the IPv4, kept in
  memory only: the log has no IP column and never stores one. A request
  without one (local dev, tests) is never throttled.
- **Scope of the in-code counters.** They are per isolate, and Workers
  run many isolates, so they are a backstop that bounds the worst case
  per isolate, not a global limit. The cross-isolate mechanism is the
  Workers Rate Limiting binding: when `env.AUTH_RATE_LIMIT` is bound it
  adds a cross-isolate check on top of the in-isolate counters, which
  still apply, so it can only tighten the limits (keys `fail:<client>`,
  `pub:<client>` and `reg:<client>` (the `/oauth/register` budget), one
  shared limit/period from its config, so a `limit` set to tighten failed
  auth also caps registration); any
  binding error fails open. The binding stanza is in `docs/infrastructure.md`; it is not
  declared yet (wrangler config needs the owner's review, and the
  `namespace_id` must be unique in the account).
- Cloudflare WAF rate-limiting rules at the edge are the other option
  and are not in this repo; the per-client limits above are what the
  code guarantees on its own.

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
   (`env.EMAIL`). Without the binding, the link (sign-in or invite) is
   logged to the console only when `APP_BASE_URL` is a local origin
   (localhost, 127.0.0.1, [::1], *.localhost) or
   `ALLOW_LOG_SIGNIN_LINKS=1` is set; anywhere else a loud error
   without the link or email is logged instead, because deployed
   console output goes to Workers Logs (issue #79). The token never
   appears in an API response.
3. Rate limits: at most 5 links per email per hour and 20 per request
   IP per hour. The IP is `cf-connecting-ip` only (set by the Cloudflare
   edge); `x-forwarded-for` is a client header and is ignored. With
   `TRUST_X_FORWARDED_FOR=1` on a local `APP_BASE_URL` (a local reverse
   proxy) the roles flip: only the last (proxy-appended) `x-forwarded-for` entry is read, and a
   client-sent `cf-connecting-ip` is ignored. A request with no usable IP
   skips the per-IP limit (#69). Over the limit the response is still the generic 200,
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
   `core_users` or created (name = email local part; emails are unique
   case-insensitively, and creation is `INSERT ... ON CONFLICT DO NOTHING`
   then re-select, so concurrent verifies or invite accepts for one
   email yield one account), and a normal API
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

For the browser pages (`/connect`, `/tools`, `/account`, `/admin`), a
session replaces the pasted token (`src/core/sessions.js`, migration
`0004_sessions.sql`):

- A session is a random token (`ts_` + 256 bits); only its SHA-256
  hash is stored in `core_sessions`, with a 30-day absolute expiry, a
  14-day idle timeout (`last_seen_at`, refreshed at most every 5
  minutes on use) and a `revoked_at` for logout. Sessions are created
  only by magic-link verify.
- The cookie is `__Host-tb_session`: `HttpOnly; Secure; SameSite=Lax;
  Path=/` with no `Domain` (the `__Host-` prefix makes browsers
  refuse it otherwise, so a sibling subdomain cannot plant it),
  30-day `Max-Age`. The legacy name `tb_session` is still accepted
  when reading, during the transition; it is never issued.
- `POST /auth/logout` revokes the current session and clears both
  cookie names. It is idempotent and needs no auth (a stale cookie
  must always be clearable).
- The `session` and `admin` classes accept the session cookie, and
  nothing else. As a CSRF guard, non-GET requests authenticated by
  cookie must carry the header `X-Toolbox-Page: 1` (the pages set it;
  `SameSite=Lax` is the second layer). Sessions are **not** accepted
  on module routes or `/mcp` — those are API surfaces, not browser
  ones (and `GET /api/v1/modules` / `/api/v1/flags` take either).

### Cross-origin checks (#87)

CSRF protection has two independent layers, so one failing does not
remove all protection:

1. The session cookie is `SameSite=Lax`, and cookie-authenticated writes
   need the `X-Toolbox-Page` header, which only same-origin script can
   set because the app sends no CORS headers.
2. `src/core/origin.js` (`isCrossOrigin`): a request that did not come
   from this deployment's own origin is refused with `403`. The browser's
   `Sec-Fetch-Site` decides when present (`same-origin` and `none`
   pass; `same-site` and `cross-site` are refused). It goes first because
   the app serves `Referrer-Policy: no-referrer`, under which browsers
   send `Origin: null` on every non-CORS POST, same-origin ones
   included. Without that header (Safari before 16.4, Firefox before 90,
   non-browser clients) the request's `Origin` (or, when that is absent,
   `Referer`) must be this deployment's origin. `Origin: null` is not
   refused by itself, because those browsers send it for their own
   same-origin POSTs under `no-referrer`: the `Referer` decides, and none
   means allowed. That generic rule leaves one gap on a browser without
   `Sec-Fetch-Site`: a cross-site page that sets its own `no-referrer`
   policy (a `<meta name="referrer">` tag, or a sandboxed frame) also
   sends `Origin: null` with no `Referer`. For the cookie-authenticated
   writes that does not matter (they still need `X-Toolbox-Page`), nor
   for consent (the `SameSite` cookie and the provider's `__Host-`
   binding cookie). It would matter for `POST /auth/verify` and
   `POST /invite/:token/accept`, which need no cookie and no page header
   (login CSRF: signing the victim into the attacker's account), so on
   those two endpoints an `Origin: null` without `Sec-Fetch-Site` is
   refused outright. To keep honest browsers working, the two pages that
   post to them (`GET /auth/verify` with a valid token, and
   `GET /invite/:token` for a pending invite) are served with
   `Referrer-Policy: same-origin`, so their own form POST carries the real
   `Origin`. This is the only exception to the site-wide `no-referrer`
   (`withSecurityHeaders` honors it only for those two paths, on a `200`
   GET): a same-origin policy sends nothing to any other origin, and the
   token URL goes only to this app's own assets as a `Referer`. A request
   with no `Origin` at all (a non-browser client) is still allowed.
   Unparseable values are refused. The check runs on every
   cookie-authenticated non-GET request (`403 csrf_check_failed`),
   `POST /auth/logout`, `POST /auth/verify` (magic-link redeem: login
   CSRF would sign the victim into the attacker's account; the link is
   not spent), `POST /invite/:token/accept` (a `403` page, nothing
   created) and the OAuth consent decision `POST /oauth/authorize` (a
   `403` page, and the consent transaction is left unconsumed). A
   request with no `Sec-Fetch-Site`, `Origin` or `Referer` is allowed.
   `POST /auth/magic-link` is deliberately not checked: it creates no
   session, only sends an email that is already rate limited per address
   and IP.

The OAuth consent transaction is already bound to the browser that
started it: the provider sets a per-transaction `__Host-` cookie in
`beginConsent` and `approveConsent` requires it, so no extra nonce is
needed.

**Do not open CORS on the account, admin or session-authenticated APIs
without revisiting this section.** With CORS open, layer 1 stops
protecting anything and layer 2 becomes the only guard.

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
any nonexistent id. These endpoints accept the **session cookie only**
(with the CSRF header rule above); no bearer or OAuth token can mint,
list or revoke tokens. The tenant is always the session's user.

`GET /connect` is the account page: signed out, it renders the email
form (which requests a magic link with `next=/connect`, or with the
continuation it was given); signed in, it renders the user's email,
the module toggles, the token list with revoke buttons, and a
create-token form.

### Account endpoints: sessions and OAuth connections

The `/account` page lists browser sessions (Sessions tab) and OAuth
connections (Connections tab, issue #76). All of these endpoints sit
under `/api/v1/account/*` and are `session` class: cookie only, with
the CSRF header on writes. A bearer or OAuth token gets `401`, so a
connected assistant can neither see its own grant nor disconnect
anything.

- `GET /api/v1/account/sessions` and `DELETE
  /api/v1/account/sessions/<id>` list and revoke the caller's browser
  sessions. Another user's session id is a `404`, like a missing one.
- `GET /api/v1/account/connections` lists the caller's OAuth grants
  as `{ "connections": [{ "id", "client_id", "client_name", "scopes",
  "created_at", "expires_at" }], "next_cursor" }`. `client_name` comes
  from the client's registration or CIMD metadata via the provider's
  `lookupClient`. It is `null` when that fails, and it is always
  client-supplied text, so the page renders it as text only. The list
  never includes token material, grant props or grant metadata. It is
  paged with `limit` (default 50, max 200) and the provider's opaque
  KV cursor: pass `next_cursor` back as `cursor`. `next_cursor` is
  `null` only when the listing is exhausted.
- `DELETE /api/v1/account/connections/<grantId>` revokes one grant
  and every access and refresh token under it, via the provider's
  `revokeGrant`. The access token then gets `401` on `/mcp` and REST,
  and the refresh token answers `invalid_grant`. A malformed id, a
  missing id and another account's id all get the same `404
  connection_not_found`.
- **Whose grants.** The provider keys grants by `core_users.id`, and
  ids can be reused (see Grant props). A grant counts as the
  caller's only when its metadata names the caller's `uid`; since
  #76 the authorize step writes `{ email, uid }` into the grant
  metadata. For grants issued before that, the metadata must name the
  caller's email (emails are unique and cannot be changed). A
  leftover grant from an earlier holder of the id is never listed and
  reads as `404` on DELETE. It is already unusable, because its `uid`
  does not match.
- **Without the OAuth wrapper** (`npm run dev`, where the app runs
  without `env.OAUTH_PROVIDER`), no grants can exist. The list is
  empty and DELETE is `404`.

**Decision: "Sign out everywhere" also disconnects every assistant.**
`POST /api/v1/account/sessions/revoke-all` revokes every browser
session (the caller's included, and its cookie is cleared) and then
every OAuth grant under the user's id, leftovers included. A user who
suspects a compromise expects everything to be disconnected.
`tb_` API tokens are **not** revoked: they are managed and revoked
one by one on `/tools`. Sessions are revoked first, in one D1
statement. Grants live in KV, which has no transactions. If listing
or revoking a grant fails part way, the response is `500
connections_revoke_incomplete` and not a clean `200`. The sessions
stay revoked, and the user can sign in again and retry. On success
the response is `200 { "ok": true, "revoked": <sessions>,
"connections_revoked": <grants> }`. The alternative was to keep sign
out everywhere for sessions only and add a separate "Disconnect all
assistants" control. It was not chosen because it leaves the
dangerous default in place: signing out everywhere would leave
connected assistants live.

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
  layer (`env.OAUTH_PROVIDER.unwrapToken` in `src/app.js`) on the
  data-plane routes only (scope and audience checked, above), so an
  OAuth token works identically on the module routes and `/mcp`
  without the provider's challenge shadowing the cookie-authenticated
  account endpoints, and is refused on the account, token,
  module-toggle and admin routes.
- **Sign-in inside OAuth is the magic link**: with no browser session,
  `/oauth/authorize` redirects to `/connect` with the full authorize
  URL as the continuation; it travels through the magic link's `next`
  (above) and verify lands the browser back on `/oauth/authorize`
  with a session. With a session, the authorize endpoint renders a
  consent page (client name from its registration/CIMD metadata, the
  requested scopes with what each one grants, the account email, and
  the currently enabled modules). Registration is open, so anyone can
  register a client with any name; the page therefore shows the full
  redirect URI (escaped), not just its host (#88), and for a
  self-registered client the date it first registered, flagged when
  that was under a day ago. Unverified-name and loopback warnings are
  unchanged. There is no per-client approval history, so "first
  registered" is the signal for a never-seen client; an owner
  notification or an allowlist is not built. Approve completes the authorization;
  deny redirects to the client with `error=access_denied`.
- **The consent page's CSP names the redirect origin.** Approve and
  deny answer `302` to the client's redirect URI, and Chromium-based
  browsers enforce `form-action` on the redirect that follows a form
  POST. With the site-wide `form-action 'self'` the browser silently
  refused to follow it: Approve did nothing and the client (notably a
  CLI with a loopback callback, such as Codex) never received its
  code. Firefox does not enforce it, so the failure was
  browser-dependent. `GET /oauth/authorize` (200) therefore adds the
  one validated redirect origin to its own policy
  (`form-action 'self' http://127.0.0.1:1455`: the port is pinned).
  Only http(s) origins are ever named: the provider accepts only
  https, or http on a loopback host, as a redirect URI, so a custom
  app scheme never reaches the page (and would get the bare policy).
  Known gap: an IPv6-loopback redirect (`http://[::1]:PORT/...`) is
  not named either, because CSP has no syntax for an IPv6 literal and
  Chromium discards one (checked in a browser), so such a client still
  cannot finish consent in Chromium; `127.0.0.1` and `localhost`, which
  CLIs such as Codex use, work.
  `src/oauth.js` marks the
  response with `allowFormRedirectTo` and `withSecurityHeaders`
  (`src/core/security-headers.js`) turns the mark into the policy,
  honors it on that response only, and always strips it. Every other
  response keeps the bare policy. `tests/security-headers.test.js`
  pins both halves.
- **Grant props** are `{ "userId", "uid", "email" }`. `uid` is the
  user's immutable random identifier (`core_users.uid`, migration
  0015). `core_users.id` can be reused after an account is deleted and
  grant cleanup in KV is best-effort, so a grant resolves only when its
  `uid` matches the row that currently holds `userId`
  (`userForGrantProps` in `src/core/auth.js`, used by the `/mcp` API
  handler, REST's OAuth path and the token-refresh callback). On a
  mismatch, `/mcp` and REST answer `401` and a refresh answers
  `invalid_grant`, which revokes the grant. Grants issued before
  0015 carry no `uid` and are rejected the same way (owner decision on
  #124): without a `uid` the original account cannot be told apart
  from a later holder of the same id, so those connections
  re-authorize once. The API handler then runs the app's post-auth
  surface; module enablement remains the permission layer.
- **Scopes**: `toolbox` (required — it is the scope that opens the
  data plane; without it every data route and `/mcp` answer `403
  insufficient_scope`) and `offline_access` (refresh tokens; the
  library also issues refresh tokens on code exchange by default; it
  grants no access on its own). Per-module scopes were
  considered and rejected: enablement already gates modules per user,
  for every credential kind.
- **`tb_` coexistence (hard rule)**: existing bearer tokens keep
  working on `/mcp` and the data-plane REST routes exactly as before
  (they lost the account and admin powers they briefly had, issue
  #39). They are not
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
  production URL.** `src/oauth.js` derives it from the required
  `APP_BASE_URL` var (parsed by `src/core/config.js`; there is no
  default, and a deployment without it answers 500 on every request
  instead of binding tokens to production, issue #80). This corrects the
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
  the check. A successful verify then **spends** any pending invite for
  that email (marks it accepted by that user), so the invite's 30-day
  URL token stops working as a second sign-in path once the person has
  signed in by email link (#147).
- **Invites** (`src/core/invites.js`, `core_invites`): `inv_` tokens
  with only a SHA-256 hash stored, 30-day expiry, status derived from
  timestamps rather than stored. Admins invite in batches (cap 100) and
  can resend (revoke-and-replace) or revoke. Acceptance
  (`GET /invite/:token`, `POST /invite/:token/accept`) find-or-creates
  the account (calories enabled for a new one), claims the invite
  atomically, starts a session and lands on `/account`. Unknown,
  expired, revoked and accepted tokens all get the same generic error
  page. The 256-bit token is the control; the public invite endpoints
  also share the per-client request budget of "Failed-auth logging and
  throttling" above (#89). (An in-memory per-IP invite limiter was
  removed in #65: per isolate it bounded nothing, and it never evicted
  entries.)
- **Admin.** `core_users.is_admin` is set when the signing-in email
  matches `ADMIN_EMAIL` (a Worker secret, never committed; at magic-link verify, and on invite
  acceptance). Non-admin users get `404` on every admin surface,
  anonymous callers `401`, and admin is never exposed over MCP. Admin
  settings (`signups_enabled`, `service_paused`, `daily_call_cap`) are
  kill switches: a paused service returns `503` for everything except
  the admin endpoints and `/health`; the daily cap (per user, Denver
  day, admins exempt) returns `429 daily_cap_exceeded`.

### Tokens in URLs (decision, #66)

Two single-purpose credentials travel in a URL because an email link
has to: the magic-link token (`/auth/verify?token=ml_...`) and the
invite token (`/invite/inv_...`). Workers Logs records request URLs,
so a token can sit in Cloudflare's log store. Since the observability
revamp (issue #178, ADR 0001 in `docs/decisions/`), Workers automatic
tracing records request URLs too, so the same tokens can also sit in
Cloudflare's trace store; the decision below covers both stores.
Decision:

- **The app never stores or logs them in production.** Only authenticated and
  API-auth-failure requests are written to `core_request_log`, and
  those store the route template (`POST /api/v1/tokens/:id`), not the
  URL. No console line includes a token or its link, except the
  deliberate fallback when `EMAIL` is unbound, which logs the link only
  for a local `APP_BASE_URL` or with the explicit `ALLOW_LOG_SIGNIN_LINKS=1`
  opt-in (never set it in production; issue #79, `tests/link-logging.test.js`).
  With the binding present, `tests/invites.test.js` runs issuance and both
  flows and asserts no console line or `core_request_log` row contains a
  token.
- **Magic links are low exposure, not zero.** 15-minute expiry and
  single use, redeemed by `POST` with the token in the body (#44). The
  logged `GET /auth/verify?token=` does not claim the link, so for up to
  15 minutes (or until the real user redeems it) a reader of Workers
  Logs could redeem it. Accepted: the readers are the account owner and
  Cloudflare, and the window is short.
- **Invites are the residual risk.** An invite is valid for 30 days,
  and the invite token is, in effect, a 30-day sign-in credential for
  its email address: `POST /invite/<token>/accept` creates the account
  or, if the email already has one, signs the holder into it. Today the
  invite also stays pending after the person signs up by magic link, so
  a logged invite URL can reach a real, populated account until it
  expires. A log reader is the account owner or Cloudflare, so this is
  accepted for now, and closing it (spend the invite when the email
  signs up) is tracked in #147. No exchange step is added: a landing
  `GET` that swapped or burned the token would break mail-scanner
  prefetch (the reason `GET` never claims anything) and a user clicking
  the email twice, and it would not remove the first logged `GET`.
- **Leakage beyond the logs is closed.** Every response carries
  `Referrer-Policy: no-referrer`, and the verify and invite flows are
  `Cache-Control: no-store` (`src/core/security-headers.js`, #46).
- **Staging and local keep a copy on purpose.** With `TEST_OUTBOX=1`
  the full email, link and token are stored in `core_test_outbox` and
  served at `GET /__test__/outbox` so the smoke suite can finish real
  flows (`src/core/test-outbox.js`). That flag never reaches
  production (invariant 7).
- **Follow-up (platform config, not app code, #146):** have Workers
  Logs drop query strings. That covers the magic-link token only: the
  invite token is a path segment, so redaction does not help it. What
  would reduce invite exposure is a shorter invite lifetime, or moving
  the token to `/invite?token=` (which falls under redaction, but
  breaks links already emailed unless both forms are served). Both
  are product calls left to the owner, tracked in #160. Until #160 is
  decided, the unused-invite exposure is a knowingly accepted risk; this
  decision record does not remove it.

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
