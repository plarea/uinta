# Feature Flags Report (issue #22)

Implements FLAGS_SPEC.md as approved: D1-backed feature flags with
user, group, and percentage targeting; owner-only administration
(admin REST + /admin page); no MCP administration surface of any
kind; callers may read only their own effective flags.

## Schema as built — migration `0011_flags.sql`

- `core_flags`: `id` INTEGER PK, `key` TEXT UNIQUE NOT NULL,
  `description` TEXT, `default_enabled` INTEGER 0/1 NOT NULL DEFAULT 0,
  `created_at`, `updated_at`.
- `core_groups`: `id` INTEGER PK, `name` TEXT UNIQUE NOT NULL,
  `description` TEXT, `created_at`.
- `core_group_members`: (`group_id`, `user_id`) composite PK, plain
  `REFERENCES` like the rest of the schema (no ON DELETE CASCADE
  anywhere in this codebase; cascades are done in code — see below).
- `core_flag_targets`: `id` INTEGER PK, `flag_id` NOT NULL,
  `target_type` ('user' | 'group' | 'percent'), nullable `user_id` /
  `group_id` / `percent`, `enabled` INTEGER 0/1 NOT NULL,
  `created_at`. Uniqueness is enforced in the schema with partial
  unique indexes — one target per (flag, user), one per (flag,
  group), one percent target per flag — and by upsert logic in the
  admin handler.

Cascades, all in code (house convention): deleting a flag deletes
its targets first; deleting a group deletes its flag targets and
memberships first; account deletion (below) removes the user's
memberships and user targets.

## Evaluation — `src/core/flags.js`

`isEnabled(db, flagKey, userId)` and `effectiveFlags(db, userId)`
(the latter returns `{ <key>: boolean }` for every defined flag).
Both fetch only the targets relevant to the user — their own user
target, targets of groups they belong to, and the percent target —
in one query (plus the flag row), then resolve in memory:

1. user target → its `enabled`;
2. group targets → any `enabled=1` is ON; any present with none on
   is OFF;
3. percent target → ON when `bucket < percent`;
4. `default_enabled`.

Unknown key → false. No caching, per spec.

Percentage bucketing: FNV-1a 32-bit over the string
`"<flagKey>:<userId>"`, mod 100 — offset basis `0x811c9dc5`, prime
`0x01000193`, `Math.imul` for 32-bit wraparound. Synchronous,
dependency-free, identical in every environment; the algorithm is
documented in the code at `percentBucket`. Tests pin precomputed
buckets (e.g. `beta-feature` → user 1: 57, user 2: 0, user 3: 19) so
any change to the hash fails loudly instead of silently
re-bucketing users. Percent rows store `enabled = 1`; the field is
ignored for percent targets, per spec.

## Module gating — integration point

Exactly one place: `Registry.enabledKeys()` in
`src/core/registry.js`. After reading the user's enablement rows, it
resolves `effectiveFlags()` once and drops any module whose
`module:<key>` flag is defined and resolves off for that user. Every
consumer already reads enablement through `enabledKeys()` — MCP
`tools/list` (via `mcpToolsFor`), MCP `tools/call`, module REST
routes, `GET /api/v1/modules`, `GET /api/v1/tools`, the /tools and
/connect pages, and the OAuth consent page — so the AND semantics
apply uniformly with no per-surface code. With no `module:<key>`
flag defined, behavior is byte-for-byte the old behavior. A
gated-off module presents exactly as not enabled (tools absent,
REST `404 tool_not_enabled`, catalogue `enabled: false`); the user's
own toggle is untouched, so removing the flag or targeting the user
on restores access without re-enabling anything.

## API surface

Admin (existing authz: anonymous 401, non-admin 404, via
`core/admin.js` `requireAdmin`; dispatched to
`handleAdminFlagsApi` in `core/flags.js`):

- `GET /api/v1/admin/flags` — flags with targets (targets carry the
  user's email / group's name for display).
- `POST /api/v1/admin/flags` — 201; key validated against
  `^[a-z0-9:_.\-]+$` (max 100 chars); duplicate key → 409
  `flag_already_exists`.
- `PATCH /api/v1/admin/flags/:id` — description, default_enabled.
- `DELETE /api/v1/admin/flags/:id` — flag + its targets.
- `POST /api/v1/admin/flags/:id/targets` — upsert on the natural
  key: `{target_type:'user', user_id|email, enabled}`,
  `{target_type:'group', group_id, enabled}`,
  `{target_type:'percent', percent}` (integer 0–100). Unknown user →
  400 `unknown_user`; unknown group → 400 `unknown_group`. Returns
  the flag with its targets.
