# Limited UX — Build Report (issue #26)

Built to `UX_SPEC.md` on branch `limited-ux`. The approved mockup's
design system is implemented as one shared shell
(`src/core/page-style.js`: stylesheet + page layout + site header) used
by every server-rendered page, so the pages cannot drift apart again:
system font stack, monospace for data, accent `#3D5A80`, 1px rules,
3px radius, 8/16/24/32 spacing, tabular figures, unified 32px control
heights, light + dark via `prefers-color-scheme`. No gradients, glass,
shadows, emoji icons, or hero sections anywhere.

Tests: **143 passing** (132 pre-existing, all green; 11 new in
`tests/account.test.js`). One pre-existing assertion was updated (see
deviation 2).

## Routes changed

| Route | Change |
|---|---|
| `GET /` | **New.** Landing page: plain product description + magic-link sign-in form (anonymous), or email + links to Account / Modules & tokens / Admin (admins only) for signed-in visitors. `?notice=account-deleted` renders the post-deletion notice. |
| `GET /account` | **New.** Session-gated account page (anonymous → 302 to `/`). Tabs: Profile, Sessions, Billing (static panel: "Free — invite beta", no buttons), Delete account (typed-DELETE confirmation). |
| `GET /tools` | Restyled to the shared shell; module toggles are now switches with Enabled/Disabled status tags. **Gained the token section** from the mockup's screen 3: token table (name, created, last used, status), create flow with shown-once reveal + copy button. Token-paste and `#token=` fragment flows unchanged; the page still never persists a token. |
| `GET /connect` | Restyled to the shared shell (sign-in form and signed-in view). All OAuth authorize behavior and the magic-link `next` continuation are byte-for-byte the same flows as before. |
| `GET /admin` | Restyled only: stat grid, switch toggles for the kill switches, styled usage/error tables. Same data, same endpoints, same gating. |
| Magic-link verify / error / signups-closed pages, OAuth consent + authorize-error pages | Moved into the shared shell (chrome only; behavior and copy unchanged). See deviation 5. |

## Endpoints added

All under the existing account-endpoint auth rule (bearer OR session
cookie; cookie writes require `X-Toolbox-Page: 1`):

| Endpoint | Behavior |
|---|---|
| `GET /api/v1/account` | `{ id, email, created_at, is_admin }` for the caller. |
| `GET /api/v1/account/sessions` | Caller's live sessions: `{ id, created_at, expires_at, current }`. `current` marks the session the caller authenticated with (cookie auth only; bearer callers get all `false`). |
| `DELETE /api/v1/account/sessions/:id` | Revokes one of the caller's sessions; another user's id → 404 `session_not_found`. Revoking the current session clears the cookie. |
| `POST /api/v1/account/sessions/revoke-all` | Revokes all of the caller's sessions (returns the count) and clears the cookie. |
| `DELETE /api/v1/account` | Hard-deletes the account and all data (below); clears the cookie. |

Session rows never expose the session token or its hash — the list
selects only id + timestamps (asserted in tests, including a hash-value
absence check).

## Account deletion and OAuth grants

`DELETE /api/v1/account` (`src/core/account.js`) deletes, in order:
every module table keyed by `user_id` (calories entries/weights/
settings/idempotency, tasks lists/items/idempotency, maintenance
assets/tasks/records/mileage/idempotency), then core tables
(`core_api_tokens`, `core_sessions`, `core_user_tools`,
`core_request_log`, `core_usage_daily`), then `core_magic_links` by
email, then the `core_users` row. `cal_foods_cache` is deliberately
**not** touched: it is a shared public-nutrition cache, not user data.

OAuth grants **are** enumerable and are deleted: the provider keys
them `grant:<userId>:<grantId>` and its access tokens
`token:<userId>:<grantId>:<tokenId>` in `OAUTH_KV`. Deletion lists both
prefixes for the user (paginated) and deletes every key. When the app
runs without a KV handle (local app-only runtime) there is nothing to
enumerate — grants can only exist where the provider runs, and it
always has the binding. KV failures are logged and swallowed so a KV
hiccup cannot strand a half-deleted account; any surviving grant would
resolve to a deleted user and be useless. Tests seed grants/tokens for
two users plus a client key in the KV stub and assert only the deleted
user's keys are removed.

Tests also prove: the other tenant's module rows, tokens, sessions,
and API access are untouched, and the deleted user's bearer token and
session cookie both return 401 afterwards.

## Deviations from the spec (with reasons)

1. **`GET /api/v1/account` also returns `id`.** The spec's Profile tab
   requires the account id, but the endpoint shape listed only
   `{ email, created_at, is_admin }`. The id is included as a superset.
2. **Token "last used" needed a schema change.** Nothing tracked it.
   Migration `0008_account_ux.sql` adds `core_api_tokens.last_used_at`;
   `authenticate()` stamps it throttled (only when null or older than
   5 minutes, so the auth hot path does not write per request), and
   `listUserTokens` returns it. This changed the exact key set of the
   token list, so one pre-existing assertion in
   `tests/sessions.test.js` was updated to include `last_used_at`.
3. **Sessions have no "last seen".** The schema tracks created/expiry
   only; the spec said "last seen *if tracked*" — it is not, so the
   list and the page show created + expires.
4. **One request-log row survives deletion: the deletion request's
   own.** The observability pipeline logs every authenticated request
   after dispatch, so the `DELETE /api/v1/account` call leaves exactly
   one metadata row (route name + status, no bodies) recording that
   the deletion happened. All rows from before it are deleted. The
   cascade test asserts this precisely.
5. **Two extra page families moved into the shared shell** beyond the
   spec's list: the magic-link verify/error pages and the OAuth
   consent/authorize-error pages. They are part of the same sign-in
   surface a user sees; leaving them inline-styled would have kept the
   drift the spec asks to end. Behavior, copy, and form fields are
   unchanged (the full OAuth and magic-link suites pass untouched).
   The magic-link **email** HTML keeps its inline styles — email
   clients cannot use the page stylesheet.
6. **`/connect` keeps its combined modules + tokens view** (restyled),
   in addition to the new `/account` page and the token section added
   to `/tools`. That duplication predates this build (modules already
   lived on both pages) and existing tests pin the `/connect` view;
   removing it was not in the spec's scope.

## Design decisions invented beyond the spec's tokens

Flagged per instructions — everything else follows the mockup:

- **Dark-mode accent is lightened** to `#7d9cc4` (the spec's `#3D5A80`
  is the light-mode accent; on the dark background it fails contrast
  for links). Dark neutrals are derived greys in the same spirit.
- **Toggle switches** are the existing checkboxes visually replaced by
  a 32×18px track + knob (the mockup's pattern), with a status tag
  beside each (Enabled/Disabled, Active/Revoked, "This browser").
- **Admin stat grid**: calls are the large figure per period; errors
  and active users are sub-lines. Same numbers the old table showed.
- **Post-deletion landing**: the account page redirects to
  `/?notice=account-deleted`; the landing page renders a plain notice
  box. No other notice types exist.
- **Sign-out placement**: the shared header carries nav + Sign out for
  signed-in pages; `/connect`'s pre-existing in-body Sign out button
  was kept as well (its tests and muscle memory rely on it).

## Manual follow-ups for Tyler

None. No new secrets, vars, or bindings: `OAUTH_KV` was already bound,
migration `0008_account_ux.sql` rides the existing pipeline, and no
dashboard changes are needed.
