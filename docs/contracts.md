# API Contracts — Core + Calories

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
- Timezone: `America/Denver` for all day boundaries.
- Dates: `date` is `YYYY-MM-DD` (local). Timestamps are RFC 3339 UTC.
- Numbers: kcal is an integer >= 0. Macros are numbers >= 0 in grams,
  max 1 decimal place. Weight is a number > 0 in lb, max 1 decimal
  place. Quantities are numbers > 0.
- IDs: server-generated opaque strings (UUIDs). Clients never invent IDs
  except `idempotency_key`.
- Idempotency: `log_entry` and `log_weight` accept a client-generated
  `idempotency_key` (unique per logical operation, per user). Replaying
  the same key with the same payload returns the original result with
  HTTP 200 and `idempotent_replay: true` and creates no duplicate.
  Same key + different payload returns 409 `idempotency_conflict`.
- Errors: all errors use this shape with an appropriate HTTP status
  (400 validation, 401 unauthenticated, 404 not found, 409 idempotency
  conflict, 502 upstream failure where specified):
  ```json
  { "error": { "code": "validation_error", "message": "kcal must be >= 0" } }
  ```
  `code` is a stable snake_case string; `message` is human-readable and
  not parsed by clients. Over MCP, handler errors surface as a tool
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
  invite, the invite rate limit) are returned pages that carry no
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
- Pagination (#78): every list operation is bounded. List operations
  accept `limit` (default 50, maximum 200) and `cursor` (an opaque
  string; pass back the previous response's `next_cursor` verbatim,
  never construct one) and return `next_cursor` alongside the list:
  non-null when the returned page is full (a full page may be
  followed by one empty final page), null when the list is
  exhausted. This applies to `list_lists`, `list_tasks`,
  `list_assets`, and `get_asset_maintenance` (whose two lists share
  one pagination window) on both surfaces, and to the core lists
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

Lists all modules with the caller's state:

```json
{ "tools": [
  { "key": "calories", "name": "Calories", "implemented": true, "enabled": true },
  { "key": "tasks", "name": "Tasks", "implemented": false, "enabled": false }
] }
```

### GET /api/v1/modules

Lists all modules with catalogue metadata and the caller's state:

```json
{ "modules": [
  { "key": "calories", "name": "Calories", "description": "Log meals, search foods, and track calories and weight against daily targets.", "implemented": true, "enabled": true },
  { "key": "tasks", "name": "Tasks", "description": "To-do lists and task tracking.", "implemented": false, "enabled": false }
] }
```

### PATCH /api/v1/modules

Enables or disables one module for the caller. Body:
`{ "key": "calories", "enabled": false }`. Returns the updated entry as
`{ "module": { ... } }` (same shape as one element of the GET list).
Idempotent. Unknown key: 404 `module_not_found`. Malformed body: 400
`validation_error`. Users can only toggle their own modules; the
tenant is implied by auth. The public page at `GET /tools` is a thin
UI over these two endpoints.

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

## Shared types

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
