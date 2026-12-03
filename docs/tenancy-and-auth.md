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

## Authentication

There is exactly **one auth point**: `authenticate()` in
`src/core/auth.js`. REST and MCP both pass through it before any routing.

### Phase A: per-user bearer tokens (local/dev)

- Each user has one or more API tokens in `core_api_tokens`. Only the
  SHA-256 hash of a token is stored; the plaintext is shown once, when
  issued (`src/local/seed.js` for local dev).
- Requests send `Authorization: Bearer <token>`. Missing or unknown
  tokens return `401` with the standard error shape
  (`{ "error": { "code": "unauthorized", "message": "..." } }`).
- Tokens can be revoked by setting `revoked_at`.

### Phase B (planned): OAuth for remote MCP

Public remote-MCP clients (Claude, ChatGPT, etc.) expect an OAuth 2.1
flow, not hand-issued tokens. The design slots it in without disturbing
anything downstream:

- An authorization server (or provider) runs the consent flow and, on
  success, **mints an access token into `core_api_tokens`** (the `label`
  column records the grant type).
- `authenticate()` already just resolves token → user, so it does not
  change, and no handler or module changes either.
- What remains to build in Phase B: the authorize/token endpoints (or an
  external IdP integration), client registration, scopes (candidate:
  one scope per module, matching the enablement model), and refresh
  token handling.

Until Phase B lands, tokens are issued out-of-band and there is no
public signup flow. That is deliberate: tenancy isolation is proven
locally first, signup comes after.