- `DELETE /api/v1/admin/flags/:id/targets/:targetId` — 404
  `target_not_found` when the target isn't on that flag.
- `GET /api/v1/admin/groups` (with member lists),
  `POST /api/v1/admin/groups` (duplicate name → 409
  `group_already_exists`), `DELETE /api/v1/admin/groups/:id` (also
  removes the group's memberships and flag targets),
  `POST /api/v1/admin/groups/:id/members` `{user_id|email}`
  (idempotent re-add), `DELETE /api/v1/admin/groups/:id/members/:userId`.

Caller read: `GET /api/v1/flags` → `{flags: {<key>: bool}}`. It is
wired into the account-API surface in `app.js`, so it accepts a
bearer token or the browser session like the other account
endpoints.

/admin page: a "Feature flags" section in the shared design system
(server-rendered, same fetch-and-reload pattern as Invites): flag
list with default state and target table, default toggle, delete,
per-flag target editor (add user by email with on/off, add group
target, set percent, flip a target's enabled, remove a target),
create-flag form, and a groups manager (create, add/remove members
by email, delete group).

Account deletion: `core_group_members` and `core_flag_targets` were
added to `USER_DATA_TABLES` in `src/core/account.js`. The generic
`DELETE ... WHERE user_id = ?` removes exactly the user's
memberships and user targets; group/percent target rows (user_id
NULL) and the groups themselves are not the user's data and survive.

Docs: `docs/agents.md` documents the caller read endpoint, the
`module:<name>` gating convention, and the owner-only rule;
`src/core/agents-guide-content.js` regenerated via
`scripts/build-docs.mjs` (drift-guard test passes).

## Tests

187/187 passing (173 pre-existing + 14 new in `tests/flags.test.js`):

- Percent bucket pinning (precomputed FNV-1a values).
- Evaluation matrix: default only; unknown flag false; user on/off
  overriding group + percent + default (both directions); a user
  target for a different user not leaking; group on beating percent
  and default; group off (present, none on) beating percent 100 and
  default on; multiple groups mixed (any-on wins) and both-off;
  group non-membership contributing nothing; percent boundaries
  (bucket 57 off at 57, on at 58), 0% always off, 100% always on,
  repeat-evaluation stability.
- Admin authz: anonymous 401 and non-admin 404 on all 11 admin
  flags/groups routes.
- No MCP administration: no flag-shaped tool in the admin's own
  tools/list; `tools/call` for an imagined flag tool is an
  unknown-tool error.
- CRUD: create/duplicate 409/key-validation matrix (including the
  full allowed alphabet); PATCH; flag delete removes targets;
  target upsert by email (case-insensitive) and by id; unknown
  user/group 400 codes; percent range validation and single-row
  upsert; target delete + 404 on repeat; group create/duplicate 409,
  member add (idempotent) / remove / 404 on repeat, group delete
  removing its flag targets and memberships.
- Caller read: 401 anonymous, empty map with no flags, per-caller
  resolution (targeted user vs. bystander).
- Module gating: with `module:tasks` default-off, an enabled user
  loses tasks in tools/list, tools/call (-32602), REST (404
  `tool_not_enabled`), and the module catalogue, while ungated
  calories is untouched; a user target ON restores all surfaces;
  flipping it OFF re-gates; deleting the flag restores plain
  enablement behavior.
- Deletion cascade: memberships and user targets removed; the group
  and its group target survive.
- /admin page renders the Flags section (flag key and group visible)
  for an admin session.

## Judgment calls

- **Percent target responses**: `POST .../targets` returns the whole
  flag (with targets) rather than just the created target row — the
  /admin page reloads anyway, and API consumers get the full picture
  in one call. Same for group member adds (returns the group).
- **`enabled` on percent rows**: stored as 1 and exposed as `true`
  in target shapes; evaluation ignores it, per spec. The admin page
  renders no state toggle for percent targets.
- **IDs are integers** (flags, groups, targets), matching
  `core_users`; invites' TEXT UUIDs were the outlier, not the norm.
- **Key length cap of 100 and description cap of 500** on flags and
  groups: the spec fixes the key alphabet but no lengths; caps match
  the house style of validating admin inputs (cf. invite note 200).
- **No smoke-suite change**: the smoke suite's fixed steps exercise
  modules through the unchanged no-flag path, which the unit suite
  proves is behavior-identical; adding flag steps to the smoke suite
  would require admin credentials in CI, which the lane deliberately
  does not have.
