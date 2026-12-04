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
  data flows through the authenticated endpoints above). The user
  pastes their bearer token, or arrives with it in the URL fragment
  (`/tools#token=...`, which the magic-link verify page links to; the
  fragment is never sent to the server). The page lists one checkbox
  per module and PATCHes on toggle. The token lives only in page
  memory — no cookies, no web storage.

### New-user default

A user created at magic-link verify starts with the `calories` module
enabled, so a first sign-in never lands on an empty tool list. The
default is applied exactly once, at user creation; verifying again
later never resets or re-enables anything the user has since changed.

## Authentication

There is exactly **one auth point**: `authenticate()` in
`src/core/auth.js`. REST and MCP both pass through it before any routing.
The only public routes are `GET /health`, `POST /auth/magic-link`,
`GET /auth/verify`, and `GET /tools` (a static page shell that holds no
user data; it calls the authenticated API with the user's token).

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
   email in `core_users` or created (name = email local part), and a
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

Tokens are also still issued out-of-band for local dev
(`src/local/seed.js`).

### Future: OAuth 2.1 wrapper for directory-listed MCP clients

Magic links are the auth UX, full stop. OAuth is not a replacement for
them; it is only a protocol wrapper that public MCP directories
(Claude, ChatGPT) expect when a user adds a connector. When a listing
is actually planned:

- An authorization server (or provider) runs the OAuth 2.1 consent
  flow, with the **magic link as its login step**, and on success
  **mints an access token into `core_api_tokens`** (the `label` column
  records the grant type).
- `authenticate()` does not change, and no handler or module changes
  either.
- What remains to build then: the authorize/token endpoints (or an
  external IdP integration), client registration, scopes (candidate:
  one scope per module, matching the enablement model), and refresh
  token handling.
