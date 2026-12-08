# API Contracts — Core, Calories, Tasks, Maintenance, Notes, Expenses

Toolbox exposes every operation twice with identical names, arguments,
and return shapes: as REST endpoints and as MCP tools. This document is
the public contract. (It supersedes the single-user calorie service v1
contracts; the only changes are the Toolbox tenancy rules — see
`tenancy-and-auth.md`. Request/response bodies are unchanged.)

## Conventions

- Base: `https://<domain>/api/v1` (REST), `POST https://<domain>/mcp` (MCP, JSON-RPC 2.0).
- Auth: every module route and `/mcp` requires `Authorization: Bearer
  <token>` (a `tb_` API token, or an OAuth access token with the
  `toolbox` scope). The token identifies the user; there is no
  `user_id` in any body. Unauthenticated requests return 401; an OAuth
  token without the `toolbox` scope returns 403 `insufficient_scope`.
  Account, token, module-toggle and admin endpoints take the browser
  session only (docs/tenancy-and-auth.md).
- Examples: in the Tasks, Maintenance, Notes and Core sections, the JSON
  examples are checked against real responses by
  `tests/contracts-docs.test.js`. What is contractual, and enforced, is the
  **shape** (the exact set of keys, value types, null-ness, array
  emptiness, for every array element) and the **HTTP status** of each
  response. The concrete values (ids, timestamps, names, dates, amounts)
  are illustrative, except in the `/tools` and `/modules` catalogue
  responses, which are compared exactly.
- Timezone: `America/Denver` for all day boundaries.
- Dates: `date` is `YYYY-MM-DD` (local). Timestamps are RFC 3339 UTC.
- Numbers: kcal is an integer >= 0. Macros are numbers >= 0 in grams,
  max 1 decimal place. Weight is a number > 0 in lb, max 1 decimal
  place. Quantities are numbers > 0.
- IDs: server-generated opaque strings (UUIDs). Clients never invent IDs
  except `idempotency_key`.
- Idempotency: `log_entry`, `log_weight`, `create_list`, `create_task`,
  `create_asset`, `create_maintenance_task`, `record_maintenance`,
  `record_mileage` and `create_note` accept a client-generated `idempotency_key` (unique
  per logical operation, per user). Replaying
  the same key with the same payload returns the original result with
  HTTP 200 and `idempotent_replay: true` and creates no duplicate.
  Same key + different payload returns 409 `idempotency_conflict`.
