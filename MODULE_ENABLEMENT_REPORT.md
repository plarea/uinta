# Module Enablement Report — branch `module-enablement`

Built on top of the live magic-link state (40 tests). Closes the gap
where a user created via magic-link verify had no `core_user_tools`
rows and therefore an empty MCP tool list: there is now an API + page
for toggling modules, and new users start with calories enabled.
**Not merged, no PR opened** — branch pushed for Pip's review.

## What was built

### REST endpoints (behind the existing `authenticate()`)

Tenant is always the token's user; no `user_id` is accepted anywhere.

**`GET /api/v1/modules`** → `200`

```json
{ "modules": [
  { "key": "calories", "name": "Calories", "description": "Log meals, search foods, and track calories and weight against daily targets.", "implemented": true, "enabled": true },
  { "key": "tasks", "name": "Tasks", "description": "To-do lists and task tracking.", "implemented": false, "enabled": false },
  { "key": "expenses", "name": "Expenses", "description": "Manual expense logging and spending review.", "implemented": false, "enabled": false },
  { "key": "maintenance", "name": "Maintenance", "description": "Maintenance reminders for your home, vehicles, and equipment.", "implemented": false, "enabled": false }
] }
```

All registered modules, in registry order, with the caller's `enabled`
flag merged in from `registry.enabledKeys()`.

**`PATCH /api/v1/modules`** — body `{ "key": "<module key>", "enabled": true|false }`
→ `200 { "module": { ...same entry shape as one GET element... } }`.
Idempotent (goes through the existing `registry.setEnabled` upsert).
Errors, per the existing conventions in `src/core/errors.js`:

- unknown key → `404 { "error": { "code": "module_not_found", ... } }`
- missing/wrong-typed `key` or `enabled`, or a non-JSON body →
  `400 validation_error` (the same `badRequest`/`readJson` path the
  calories module uses)
- no/invalid token → `401 unauthorized`

### Module name/description metadata

Modules already carried `key`/`name`/`implemented`. A one-line
`description` field was added to each of the four module definitions
(calories + the three stubs, values shown in the GET example above),
and the endpoint reads `m.description ?? ""` so a future module that
forgets the field degrades to an empty string instead of breaking.

### `GET /tools` page (`src/core/tools-page.js`)

Public shell, like `/health` and `/auth/verify`: the page itself holds
no user data. Server-rendered static HTML in the same inline style as
the verify page — no framework, no build step, no external assets, one
inline `<script>`. Behavior:

- Token arrives via the paste field **or** the URL fragment
  `#token=<tb_...>` (fragments are never sent to the server; the page
  JS reads `location.hash`). With a token, the page fetches
  `GET /api/v1/modules` with the bearer header and renders one checkbox
  per module (name, description, "(coming soon)" for unimplemented
  stubs, current state).
- Toggling a checkbox PATCHes; the checkbox adopts the server-returned
  state on success, and on error it reverts and a plain error line is
  shown. The checkbox is disabled while the request is in flight.
- No token, or a 401 from the API: the paste field stays visible with
  a short explanation / "that token was not accepted" message.
- The token is kept in a JS variable only — no `localStorage`, no
  cookies, nothing persisted (asserted in tests).

### Verify page link

`handleMagicLinkVerify`'s success HTML now includes:

> [Choose your tools](/tools#token=<the just-issued token>) — pick
> which Toolbox modules your assistant can use. …

The JSON verify variant's shape is unchanged (`{ ok, email, token }`).

### Default enablement rule

When — and only when — verify **creates a brand-new user**, the
handler calls `registry.setEnabled(db, user.id, "calories", true)`
immediately after `createUser`. Existing users who verify again take
the other branch and their toggles are never read or written by the
verify path, so a module a user disabled stays disabled (tested).

## Files changed

| File | Change |
| --- | --- |
| `src/index.js` | Routes `GET /tools` publicly; `GET`/`PATCH /api/v1/modules` handlers after auth (next to `/api/v1/tools`); `moduleEntry()` shape helper; passes `registry` into `handleMagicLinkVerify`; header comment updated. |
| `src/core/tools-page.js` | **New.** The `/tools` page (static HTML + inline JS). |
| `src/core/magic-links.js` | `handleMagicLinkVerify(db, request, registry)`: new-user calories default + "Choose your tools" link on the success page. |
| `src/tools/calories/index.js`, `src/tools/tasks/index.js`, `src/tools/expenses/index.js`, `src/tools/maintenance/index.js` | Added the `description` field to each module definition. |
| `tests/modules.test.js` | **New.** 11 tests (below). |
| `docs/tenancy-and-auth.md` | Enablement section: endpoints, `/tools` page, new-user default; public-routes list now includes `GET /tools`; magic-link step 4 notes the default + link. |
| `docs/contracts.md` | `GET`/`PATCH /api/v1/modules` added under Core operations. |
| `README.md` | Test count 38 → 51 (the 38 was already stale; suite was 40). |

## Test evidence

`npm test` (`node --test tests/*.test.js`), final run:

```
ℹ tests 51
ℹ pass 51
ℹ fail 0
```

40 previous tests pass untouched; the 11 new tests in
`tests/modules.test.js` cover:

1. GET/PATCH `/api/v1/modules` → 401 without a token and with a bad
   token, standard error shape.
2. GET lists all 4 modules in registry order with non-empty
   name/description and correct per-user flags (A: calories on;
   C: everything off).
3. PATCH toggles and returns the updated entry; subsequent GET
   reflects it (both directions).
4. PATCH is idempotent (same request twice → identical response).
5. Toggles reflected in MCP `tools/list` (C enables calories → 9
   tools; disables → empty).
6. Toggles reflected in REST availability (C enables calories →
   `GET /api/v1/today` 200; A disables → 404 `tool_not_enabled`).
7. Tenant isolation: B disables calories + enables tasks; A's module
   view, MCP list, and REST routes are all unchanged.
8. Unknown key → 404 `module_not_found`, state unchanged.
9. Malformed bodies (missing fields, wrong types, non-JSON) → 400
   `validation_error`.
10. Full magic-link flow with a stubbed EMAIL binding: new user gets
    calories enabled (GET + 9 MCP tools), the verify page contains
    `/tools#token=<issued token>`; the user then disables calories and
    enables tasks, verifies a **second** time, and both toggles are
    preserved — the default is applied exactly once.
11. `GET /tools` → 200 HTML publicly, contains the page shell (paste
    field, module container, API path) and no `localStorage`/`cookie`
    usage.

Also smoke-tested over real HTTP (seed + local dev server on a scratch
DB): `GET /tools` → 200 `text/html`; `GET /api/v1/modules` returned the
exact shape above; PATCH enabled `tasks`; unknown key returned the
`module_not_found` body; unauthenticated GET returned the `unauthorized`
body.

## Decisions Pip should review

- **`implemented` is included** in the module entries beyond the
  spec'd fields (key/name/description/enabled). It matches the existing
  `/api/v1/tools` shape and lets the page label stubs "(coming soon)".
  Drop it if you want the surface kept minimal.
- **Unknown key → 404 `module_not_found`**, chosen over 400 to match
  the codebase's `notFound(code, msg)` convention (`entry_not_found`,
  `tool_not_enabled`, `route_not_found`).
- **`registry` is passed into `handleMagicLinkVerify`** as a third
  parameter (called only from `src/index.js`) rather than imported
  from `index.js`, avoiding a circular import. The call is guarded
  (`if (registry)`) so the handler still works if invoked without one.
- **Stub modules can be toggled on.** Enablement of an unimplemented
  module is harmless (it exposes no tools/routes) and lets users
  pre-select modules before they ship; the page labels them
  "(coming soon)". If you'd rather reject toggles for unimplemented
  modules, that's a two-line check in the PATCH handler.
- **The `/tools` page leaves the `#token=` fragment in the URL** after
  reading it (no `history.replaceState` scrubbing). The token is the
  user's own, shown once on the verify page that links here; scrubbing
  is a one-line addition if you want it.
- **No migration needed**: `core_user_tools` already exists; this
  feature is code-only, so a normal deploy ships it.