- Errors: all errors use this shape with an appropriate HTTP status
  (400 validation, 401 unauthenticated, 404 not found, 409 idempotency
  conflict, 502 upstream failure where specified):
  ```json
  { "error": { "code": "validation_error", "message": "kcal must be >= 0", "request_id": "1d6b0c0e-6c0e-4f6e-9b3a-2f3c8a1e5d77" } }
  ```
  `code` is a stable snake_case string; `message` is human-readable and
  not parsed by clients. Every error body the service produces for a
  REST route or an MCP tool call also carries a `request_id` (the id of
  that request in the service's request log): quote it when reporting a
  failure. The OAuth layer in front of `/mcp` answers its own failures
  without one: the provider's `401` challenge for a missing or invalid
  bearer, the `403 insufficient_scope` for a grant approved without the
  `toolbox` scope, and a plain `401 unauthorized` (no challenge) when an
  accepted grant no longer resolves to a user. The throttle's `429 rate_limited` from
  that layer (on `/mcp` and `/oauth/register`) carries a fresh `request_id`
  that appears in no log row. Over MCP, handler errors surface as a tool
  result with `isError: true` and the same object as its content.
- MCP failures come in four shapes, by where they happen:
  1. **Protocol errors** are JSON-RPC `error` objects in an HTTP 200:
     `-32601` for an unknown method, and `-32602` for an unknown tool, a
     tool whose module is not enabled for the caller, or arguments that
     fail the tool's `inputSchema`.
  2. **Tool failures** (the operation ran and the handler refused it:
     not found, validation inside the handler, upstream trouble) are a
     normal `result` with `isError: true`, whose content is the
     standard error object above, `request_id` included.
  3. **Transport errors** are plain HTTP errors with the standard error
     body: `401` and `403` for credentials, `400` for a body that is not
     one JSON-RPC message, `413` for an oversized body.
  4. **Unexpected failures** are a `500 internal_error` with the same
     body and a `request_id`.

  Every shape is logged with its `request_id`, so quoting it always
  finds the row.
- Unexpected failures on the sign-in and invite routes (`GET` and
  `POST /auth/verify`, `GET /invite/:token`, `POST
  /invite/:token/accept`) get the same treatment as API failures: a
  `request_id` (also in an `x-request-id` header), one request-log row
  under the route template (never the URL, which holds a token), and the
  cause in the Worker log. A client that sends `Accept:
  application/json` gets the standard JSON error; a browser gets an HTML
  page that shows the `request_id`. This covers thrown errors (a 500, or
  an `HttpError` with its own status). The expected, deliberately generic
  refusals (an invalid or expired link, signups disabled, an invalid
  invite) are returned pages that carry no
  `request_id` and write no row: logging each probe of an unauthenticated
  route would let anyone grow the log (#89).
- Size limits (#50): request bodies are capped at 64 KB (65,536
  bytes). A larger body is rejected with 413 `payload_too_large`
  before it is parsed, on every surface (REST, MCP, admin). Free-text
  fields have per-field maxima, declared as `maxLength` in each tool's
  input schema and enforced identically on REST and MCP: names and
  titles 200 characters; calorie `description` 500; `serving_label`
  200; notes/details fields 5,000; `note` 1,000; IDs and
  `idempotency_key` 128. Violations return 400 `validation_error`
  (over MCP, a JSON-RPC `-32602` invalid-params error with the same
  message).
- Argument validation (#82): arguments are validated server-side
  against each tool's declared `inputSchema` before the operation
  runs, on both surfaces: required fields, types, string lengths,
  enums, numeric ranges, and `YYYY-MM-DD` date formats. Unknown
  arguments are rejected. The same violation produces the same
  message on REST and MCP.
- Pagination (#78): list operations are bounded, with three exceptions
  that return their whole result (tracked in #162): `get_mileage`
  (the full reading history), `get_due` and `get_due_maintenance`.
  The expenses module's `get_balances` (one latest snapshot per
  account) and `get_spending_summary` (one row per category in the
  range) are whole-result reads of the same kind.
  The paginated list operations accept `limit` (default 50, maximum
  200) and `cursor` (an opaque string; pass back the previous response's `next_cursor` verbatim,
  never construct one) and return `next_cursor` alongside the list:
  non-null when the returned page is full (a full page may be
  followed by one empty final page), null when the list is
  exhausted. This applies to `list_lists`, `list_tasks`,
  `list_assets`, `get_asset_maintenance` (whose two lists share
  one pagination window), `list_notes` and `search_notes` on both
  surfaces, to the expenses lists (`list_accounts`,
  `list_transactions`, `list_balance_snapshots`,
  `list_recurring_streams`), and to the core lists
  (API tokens, account sessions, admin invites, admin flags) with
  the same bounds. A `limit` outside 1–200 is rejected with 400
  `validation_error` (MCP: `-32602`); an undecodable `cursor` is a
  400 on both surfaces.
- Soft delete: deletes are soft. Deleted entries never appear in totals,
  lists, or `undo_last` eligibility.
- Enablement: a module's routes and tools exist only for users who have
  that module enabled. Disabled module routes return 404
  `tool_not_enabled`; its tools are absent from MCP `tools/list`.

## Core operations

### GET /api/v1/tools

Lists all modules with the caller's state (`implemented: false` is a
placeholder module with no tools yet; the `enabled` flags below are what
a user who has switched on calories, tasks and maintenance sees):

<!-- example: core/tools.response 200 -->
```json
{ "tools": [
  { "key": "calories", "name": "Calories", "implemented": true, "enabled": true },
  { "key": "tasks", "name": "Tasks", "implemented": true, "enabled": true },
  { "key": "expenses", "name": "Expenses", "implemented": true, "enabled": false },
  { "key": "maintenance", "name": "Maintenance", "implemented": true, "enabled": true },
  { "key": "recipes", "name": "Recipes", "implemented": true, "enabled": false },
  { "key": "notes", "name": "Notes", "implemented": true, "enabled": false }
] }
```

### GET /api/v1/modules

Lists all modules with catalogue metadata and the caller's state.
`available` says whether the caller can enable the module at all: it
is false while a `module:<key>` feature flag exists and resolves off
for the caller (the module ships dark for them until the gate opens),
and true when no such flag exists or the flag resolves on.
`enabled` is the caller's effective state, which the gate holds at
false while it is closed even if a stored toggle is on:

<!-- example: core/modules.response 200 -->
```json
{ "modules": [
  { "key": "calories", "name": "Calories", "description": "Log meals, search foods, and track calories and weight against daily targets.", "implemented": true, "available": true, "enabled": true },
  { "key": "tasks", "name": "Tasks", "description": "To-do lists and task tracking.", "implemented": true, "available": true, "enabled": true },
  { "key": "expenses", "name": "Expenses", "description": "Accounts, transactions, balances, and recurring bills, with manual logging and imports.", "implemented": true, "available": false, "enabled": false },
  { "key": "maintenance", "name": "Maintenance", "description": "Maintenance reminders for your home, vehicles, and equipment.", "implemented": true, "available": true, "enabled": true },
  { "key": "recipes", "name": "Recipes", "description": "Store, find, and reuse recipes with per-serving nutrition.", "implemented": true, "available": false, "enabled": false },
  { "key": "notes", "name": "Notes", "description": "Free-form notes with tags and text search.", "implemented": true, "available": false, "enabled": false }
] }
```

### PATCH /api/v1/modules

Enables or disables one module for the caller. Body:
`{ "key": "calories", "enabled": false }`. Returns the updated entry as
`{ "module": { ... } }` (same shape as one element of the GET list).
The returned `enabled` is the module's *effective* state for the
caller, not merely the requested toggle: a `module:<key>` gate flag
can hold it at false while the gate is closed. Enabling a module
whose gate flag resolves off for the caller is refused with 400
`module_not_available` and stores nothing; disabling is always
allowed. Idempotent. Unknown key: 404 `module_not_found`. Malformed
body: 400 `validation_error`. Users can only toggle their own modules;
the tenant is implied by auth. The public page at `GET /tools` is a
thin UI over these two endpoints.

### MCP endpoint

`POST /mcp` speaks JSON-RPC 2.0: `initialize`, `tools/list`,
`tools/call`, `ping`. `tools/list` returns only the caller's enabled
modules' tools. Each MCP tool below has exactly the name, arguments, and
return value of its REST counterpart; arguments are the request fields
as a JSON object and returns are the response body as a JSON object.

Protocol versions and batches (`src/core/version.js`):

- `initialize` negotiates `protocolVersion`: a supported version
  (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`) is echoed
  back; anything else, or a missing value, gets the latest supported
  one (`2025-11-25`) and the client decides whether to continue.
- After `initialize`, a client following `2025-06-18` or later sends
  `MCP-Protocol-Version`. An absent header is served; a value outside
  the supported list is a `400 validation_error` (except on `initialize`
  itself, where an unsupported version is negotiated down instead).
- Input-schema violations on `tools/call` are JSON-RPC `-32602` errors,
  not `isError` tool results. This predates `2025-11-25`, which prefers
  the latter, and is a known deviation.
- JSON-RPC **batches are not supported**: an array body is a `400
  validation_error` and nothing in it runs. Protocol `2025-03-26` has
  servers receive batches and `2025-06-18` removed them; this server
  stays on one message per HTTP request so that each request is one
  call for the daily cap, one row in the request log and one unit for
  retries. No known client sends batches. Send one message per `POST`.
- The service version in `/health` and `serverInfo.version` is one
  constant, `SERVER_VERSION`, pinned to `package.json` by a test.

## Shared types (calories)

```ts
type Meal = "breakfast" | "lunch" | "dinner" | "snack";
type Source = "usda" | "openfoodfacts" | "estimate" | "manual" | "cache";

interface Nutrition {
  kcal: number;        // integer, >= 0
  protein_g: number;   // >= 0, 1dp
  carbs_g: number;     // >= 0, 1dp
  fat_g: number;       // >= 0, 1dp
}

interface Entry {
  id: string;
  date: string;              // YYYY-MM-DD, local
  occurred_at: string;       // RFC 3339 UTC
  meal: Meal;
  description: string;       // non-empty
  quantity: number;          // > 0, in units of serving_label
  serving_label: string;     // e.g. "5 crackers (16g)"
  nutrition: Nutrition;      // TOTALS for the quantity logged, not per-serving
  source: Source;
  upc: string | null;        // GTIN/UPC digits only
  food_ref: string | null;   // foods_cache key or USDA fdcId, if resolved
  note: string | null;
  created_at: string;
  deleted_at: string | null;
}

interface DayTotals {
  date: string;
  nutrition: Nutrition;      // sum over non-deleted entries for the date
  entry_count: number;
  target_kcal: number | null;
  remaining_kcal: number | null;  // null if no target set; may be negative
  target_protein_g: number | null;
}

interface FoodCandidate {
  food_ref: string;
  name: string;
  brand: string | null;
  upc: string | null;
  serving_label: string;
  nutrition_per_serving: Nutrition;
  source: Exclude<Source, "estimate" | "manual">;
}
```

## Calories operations

### log_entry — `POST /api/v1/entries` · MCP `log_entry`

Creates one entry. The caller has already resolved nutrition — this
endpoint does NOT look foods up. Totals in the request are for the full
quantity logged.

Request:
```json
{
  "idempotency_key": "uuid (optional)",
  "date": "2026-11-29 (optional; default: Denver date of occurred_at)",
  "occurred_at": "RFC 3339 (optional, default: now)",
  "meal": "snack",
  "description": "Ritz Original Crackers",
  "quantity": 2,
  "serving_label": "5 crackers (16g)",
  "nutrition": { "kcal": 160, "protein_g": 2, "carbs_g": 20, "fat_g": 9 },
  "source": "usda",
  "upc": "044000031114 (optional)",
  "food_ref": "string (optional)",
  "note": "string (optional)"
}
```
Response `201`: `{ "entry": Entry, "today": DayTotals, "idempotent_replay": false }`.
Validation failures: 400.

### get_today — `GET /api/v1/today` · MCP `get_today`

Optional `?date=YYYY-MM-DD` overrides today.
Response `200`: `{ "day": DayTotals, "entries": Entry[] }` — non-deleted,
for that date, sorted by `occurred_at` ascending.

### get_range — `GET /api/v1/range?from=&to=` · MCP `get_range`

Inclusive on both ends; `from <= to`, max span 366 days, else 400.
Response `200`: `{ "days": DayTotals[], "entries": Entry[] }`. Every
calendar day in the range appears in `days`, including zero-entry days.

### search_food — `GET /api/v1/foods/search?q=|upc=&limit=` · MCP `search_food`

Exactly one of `q` or `upc` is required, else 400. `limit` optional,
default 5, max 10. Lookup order (mandatory): 1) `foods_cache` by UPC or
normalized name, 2) USDA FoodData Central, 3) Open Food Facts (fallback,
and primary for UPC misses in USDA). Successful upstream results are
written to `foods_cache` before responding. This operation NEVER creates
an entry.

Response `200`: `{ "candidates": FoodCandidate[], "cached": boolean }`.
No matches is NOT an error (`200`, `candidates: []`). If all upstreams
are unreachable AND the cache misses: `502 upstream_unavailable`.

### log_weight — `POST /api/v1/weights` · MCP `log_weight`

Upserts one weight per local date; logging again for the same date
replaces it. Request: `{ "idempotency_key": "uuid (optional)",
"date": "YYYY-MM-DD (optional, default today)", "weight_lb": 185.4 }`.

Response `201` (`200` when an existing date was replaced):
```json
{ "weight": { "date": "2026-11-29", "weight_lb": 185.4 }, "trend_7d_avg_lb": 186.1 }
```
`trend_7d_avg_lb` is the mean of logged weights in the 7 days ending on
`date` inclusive, 1dp.

Also: `GET /api/v1/weights?from=&to=` returns
`{ "weights": [{ "date": "...", "weight_lb": 0 }] }` sorted ascending,
same range validation as `get_range`.

### undo_last — `POST /api/v1/entries/undo-last` · MCP `undo_last`

No body. Soft-deletes the caller's most recent non-deleted entry (by
`created_at`, across all dates). Response `200`:
`{ "undone": Entry, "today": DayTotals }` where `today` is the totals
for the undone entry's date after the delete. Nothing to undo: `404`
`nothing_to_undo`.

### delete_entry — `DELETE /api/v1/entries/{id}` · MCP `delete_entry { entry_id }`

Soft-deletes that entry. Response `200`: `{ "deleted": Entry }`.
Unknown, already-deleted, or **another user's** id: `404 entry_not_found`.

### get_settings / update_target — `GET|PATCH /api/v1/settings` · MCP same names

`GET` response `200`:
```json
{ "settings": { "target_kcal": null, "target_protein_g": null, "goal": null, "timezone": "America/Denver" } }
```
`goal` is `"lose" | "maintain" | "gain" | null`. All target fields start
`null`; the server NEVER invents a target.

`PATCH` takes a partial object; only provided fields change, and any
field may be set to `null` to clear it. Response `200` with the full
updated settings. Validation: target_kcal integer > 0 if non-null;
target_protein_g >= 0 if non-null; goal in enum if non-null. Else 400.

## Tasks operations

Module key `tasks`. Lists and tasks. Seven MCP tools, plus two REST-only
list operations (`rename_list`, `delete_list`) that have no MCP tool.
Everything else has the identical name, arguments and return shape on
both surfaces. On REST the `{id}` / `{list_id}` below is the path
segment; over MCP it is the `id` / `list_id` argument.

```ts
type Priority = "low" | "normal" | "high";
type TaskStatus = "open" | "done";

interface TaskList {
  id: string;
  name: string;               // 1-200 characters
  created_at: string;         // RFC 3339 UTC
  updated_at: string;
  deleted_at: string | null;
}

interface Task {
  id: string;
  list_id: string;
  title: string;              // 1-200 characters
  notes: string | null;       // <= 5,000 characters
  due_date: string | null;    // YYYY-MM-DD
  priority: Priority;         // default "normal"
  status: TaskStatus;         // "open" on creation
  completed_at: string | null; // set when status becomes "done", cleared on "open"
  position: number;           // 1-based, per list; new tasks go to the end
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}
```

Unknown ids and ids that belong to another user are the same `404`
(`list_not_found`, `task_not_found`). Deletes are soft.

### create_list — `POST /api/v1/tasks/lists` · MCP `create_list`

Request: `name` (required, 1-200), `idempotency_key` (optional).
Response `201`: `{ "list": TaskList, "idempotent_replay": false }`.
Replaying the same `idempotency_key` with the same payload returns the
original result with `200` and `"idempotent_replay": true`; the same key
with a different payload is `409 idempotency_conflict`.

<!-- example: tasks/create_list.request -->
```json
{ "name": "Errands" }
```
<!-- example: tasks/create_list.response 201 -->
```json
{
  "list": {
    "id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
    "name": "Errands",
    "created_at": "2026-12-05T19:39:02.622Z",
    "updated_at": "2026-12-05T19:39:02.622Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

A replay (`200`):

<!-- example: tasks/replay.response 200 -->
```json
{
  "list": {
    "id": "93694b05-f2e0-4019-957d-31e5a9aa920b",
    "name": "Garage",
    "created_at": "2026-12-05T19:39:26.326Z",
    "updated_at": "2026-12-05T19:39:26.326Z",
    "deleted_at": null
  },
  "idempotent_replay": true
}
```

A reused key with a different payload (`409`):

<!-- example: tasks/error_idempotency_conflict.response 409 -->
```json
{
  "error": {
    "code": "idempotency_conflict",
    "message": "idempotency_key was already used with a different payload",
    "request_id": "3ce418ad-cfe0-4636-9c05-0a30da95a816"
  }
}
```

### list_lists — `GET /api/v1/tasks/lists?limit=&cursor=` · MCP `list_lists`

Paginated (see Conventions). Response `200`:
`{ "lists": TaskList[], "next_cursor": string | null }`. The default list,
named `Inbox`, comes first and is created on first use, so a new user
always sees at least one list. (If the Inbox is renamed, a fresh Inbox
appears on the next call; the renamed list keeps its tasks.) Other lists
follow in creation order.

<!-- example: tasks/list_lists.response 200 -->
```json
{
  "lists": [
    {
      "id": "17885b72-09f6-4320-9860-bcbf29f6a2b0",
      "name": "Inbox",
      "created_at": "2026-12-05T19:39:02.623Z",
      "updated_at": "2026-12-05T19:39:02.623Z",
      "deleted_at": null
    },
    {
      "id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
      "name": "Errands",
      "created_at": "2026-12-05T19:39:02.622Z",
      "updated_at": "2026-12-05T19:39:02.622Z",
      "deleted_at": null
    }
  ],
  "next_cursor": null
}
```

### rename_list — `PATCH /api/v1/tasks/lists/{list_id}` (REST only)

Body: `{ "name": "..." }` (required, 1-200). Response `200`:
`{ "list": TaskList }`. Unknown or foreign list: `404 list_not_found`.

<!-- example: tasks/rename_list.request -->
```json
{ "name": "Errands and chores" }
```
<!-- example: tasks/rename_list.response 200 -->
```json
{
  "list": {
    "id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
    "name": "Errands and chores",
    "created_at": "2026-12-05T19:39:02.622Z",
    "updated_at": "2026-12-05T19:39:02.623Z",
    "deleted_at": null
  }
}
```

### delete_list — `DELETE /api/v1/tasks/lists/{list_id}` (REST only)

Soft-deletes the list and its **open** tasks together, atomically. Done
tasks keep `deleted_at: null`: they stay readable and patchable by id as
history. The Inbox cannot be deleted while it is the only remaining
list (`400 validation_error`, "cannot delete the last remaining
list"). Response `200`: `{ "deleted": TaskList }`. Unknown or foreign
list: `404 list_not_found`.

<!-- example: tasks/delete_list.response 200 -->
```json
{
  "deleted": {
    "id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
    "name": "Errands and chores",
    "created_at": "2026-12-05T19:39:02.622Z",
    "updated_at": "2026-12-05T19:39:02.627Z",
    "deleted_at": "2026-12-05T19:39:02.627Z"
  }
}
```

### create_task — `POST /api/v1/tasks` · MCP `create_task`

Request: `title` (required, 1-200); `list_id` (optional; absent or
`null` means the Inbox); `notes` (optional, `null` allowed, <= 5,000);
`due_date` (optional, `YYYY-MM-DD` or `null`); `priority` (optional,
default `normal`); `idempotency_key` (optional). The task is appended to
the end of its list. Response `201`:
`{ "task": Task, "idempotent_replay": false }`. A `list_id` that is
unknown or another user's: `404 list_not_found`.

<!-- example: tasks/create_task.request -->
```json
{
  "list_id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
  "title": "Renew registration",
  "notes": "Bring proof of insurance",
  "due_date": "2099-01-15",
  "priority": "high"
}
```
<!-- example: tasks/create_task.response 201 -->
```json
{
  "task": {
    "id": "d9708d3a-d67a-4138-a717-f9197df4f3dc",
    "list_id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
    "title": "Renew registration",
    "notes": "Bring proof of insurance",
    "due_date": "2099-01-15",
    "priority": "high",
    "status": "open",
    "completed_at": null,
    "position": 1,
    "created_at": "2026-12-05T19:39:02.624Z",
    "updated_at": "2026-12-05T19:39:02.624Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

A validation failure (`400`):

<!-- example: tasks/error_validation.response 400 -->
```json
{
  "error": {
    "code": "validation_error",
    "message": "title must be non-empty",
    "request_id": "0ec9b64d-3e88-4efa-bce9-5990e808c667"
  }
}
```

### list_tasks — `GET /api/v1/tasks?list_id=&status=&due_before=&overdue=&limit=&cursor=` · MCP `list_tasks`

Paginated. All filters optional and combined with AND: `list_id`;
`status` (`open` | `done`); `due_before` (`YYYY-MM-DD`, exclusive;
tasks with no due date never match); `overdue` (`true` means open and
due before today, America/Denver; over REST only the literal `true`
turns it on). Sorted by due date ascending with undated tasks last,
then `position`, then `created_at`. Without `status`, open and done
tasks are both returned; soft-deleted tasks never are. Response `200`:
`{ "tasks": Task[], "next_cursor": string | null }`.

<!-- example: tasks/list_tasks.response 200 -->
```json
{
  "tasks": [
    {
      "id": "d9708d3a-d67a-4138-a717-f9197df4f3dc",
      "list_id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
      "title": "Renew registration",
      "notes": "Bring proof of insurance",
      "due_date": "2099-01-15",
      "priority": "high",
      "status": "open",
      "completed_at": null,
      "position": 1,
      "created_at": "2026-12-05T19:39:02.624Z",
      "updated_at": "2026-12-05T19:39:02.624Z",
      "deleted_at": null
    }
  ],
  "next_cursor": null
}
```

### update_task — `PATCH /api/v1/tasks/{id}` · MCP `update_task`

Partial update: `id` (MCP; the path on REST) plus any of `title`,
`notes` (`null` clears), `due_date` (`null` clears), `priority`,
`status`, `list_id`. Setting `status` to `done` stamps `completed_at`
(unchanged if already done); `open` reopens it and clears
`completed_at`. A `list_id` that differs from the current one moves the
task to the end of that list; it must be the caller's own live list, else
`404 list_not_found`. Response `200`: `{ "task": Task }`. Unknown,
foreign or deleted task: `404 task_not_found`.

<!-- example: tasks/update_task.request -->
```json
{ "status": "done" }
```
<!-- example: tasks/update_task.response 200 -->
```json
{
  "task": {
    "id": "d9708d3a-d67a-4138-a717-f9197df4f3dc",
    "list_id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
    "title": "Renew registration",
    "notes": "Bring proof of insurance",
    "due_date": "2099-01-15",
    "priority": "high",
    "status": "done",
    "completed_at": "2026-12-05T19:39:02.625Z",
    "position": 1,
    "created_at": "2026-12-05T19:39:02.624Z",
    "updated_at": "2026-12-05T19:39:02.625Z",
    "deleted_at": null
  }
}
```

### delete_task — `DELETE /api/v1/tasks/{id}` · MCP `delete_task { id }`

Soft-deletes the task. Response `200`: `{ "deleted": Task }` with
`deleted_at` set. A task that is unknown, foreign, or already deleted:
`404 task_not_found`.

<!-- example: tasks/delete_task.response 200 -->
```json
{
  "deleted": {
    "id": "d9708d3a-d67a-4138-a717-f9197df4f3dc",
    "list_id": "dd857f2b-e9fb-4b57-bfd9-c9abbfe5d05a",
    "title": "Renew registration",
    "notes": "Bring proof of insurance",
    "due_date": "2099-01-15",
    "priority": "high",
    "status": "done",
    "completed_at": "2026-12-05T19:39:02.625Z",
    "position": 1,
    "created_at": "2026-12-05T19:39:02.624Z",
    "updated_at": "2026-12-05T19:39:02.626Z",
    "deleted_at": "2026-12-05T19:39:02.626Z"
  }
}
```

<!-- example: tasks/error_not_found.response 404 -->
```json
{
  "error": {
    "code": "task_not_found",
    "message": "task not found",
    "request_id": "9671a39a-621b-46fc-8a44-df11254afaf3"
  }
}
```

### get_due — `GET /api/v1/tasks/due` · MCP `get_due`

No arguments, not paginated. Open, non-deleted tasks that have a due
date, in three buckets by America/Denver day: `overdue` (before
today), `today`, and `next_7_days` (after today, up to and including
today + 7). Each bucket is sorted by due date, then `position`, then
`created_at`. Response `200`:
`{ "overdue": Task[], "today": Task[], "next_7_days": Task[] }`.

<!-- example: tasks/get_due.response 200 -->
```json
{
  "overdue": [
    {
      "id": "a4245194-b2a9-4c5a-8a68-b9207f36afdc",
      "list_id": "9d0c5500-2234-4ce9-b139-2f630bbc2859",
      "title": "File old form",
      "notes": null,
      "due_date": "2000-01-01",
      "priority": "normal",
      "status": "open",
      "completed_at": null,
      "position": 3,
      "created_at": "2026-12-05T19:39:13.685Z",
      "updated_at": "2026-12-05T19:39:13.685Z",
      "deleted_at": null
    }
  ],
  "today": [
    {
      "id": "9b3287be-026b-40e4-8903-58d802a39a4f",
      "list_id": "9d0c5500-2234-4ce9-b139-2f630bbc2859",
      "title": "Pay water bill",
      "notes": null,
      "due_date": "2026-12-05",
      "priority": "normal",
      "status": "open",
      "completed_at": null,
      "position": 1,
      "created_at": "2026-12-05T19:39:13.684Z",
      "updated_at": "2026-12-05T19:39:13.684Z",
      "deleted_at": null
    }
  ],
  "next_7_days": [
    {
      "id": "d43194b2-12a3-4659-a7df-f3490b08f3a2",
      "list_id": "9d0c5500-2234-4ce9-b139-2f630bbc2859",
      "title": "Mail package",
      "notes": null,
      "due_date": "2026-12-08",
      "priority": "normal",
      "status": "open",
      "completed_at": null,
      "position": 2,
      "created_at": "2026-12-05T19:39:13.684Z",
      "updated_at": "2026-12-05T19:39:13.684Z",
      "deleted_at": null
    }
  ]
}
```

## Maintenance operations

Module key `maintenance`. Assets (a home, a vehicle, equipment),
maintenance items on an asset, records of completed work, and odometer
readings. An item is either a **recurring schedule** (it has an
interval) or a **one-off** (no interval: a single repair or service
with a due date, completed once). Thirteen tools; each has a REST route
with the identical name, arguments and return shape. Over REST the
`{id}` below is the path segment; over MCP it is the `id` argument.

```ts
type IntervalUnit = "day" | "week" | "month" | "year";

interface Asset {
  id: string;
  name: string;                // 1-200 characters
  type: string;                // free text, 1-100; default "other"
  details: string | null;      // make/model/year/VIN notes, <= 5,000
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface MaintenanceTask {    // a schedule, or a one-off when the interval is null
  id: string;
  asset_id: string;
  title: string;               // 1-200 characters
  interval_value: number | null;      // integer >= 1; null = one-off
  interval_unit: IntervalUnit | null; // null = one-off (always null together)
  last_completed_date: string | null; // YYYY-MM-DD
  next_due: string;                   // YYYY-MM-DD; a one-off's due date
  completed_at: string | null;        // YYYY-MM-DD a one-off was completed; null while open
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  asset_name?: string;         // present only in get_due_maintenance
}

interface ServiceRecord {      // completed work
  id: string;
  asset_id: string;
  task_id: string | null;      // the item it completed, if any
  title: string;
  performed_at: string;        // YYYY-MM-DD
  cost_cents: number | null;   // integer >= 0
  notes: string | null;        // <= 5,000
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface MileageReading {
  id: string;
  asset_id: string;
  reading: number;             // integer >= 0
  recorded_on: string;         // YYYY-MM-DD
  created_at: string;
  deleted_at: string | null;
}
```

Unknown ids and ids that belong to another user are the same `404`
(`asset_not_found`, `maintenance_task_not_found`). Deletes are soft.

### create_asset — `POST /api/v1/maintenance/assets` · MCP `create_asset`

Request: `name` (required), `type` (optional, default `other`),
`details` (optional, `null` allowed), `idempotency_key` (optional).
Response `201`: `{ "asset": Asset, "idempotent_replay": false }`
(idempotent replay: see `create_list`).

<!-- example: maintenance/create_asset.request -->
```json
{ "name": "Subaru Outback", "type": "vehicle", "details": "2019, VIN ending 4821" }
```
<!-- example: maintenance/create_asset.response 201 -->
```json
{
  "asset": {
    "id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "name": "Subaru Outback",
    "type": "vehicle",
    "details": "2019, VIN ending 4821",
    "created_at": "2026-12-05T19:39:02.628Z",
    "updated_at": "2026-12-05T19:39:02.628Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

### list_assets — `GET /api/v1/maintenance/assets?limit=&cursor=` · MCP `list_assets`

Paginated; sorted by name, then creation. Response `200`:
`{ "assets": Asset[], "next_cursor": string | null }`.

<!-- example: maintenance/list_assets.response 200 -->
```json
{
  "assets": [
    {
      "id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
      "name": "Subaru Outback",
      "type": "vehicle",
      "details": "2019, VIN ending 4821",
      "created_at": "2026-12-05T19:39:02.628Z",
      "updated_at": "2026-12-05T19:39:02.628Z",
      "deleted_at": null
    }
  ],
  "next_cursor": null
}
```

### get_asset — `GET /api/v1/maintenance/assets/{id}` · MCP `get_asset { id }`

Response `200`: `{ "asset": Asset }`. Unknown or foreign: `404 asset_not_found`.

<!-- example: maintenance/get_asset.response 200 -->
```json
{
  "asset": {
    "id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "name": "Subaru Outback",
    "type": "vehicle",
    "details": "2019, VIN ending 4821",
    "created_at": "2026-12-05T19:39:02.628Z",
    "updated_at": "2026-12-05T19:39:02.628Z",
    "deleted_at": null
  }
}
```

### update_asset — `PATCH /api/v1/maintenance/assets/{id}` · MCP `update_asset`

Partial update of `name`, `type`, `details` (`null` clears). Response
`200`: `{ "asset": Asset }`. `404 asset_not_found`.

<!-- example: maintenance/update_asset.request -->
```json
{ "details": "2019, 62k miles" }
```
<!-- example: maintenance/update_asset.response 200 -->
```json
{
  "asset": {
    "id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "name": "Subaru Outback",
    "type": "vehicle",
    "details": "2019, 62k miles",
    "created_at": "2026-12-05T19:39:02.628Z",
    "updated_at": "2026-12-05T19:39:02.629Z",
    "deleted_at": null
  }
}
```

### delete_asset — `DELETE /api/v1/maintenance/assets/{id}` · MCP `delete_asset { id }`

Soft-deletes the asset together with its maintenance schedules, service
records and mileage readings, atomically. Response `200`:
`{ "deleted": Asset }`. `404 asset_not_found` afterwards (and for an
unknown or foreign id).

<!-- example: maintenance/delete_asset.response 200 -->
```json
{
  "deleted": {
    "id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "name": "Subaru Outback",
    "type": "vehicle",
    "details": "2019, 62k miles",
    "created_at": "2026-12-05T19:39:02.628Z",
    "updated_at": "2026-12-05T19:39:02.640Z",
    "deleted_at": "2026-12-05T19:39:02.640Z"
  }
}
```

<!-- example: maintenance/error_not_found.response 404 -->
```json
{
  "error": {
    "code": "asset_not_found",
    "message": "asset not found",
    "request_id": "7bc75bdd-3140-4d3c-bd09-6698889e26cc"
  }
}
```

### create_maintenance_task — `POST /api/v1/maintenance/tasks` · MCP `create_maintenance_task`

Creates a maintenance item. Request: `asset_id`, `title` (required);
`interval_value` (integer >= 1) and `interval_unit` (an optional pair);
`first_due_date`, `last_completed_date` (optional, `YYYY-MM-DD` or
`null`); `idempotency_key` (optional). With both interval fields the
item is a recurring schedule: `next_due` is `first_due_date` if given
(today or a past date is allowed, for work already due); else
`last_completed_date` plus the interval; else today (Denver) plus the
interval. With neither, the item is a **one-off**: `interval_value` and
`interval_unit` are `null` in its shape, and `next_due` is
`first_due_date` if given, else today (Denver). Giving exactly one of
the pair is a `400 validation_error`. Response `201`: `{ "task": MaintenanceTask, "idempotent_replay": false }`.
Unknown or foreign asset: `404 asset_not_found`.

<!-- example: maintenance/create_maintenance_task.request -->
```json
{
  "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
  "title": "Oil change",
  "interval_value": 6,
  "interval_unit": "month",
  "last_completed_date": "2098-06-01"
}
```
<!-- example: maintenance/create_maintenance_task.response 201 -->
```json
{
  "task": {
    "id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "title": "Oil change",
    "interval_value": 6,
    "interval_unit": "month",
    "last_completed_date": "2098-06-01",
    "next_due": "2098-12-01",
    "completed_at": null,
    "created_at": "2026-12-05T19:39:02.629Z",
    "updated_at": "2026-12-05T19:39:02.629Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

### update_maintenance_task — `PATCH /api/v1/maintenance/tasks/{id}` · MCP `update_maintenance_task`

Partial update of `title`, `interval_value`, `interval_unit`, `next_due`
(`YYYY-MM-DD`). Setting `next_due` reschedules (for a one-off, it moves
the due date); changing the interval alone does **not** move an existing
`next_due`. An item cannot change kind: setting an interval on a
one-off, or clearing a schedule's interval (both fields `null`, or
exactly one of them), is a `400 validation_error`. Response `200`:
`{ "task": MaintenanceTask }`. `404 maintenance_task_not_found`.

<!-- example: maintenance/update_maintenance_task.request -->
```json
{ "next_due": "2098-12-15" }
```
<!-- example: maintenance/update_maintenance_task.response 200 -->
```json
{
  "task": {
    "id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "title": "Oil change",
    "interval_value": 6,
    "interval_unit": "month",
    "last_completed_date": "2098-06-01",
    "next_due": "2098-12-15",
    "completed_at": null,
    "created_at": "2026-12-05T19:39:02.629Z",
    "updated_at": "2026-12-05T19:39:02.629Z",
    "deleted_at": null
  }
}
```

### delete_maintenance_task — `DELETE /api/v1/maintenance/tasks/{id}` · MCP `delete_maintenance_task { id }`

Soft-deletes the item (schedule or one-off). Response `200`: `{ "deleted": MaintenanceTask }`.
`404 maintenance_task_not_found`.

<!-- example: maintenance/delete_maintenance_task.response 200 -->
```json
{
  "deleted": {
    "id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "title": "Oil change",
    "interval_value": 6,
    "interval_unit": "month",
    "last_completed_date": "2098-12-10",
    "next_due": "2099-06-10",
    "completed_at": null,
    "created_at": "2026-12-05T19:39:02.629Z",
    "updated_at": "2026-12-05T19:39:02.639Z",
    "deleted_at": "2026-12-05T19:39:02.639Z"
  }
}
```

### get_asset_maintenance — `GET /api/v1/maintenance/assets/{id}/maintenance?limit=&cursor=` · MCP `get_asset_maintenance`

An asset's items (schedules and one-offs, by `next_due` ascending;
completed one-offs are included, with `completed_at` set) and service
records (newest `performed_at` first). Both lists share **one**
pagination window (`limit`/`cursor`): `next_cursor` is non-null when
either list filled its page. Response `200`:
`{ "tasks": MaintenanceTask[], "records": ServiceRecord[], "next_cursor": string | null }`.
`404 asset_not_found`.

<!-- example: maintenance/get_asset_maintenance.response 200 -->
```json
{
  "tasks": [
    {
      "id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
      "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
      "title": "Oil change",
      "interval_value": 6,
      "interval_unit": "month",
      "last_completed_date": "2098-12-10",
      "next_due": "2099-06-10",
      "completed_at": null,
      "created_at": "2026-12-05T19:39:02.629Z",
      "updated_at": "2026-12-05T19:39:02.630Z",
      "deleted_at": null
    }
  ],
  "records": [
    {
      "id": "d3278c58-5852-46d8-b64c-034b5685834a",
      "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
      "task_id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
      "title": "Oil change",
      "performed_at": "2098-12-10",
      "cost_cents": 8995,
      "notes": "Synthetic 0W-20",
      "created_at": "2026-12-05T19:39:02.630Z",
      "updated_at": "2026-12-05T19:39:02.630Z",
      "deleted_at": null
    }
  ],
  "next_cursor": null
}
```

### record_maintenance — `POST /api/v1/maintenance/records` · MCP `record_maintenance`

Records completed work. Request: `asset_id`, `title`, `performed_at`
(`YYYY-MM-DD`) required; `task_id` (optional, `null` allowed),
`cost_cents` (optional integer >= 0), `notes` (optional),
`idempotency_key` (optional). With `task_id` for a recurring schedule,
the schedule advances in the same atomic write: `last_completed_date`
becomes `performed_at` and `next_due` becomes `performed_at` plus the
interval. With `task_id` for a one-off item, the item is **completed**
instead: `completed_at` and `last_completed_date` become `performed_at`
and `next_due` does not move — no new due date is generated, and the
item leaves the due view. Recording against an already-completed
one-off is a `400 validation_error`. The item must belong to the same
asset, else `404 maintenance_task_not_found`. Response `201`:
`{ "record": ServiceRecord, "task": MaintenanceTask | null, "idempotent_replay": false }`
where `task` is the advanced schedule or the completed one-off, or
`null` when no `task_id` was given.

<!-- example: maintenance/record_maintenance.request -->
```json
{
  "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
  "task_id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
  "title": "Oil change",
  "performed_at": "2098-12-10",
  "cost_cents": 8995,
  "notes": "Synthetic 0W-20"
}
```
<!-- example: maintenance/record_maintenance.response 201 -->
```json
{
  "record": {
    "id": "d3278c58-5852-46d8-b64c-034b5685834a",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "task_id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
    "title": "Oil change",
    "performed_at": "2098-12-10",
    "cost_cents": 8995,
    "notes": "Synthetic 0W-20",
    "created_at": "2026-12-05T19:39:02.630Z",
    "updated_at": "2026-12-05T19:39:02.630Z",
    "deleted_at": null
  },
  "task": {
    "id": "0b7d683e-ea50-4aa2-ab0d-b0d2803f04d9",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "title": "Oil change",
    "interval_value": 6,
    "interval_unit": "month",
    "last_completed_date": "2098-12-10",
    "next_due": "2099-06-10",
    "completed_at": null,
    "created_at": "2026-12-05T19:39:02.629Z",
    "updated_at": "2026-12-05T19:39:02.630Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

### get_due_maintenance — `GET /api/v1/maintenance/due` · MCP `get_due_maintenance`

No arguments, not paginated. Open items (schedules and one-offs that
have not been completed) across all of the caller's non-deleted assets,
in two buckets by America/Denver day: `overdue` (`next_due` before
today) and `next_30_days` (today up to and including today + 30). Each
bucket is sorted by `next_due`, then creation. Completed one-offs are
excluded. Every item also carries `asset_name`. Response `200`:
`{ "overdue": MaintenanceTask[], "next_30_days": MaintenanceTask[] }`.

<!-- example: maintenance/get_due_maintenance.response 200 -->
```json
{
  "overdue": [
    {
      "id": "d7583d92-1ea7-425d-8a45-4e1e51fb131a",
      "asset_id": "6da4de74-28da-49ac-a780-9c60e70073c0",
      "title": "Rotate tires",
      "interval_value": 1,
      "interval_unit": "year",
      "last_completed_date": null,
      "next_due": "2000-01-01",
      "completed_at": null,
      "created_at": "2026-12-05T19:39:13.689Z",
      "updated_at": "2026-12-05T19:39:13.689Z",
      "deleted_at": null,
      "asset_name": "Subaru Outback"
    }
  ],
  "next_30_days": [
    {
      "id": "627cd0ed-8789-4c31-af83-226d8399622d",
      "asset_id": "6da4de74-28da-49ac-a780-9c60e70073c0",
      "title": "Replace wipers",
      "interval_value": 1,
      "interval_unit": "year",
      "last_completed_date": null,
      "next_due": "2026-12-15",
      "completed_at": null,
      "created_at": "2026-12-05T19:39:13.690Z",
      "updated_at": "2026-12-05T19:39:13.690Z",
      "deleted_at": null,
      "asset_name": "Subaru Outback"
    }
  ]
}
```

### record_mileage — `POST /api/v1/maintenance/mileage` · MCP `record_mileage`

Request: `asset_id`, `reading` (integer >= 0) required; `recorded_on`
(`YYYY-MM-DD`, default today in Denver); `idempotency_key` (optional).
A `reading` lower than the asset's highest recorded reading is rejected
with `400 validation_error`; `recorded_on` is not considered, so readings
are not guaranteed to increase with `recorded_on` (a higher reading with
an earlier date is accepted). Response `201`:
`{ "reading": MileageReading, "idempotent_replay": false }`.
`404 asset_not_found`.

<!-- example: maintenance/record_mileage.request -->
```json
{ "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8", "reading": 62000, "recorded_on": "2098-12-10" }
```
<!-- example: maintenance/record_mileage.response 201 -->
```json
{
  "reading": {
    "id": "07b61967-ceeb-405e-8cb1-105f02170ba2",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "reading": 62000,
    "recorded_on": "2098-12-10",
    "created_at": "2026-12-05T19:39:02.631Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

A backwards reading (`400`):

<!-- example: maintenance/error_mileage_backwards.response 400 -->
```json
{
  "error": {
    "code": "validation_error",
    "message": "reading 100 is lower than the latest recorded reading 62000",
    "request_id": "f7c6910e-a5ec-4e1d-81ef-102ff0b6dff9"
  }
}
```

### get_mileage — `GET /api/v1/maintenance/assets/{id}/mileage` · MCP `get_mileage { id }`

Not paginated. `latest` is the reading with the highest value (`null`
when there are none); `readings` is the full history, newest `recorded_on` first (then
newest recorded). Response `200`:
`{ "asset_id": string, "latest": MileageReading | null, "readings": MileageReading[] }`.
`404 asset_not_found`.

<!-- example: maintenance/get_mileage.response 200 -->
```json
{
  "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
  "latest": {
    "id": "07b61967-ceeb-405e-8cb1-105f02170ba2",
    "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
    "reading": 62000,
    "recorded_on": "2098-12-10",
    "created_at": "2026-12-05T19:39:02.631Z",
    "deleted_at": null
  },
  "readings": [
    {
      "id": "07b61967-ceeb-405e-8cb1-105f02170ba2",
      "asset_id": "e95d0f6e-2af5-4f26-a704-cfbb74d12ca8",
      "reading": 62000,
      "recorded_on": "2098-12-10",
      "created_at": "2026-12-05T19:39:02.631Z",
      "deleted_at": null
    }
  ]
}
```

## Notes operations

Module key `notes`. Free-form notes with tags and text search. Six
tools; each has a REST route with the identical name, arguments and
return shape. On REST the `{id}` below is the path segment; over MCP
it is the `id` argument. Search is the one exception: it has no route
of its own (a `/notes/search` segment would overlap `/notes/{id}`),
so `GET /api/v1/notes?q=<text>` is the REST form of `search_notes`;
the same route without `q` lists.

```ts
interface Note {
  id: string;
  title: string;              // 1-200 characters
  body: string | null;        // markdown, <= 50,000 characters
  tags: string[];             // <= 20 tags, each <= 50 characters;
                              // trimmed, empties dropped, de-duplicated
  created_at: string;         // RFC 3339 UTC
  updated_at: string;
  deleted_at: string | null;
}
```

Unknown ids and ids that belong to another user are the same `404`
(`note_not_found`). Deletes are soft. Lists and search results are
ordered by `created_at` descending (newest first): the sort key never
changes, so paging stays stable when a note is edited between pages.

### create_note — `POST /api/v1/notes` · MCP `create_note`

Request: `title` (required, 1-200), `body` (optional, `null` allowed),
`tags` (optional; normalized as on the `Note` type), `idempotency_key`
(optional). Response `201`: `{ "note": Note, "idempotent_replay": false }`.
Replaying the same `idempotency_key` with the same payload returns the
original result with `200` and `"idempotent_replay": true`; the same key
with a different payload is `409 idempotency_conflict`.

<!-- example: notes/create_note.request -->
```json
{ "title": "Garden plan", "body": "Tomatoes on the south fence; peppers in the raised bed.", "tags": ["garden", " home ", "garden"] }
```
<!-- example: notes/create_note.response 201 -->
```json
{
  "note": {
    "id": "3f6b1c8e-7a2d-4e5f-9b0a-1c2d3e4f5a6b",
    "title": "Garden plan",
    "body": "Tomatoes on the south fence; peppers in the raised bed.",
    "tags": ["garden", "home"],
    "created_at": "2026-12-05T19:39:02.640Z",
    "updated_at": "2026-12-05T19:39:02.640Z",
    "deleted_at": null
  },
  "idempotent_replay": false
}
```

A replay (`200`):

<!-- example: notes/replay.response 200 -->
```json
{
  "note": {
    "id": "8a1e5d3c-2b4f-4a6d-8c7e-5f0a9b8c7d6e",
    "title": "Garden tools",
    "body": "Sharpen the mower blade.",
    "tags": ["garden", "tools"],
    "created_at": "2026-12-05T19:39:02.641Z",
    "updated_at": "2026-12-05T19:39:02.641Z",
    "deleted_at": null
  },
  "idempotent_replay": true
}
```

A reused key with a different payload (`409`):

<!-- example: notes/error_idempotency_conflict.response 409 -->
```json
{
  "error": {
    "code": "idempotency_conflict",
    "message": "idempotency_key was already used with a different payload",
    "request_id": "5d2c8a1e-9f0b-4c3e-8a5d-7e6f1a2b3c4d"
  }
}
```

### list_notes — `GET /api/v1/notes?limit=&cursor=` · MCP `list_notes`

Paginated (see Conventions). Response `200`:
`{ "notes": Note[], "next_cursor": string | null }`, newest first.

<!-- example: notes/list_notes.response 200 -->
```json
{
  "notes": [
    {
      "id": "8a1e5d3c-2b4f-4a6d-8c7e-5f0a9b8c7d6e",
      "title": "Garden tools",
      "body": "Sharpen the mower blade.",
      "tags": ["garden", "tools"],
      "created_at": "2026-12-05T19:39:02.641Z",
      "updated_at": "2026-12-05T19:39:02.641Z",
      "deleted_at": null
    },
    {
      "id": "3f6b1c8e-7a2d-4e5f-9b0a-1c2d3e4f5a6b",
      "title": "Garden plan",
      "body": "Tomatoes on the south fence; peppers in the raised bed.",
      "tags": ["garden", "home"],
      "created_at": "2026-12-05T19:39:02.640Z",
      "updated_at": "2026-12-05T19:39:02.640Z",
      "deleted_at": null
    }
  ],
  "next_cursor": null
}
```

### search_notes — `GET /api/v1/notes?q=&limit=&cursor=` · MCP `search_notes`

Full-text search over the caller's notes: `q` (required, 1-200; a
blank `q` is a `400`) matches literally against the title, the body
and each tag value (LIKE wildcards in `q` are escaped, and JSON
punctuation in the stored tags never matches). Paginated, newest
first; the response shape is the same as `list_notes`.

<!-- example: notes/search_notes.response 200 -->
```json
{
  "notes": [
    {
      "id": "8a1e5d3c-2b4f-4a6d-8c7e-5f0a9b8c7d6e",
      "title": "Garden tools",
      "body": "Sharpen the mower blade.",
      "tags": ["garden", "tools"],
      "created_at": "2026-12-05T19:39:02.641Z",
      "updated_at": "2026-12-05T19:39:02.641Z",
      "deleted_at": null
    },
    {
      "id": "3f6b1c8e-7a2d-4e5f-9b0a-1c2d3e4f5a6b",
      "title": "Garden plan",
      "body": "Tomatoes on the south fence; peppers in the raised bed.",
      "tags": ["garden", "home"],
      "created_at": "2026-12-05T19:39:02.640Z",
      "updated_at": "2026-12-05T19:39:02.640Z",
      "deleted_at": null
    }
  ],
  "next_cursor": null
}
```

### get_note — `GET /api/v1/notes/{id}` · MCP `get_note { id }`

Response `200`: `{ "note": Note }`. Unknown, foreign or deleted note:
`404 note_not_found`.

<!-- example: notes/get_note.response 200 -->
```json
{
  "note": {
    "id": "3f6b1c8e-7a2d-4e5f-9b0a-1c2d3e4f5a6b",
    "title": "Garden plan",
    "body": "Tomatoes on the south fence; peppers in the raised bed.",
    "tags": ["garden", "home"],
    "created_at": "2026-12-05T19:39:02.640Z",
    "updated_at": "2026-12-05T19:39:02.640Z",
    "deleted_at": null
  }
}
```

### update_note — `PATCH /api/v1/notes/{id}` · MCP `update_note`

Partial update: `id` (MCP; the path on REST) plus any of `title`,
`body` (`null` clears), `tags` (`null` or `[]` clears; otherwise
normalized as on the `Note` type). Response `200`: `{ "note": Note }`.
Unknown, foreign or deleted note: `404 note_not_found`.

<!-- example: notes/update_note.request -->
```json
{ "body": "Tomatoes on the south fence; add basil by the peppers." }
```
<!-- example: notes/update_note.response 200 -->
```json
{
  "note": {
    "id": "3f6b1c8e-7a2d-4e5f-9b0a-1c2d3e4f5a6b",
    "title": "Garden plan",
    "body": "Tomatoes on the south fence; add basil by the peppers.",
    "tags": ["garden", "home"],
    "created_at": "2026-12-05T19:39:02.640Z",
    "updated_at": "2026-12-05T19:39:02.642Z",
    "deleted_at": null
  }
}
```

### delete_note — `DELETE /api/v1/notes/{id}` · MCP `delete_note { id }`

Soft-deletes the note. Response `200`: `{ "deleted": Note }` with
`deleted_at` set. A note that is unknown, foreign, or already deleted:
`404 note_not_found`.

<!-- example: notes/delete_note.response 200 -->
```json
{
  "deleted": {
    "id": "3f6b1c8e-7a2d-4e5f-9b0a-1c2d3e4f5a6b",
    "title": "Garden plan",
    "body": "Tomatoes on the south fence; add basil by the peppers.",
    "tags": ["garden", "home"],
    "created_at": "2026-12-05T19:39:02.640Z",
    "updated_at": "2026-12-05T19:39:02.643Z",
    "deleted_at": "2026-12-05T19:39:02.643Z"
  }
}
```

<!-- example: notes/error_not_found.response 404 -->
```json
{
  "error": {
    "code": "note_not_found",
    "message": "note not found",
    "request_id": "9671a39a-621b-46fc-8a44-df11254afaf3"
  }
}
```

## Expenses operations

Module key `expenses`. Accounts, transactions, balance snapshots,
and recurring streams: the money store. Toolbox holds the data; an
agent bridges in what it read elsewhere through the import
operations, under the name of the source it read it from, and manual logging covers the rest. The
module ships dark behind the `module:expenses` flag (migration
0023), like recipes and notes.

**Amounts are integer cents, signed from the account holder's
perspective**: negative is money out (spending, a payment out),
positive is money in (income, a refund). Balance snapshots store the
balance as the source reports it: funds in the account, and for a
credit card or loan the amount owed as a positive number.

**Account numbers are never stored.** An account carries at most a
masked `last4` label of exactly 4 alphanumeric characters; anything
else is a `400`.

Every row records its `source`: `manual`, or `import` with the
`source_name` and the source's own `external_id`. **Imported rows are
corrected by re-sync, not by hand**: `update_transaction`,
`delete_transaction`, `update_recurring_stream` and
`delete_recurring_stream` refuse an imported row with `400`
`imported_read_only`. Manual rows edit and delete freely.

```ts
type AccountType = "checking" | "savings" | "credit_card" | "loan"
  | "investment" | "cash" | "other";
type Cadence = "weekly" | "biweekly" | "monthly" | "quarterly"
  | "yearly" | "irregular";
type Source = "manual" | "import";

interface ExpenseAccount {
  id: string;
  name: string;               // 1-200 characters
  type: AccountType;
  institution: string | null; // free-text label
  last4: string | null;       // exactly 4 alphanumeric characters
  created_at: string;         // RFC 3339 UTC
  updated_at: string;
  deleted_at: string | null;
}

interface ExpenseTransaction {
  id: string;
  account_id: string;
  date: string;               // YYYY-MM-DD
  amount_cents: number;       // signed integer cents (see above)
  description: string;        // 1-500 characters
  merchant: string | null;
  category: string;           // 1-100 characters, free text
  is_transfer: boolean;       // between the user's own accounts
  source: Source;
  source_name: string | null;   // set iff source is "import"
  external_id: string | null; // the source's id, set iff imported
  notes: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface BalanceSnapshot {
  id: string;
  account_id: string;
  balance_cents: number;      // as the source reports it (see above)
  captured_at: string;        // RFC 3339 UTC the balance is as of
  source: Source;
  source_name: string | null;
  external_id: string | null;
  created_at: string;
  deleted_at: string | null;
}

interface RecurringStream {
  id: string;
  name: string;               // 1-200 characters
  account_id: string | null;  // null when not tied to one account
  amount_cents: number;       // typical amount, signed as above
  cadence: Cadence;
  category: string;
  last_seen_date: string | null;      // YYYY-MM-DD
  next_expected_date: string | null;  // YYYY-MM-DD
  active: boolean;
  source: Source;
  source_name: string | null;
  external_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

// The import operations' response: what the batch did, counted
// honestly. Re-running an identical import reports every row
// unchanged and creates nothing.
interface ImportResult {
  source_name: string;
  created: number;
  updated: number;
  removed: number;
  unchanged: number;
}
```

Unknown ids and ids that belong to another user are the same `404`
(`account_not_found`, `transaction_not_found`,
`recurring_stream_not_found`). Deletes are soft. Deleting an account
soft-deletes its transactions, snapshots, and streams in the same
atomic write.

### create_account — `POST /api/v1/expenses/accounts` · MCP `create_account`

Request: `name` (required, 1-200), `type` (required, an
`AccountType`), `institution` (optional, `null` allowed), `last4`
(optional; exactly 4 alphanumeric characters or `null` — a longer
value is a `400 validation_error`), `idempotency_key` (optional).
Response `201`: `{ "account": ExpenseAccount, "idempotent_replay": false }`.
The idempotency convention is the suite's: same key and payload
replays at `200` with `"idempotent_replay": true`; same key,
different payload is `409 idempotency_conflict`.

### list_accounts — `GET /api/v1/expenses/accounts?limit=&cursor=` · MCP `list_accounts`

Paginated (see Conventions), ordered by name. Response `200`:
`{ "accounts": ExpenseAccount[], "next_cursor": string | null }`.

### get_account — `GET /api/v1/expenses/accounts/{id}` · MCP `get_account { id }`

Response `200`: `{ "account": ExpenseAccount }`. Unknown, foreign
or deleted account: `404 account_not_found`.

### update_account — `PATCH /api/v1/expenses/accounts/{id}` · MCP `update_account`

Partial update: any of `name`, `type`, `institution` (`null`
clears), `last4` (`null` clears; otherwise exactly 4 alphanumeric
characters). Response `200`: `{ "account": ExpenseAccount }`.

### delete_account — `DELETE /api/v1/expenses/accounts/{id}` · MCP `delete_account { id }`

Soft-deletes the account and, in the same write, its transactions,
balance snapshots, and recurring streams. Response `200`:
`{ "deleted": ExpenseAccount }` with `deleted_at` set.

### create_transaction — `POST /api/v1/expenses/transactions` · MCP `create_transaction`

Logs a **manual** transaction; the source is set by the server and
cannot be supplied (imported data arrives via `import_transactions`).
Request: `account_id` (required; the caller's live account, else
`404 account_not_found`), `date` (required, `YYYY-MM-DD`),
`amount_cents` (required, signed integer cents), `description`
(required, 1-500), `category` (required, 1-100), `merchant`
(optional), `is_transfer` (optional, default `false`), `notes`
(optional), `idempotency_key` (optional). Response `201`:
`{ "transaction": ExpenseTransaction, "idempotent_replay": false }`.

### list_transactions — `GET /api/v1/expenses/transactions?account_id=&category=&source=&from=&to=&is_transfer=&limit=&cursor=` · MCP `list_transactions`

Paginated, ordered by `date` descending (then creation, newest
first). Every filter is optional: `account_id` (a foreign or missing
account is `404 account_not_found`, not an empty page), `category`
(exact match), `source` (`manual` or `import`), `from`/`to`
(inclusive `YYYY-MM-DD` bounds on the transaction date),
`is_transfer`. Response `200`:
`{ "transactions": ExpenseTransaction[], "next_cursor": string | null }`.

### get_transaction — `GET /api/v1/expenses/transactions/{id}` · MCP `get_transaction { id }`

Response `200`: `{ "transaction": ExpenseTransaction }`. Unknown,
foreign or deleted transaction: `404 transaction_not_found`.

### update_transaction — `PATCH /api/v1/expenses/transactions/{id}` · MCP `update_transaction`

Partial update of a **manual** transaction: any of `account_id`
(moves it to another of the caller's accounts), `date`,
`amount_cents`, `description`, `merchant` (`null` clears),
`category`, `is_transfer`, `notes` (`null` clears). Response `200`:
`{ "transaction": ExpenseTransaction }`. An imported transaction is
`400 imported_read_only` — it is corrected by re-sync.

### delete_transaction — `DELETE /api/v1/expenses/transactions/{id}` · MCP `delete_transaction { id }`

Soft-deletes a manual transaction. Response `200`:
`{ "deleted": ExpenseTransaction }`. An imported transaction is
`400 imported_read_only`.

### import_transactions — `POST /api/v1/expenses/transactions/import` · MCP `import_transactions`

Syncs one source's transactions. Request: `source_name` (required),
`transactions` (optional, up to 500 items, each
`{ external_id, account_id, date, amount_cents, description, merchant?, category, is_transfer?, notes? }`),
`removed_external_ids` (optional, up to 500 of the source's ids).
Request bodies are capped at 64 KiB platform-wide, so a sync that
would exceed it must be split into batches that fit; each batch
applies atomically and re-runs are no-ops, so splitting loses
nothing. Upsert key: `(source_name, external_id)`, enforced by a database
unique index. A new key creates a row; a known key whose fields
changed updates in place (a key the source reports again after a
removal revives, and counts as updated); an identical key is
untouched. `removed_external_ids` soft-deletes live rows the source
no longer reports; ids never seen, or already removed, count
nowhere. An `external_id` repeated in the batch, or present in both
lists, is a `400`; an item naming a foreign or missing account is
`404 account_not_found` and nothing is written — the import applies
atomically or not at all. Response `200`: `ImportResult`. Re-running
an identical import returns `created: 0, updated: 0, removed: 0`
with every row counted `unchanged`.

### record_balance_snapshot — `POST /api/v1/expenses/balance-snapshots` · MCP `record_balance_snapshot`

Records an account's balance. Request: `account_id` (required),
`balance_cents` (required; the balance as the source reports it —
for a credit card or loan, the amount owed as a positive number),
`captured_at` (optional ISO 8601 timestamp, default now; stored
normalized to UTC). Two forms:

- **Manual** (no source fields): a plain create under the idempotency
  convention. `idempotency_key` optional. Response `201`:
  `{ "snapshot": BalanceSnapshot, "idempotent_replay": false }`.
- **Import** (`source_name` and `external_id` both given; exactly one
  is a `400`): an upsert on that key, like the batch imports.
  Response: `{ "snapshot": BalanceSnapshot, ... }` plus the
  `ImportResult` counts minus `source_name`, exactly one of
  `created` / `updated` / `unchanged` being 1 (`201` when created,
  `200` otherwise). A previously removed snapshot revives and counts
  as updated. Omitting `captured_at` against an existing key keeps
  the stored `captured_at` (it does not default to now), so an
  identical re-send counts `unchanged`.

### get_balances — `GET /api/v1/expenses/balances` · MCP `get_balances`

The latest live snapshot per live account, ordered by account name.
Response `200`: `{ "balances": [{ "account_id", "balance_cents",
"captured_at", "source" }] }`; an account with no snapshot yet
appears with `balance_cents`, `captured_at` and `source` all `null`,
so a caller can see which accounts a source has never reported. A
whole-result read (one row per account), not paginated.

### list_balance_snapshots — `GET /api/v1/expenses/accounts/{id}/balance-snapshots?from=&to=&limit=&cursor=` · MCP `list_balance_snapshots`

One account's snapshot history, newest first, paginated. `from` /
`to` are optional inclusive `YYYY-MM-DD` bounds on the capture date
in America/Denver (the Denver calendar day of `captured_at`).
Response `200`: `{ "snapshots": BalanceSnapshot[], "next_cursor": string | null }`.

### create_recurring_stream — `POST /api/v1/expenses/recurring-streams` · MCP `create_recurring_stream`

Request: `name` (required, 1-200), `amount_cents` (required, the
typical amount, signed as above), `cadence` (required), `category`
(required), `account_id` (optional, `null` allowed; a named account
must be the caller's, else `404`), `last_seen_date` and
`next_expected_date` (optional, `null` allowed), `active` (optional,
default `true`), `idempotency_key` (optional). Response `201`:
`{ "stream": RecurringStream, "idempotent_replay": false }`.

### list_recurring_streams — `GET /api/v1/expenses/recurring-streams?account_id=&category=&active=&limit=&cursor=` · MCP `list_recurring_streams`

Paginated, ordered by name. Optional filters: `account_id`,
`category` (exact match), `active`. Response `200`:
`{ "streams": RecurringStream[], "next_cursor": string | null }`.

### update_recurring_stream — `PATCH /api/v1/expenses/recurring-streams/{id}` · MCP `update_recurring_stream`

Partial update of a **manual** stream: any of `name`, `account_id`
(`null` unties it), `amount_cents`, `cadence`, `category`,
`last_seen_date` (`null` clears), `next_expected_date` (`null`
clears), `active`. Response `200`: `{ "stream": RecurringStream }`.
An imported stream is `400 imported_read_only`. Unknown, foreign or
deleted stream: `404 recurring_stream_not_found`.

### delete_recurring_stream — `DELETE /api/v1/expenses/recurring-streams/{id}` · MCP `delete_recurring_stream { id }`

Soft-deletes a manual stream. Response `200`:
`{ "deleted": RecurringStream }`. An imported stream is `400
imported_read_only`.

### import_recurring_streams — `POST /api/v1/expenses/recurring-streams/import` · MCP `import_recurring_streams`

Syncs one source's recurring streams with the same keying, batch
guards, atomicity, and counts as `import_transactions`, including
the 64 KiB request-body cap: split a large sync into batches that
fit. Items are
`{ external_id, name, account_id?, amount_cents, cadence, category, last_seen_date?, next_expected_date?, active? }`.
Response `200`: `ImportResult`.

### get_spending_summary — `GET /api/v1/expenses/summary?from=&to=&account_id=&include_transfers=` · MCP `get_spending_summary`

Totals over an inclusive date range. Request: `from` and `to`
(required, `YYYY-MM-DD`), `account_id` (optional; omit for all
accounts), `include_transfers` (optional, default `false` —
transfers between the user's own accounts are excluded from the
totals unless set). Response `200`:

```json
{
  "from": "2026-12-01",
  "to": "2026-12-31",
  "account_id": null,
  "include_transfers": false,
  "categories": [
    { "category": "groceries", "spending_cents": 1250, "income_cents": 0, "net_cents": -1250, "transaction_count": 1 }
  ],
  "totals": { "spending_cents": 1250, "income_cents": 0, "net_cents": -1250, "transaction_count": 1 }
}
```

`spending_cents` is money out as a positive number, `income_cents`
money in, `net_cents` is income minus spending. Categories are
ordered by name; only categories with transactions in range appear.
Deleted transactions never count.

## Invariants

1. DayTotals always equals the sum of that date's non-deleted entries.
   No stored/cached totals that can drift.
2. `search_food` never writes an entry; `log_entry` never calls an
   upstream nutrition source.
3. Every upstream nutrition result is cached before it is returned,
   keyed by UPC when present, else normalized name + brand.
4. Entry nutrition is stored as logged totals for the quantity — clients
   never re-derive it from per-serving values.
5. No target, goal, or weight is ever defaulted, guessed, or backfilled.
6. All day-boundary logic uses America/Denver regardless of server
   timezone.
7. Every query is scoped to the authenticated user; other users' data
   is indistinguishable from nonexistent data.

### Tasks and maintenance

8. Every tasks and maintenance query is scoped to the authenticated
   user; another user's list, task, asset, schedule, record or reading
   is the same `404` as a missing one.
9. Deletes are soft. `delete_list` and `delete_asset` soft-delete their
   children (open tasks; schedules, records and readings) in the same
   atomic write.
10. Completing a schedule (`record_maintenance` with `task_id`) records
    the work and advances `last_completed_date` and `next_due` in one
    atomic write, together with the idempotency record. Completing a
    one-off item the same way sets its `completed_at` instead and never
    moves its `next_due`; a second completion is a `400`.
11. A mileage `reading` lower than the asset's highest recorded reading
    is a `400`. `recorded_on` is not considered, so readings do not
    necessarily increase with `recorded_on`.
12. Day boundaries (`get_due`, `get_due_maintenance`, defaults for
    `recorded_on`) use America/Denver.

### Expenses

13. Every expenses query is scoped to the authenticated user;
    another user's account, transaction, snapshot or stream is the
    same `404` as a missing one.
14. Amounts are integer cents, signed from the account holder's
    perspective (negative out, positive in); summaries are computed
    from the live transaction rows, never from stored totals.
15. Import idempotency is enforced by the database: a partial unique
    index on `(user_id, source_name, external_id)` covers every
    imported transaction, snapshot and stream. Re-running an
    identical import creates nothing and reports every row
    unchanged; a source-side edit updates the row in place and a
    source-side removal soft-deletes it.
16. Imported rows are never edited or deleted by hand
    (`imported_read_only`); manual rows are never touched by an
    import (their source fields are null, outside the unique index).
17. No account number is ever stored: `last4` is exactly 4
    alphanumeric characters or null, enforced in the API and by a
    database CHECK.
