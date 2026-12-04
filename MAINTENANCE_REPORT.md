# Maintenance Module Report

Implements uinta issue #13 to `MAINTENANCE_SPEC.md`: the asset
maintenance module is live, replacing the stub at
`src/tools/maintenance/index.js` with `implemented: true`.

## What was built

- **Migration `migrations/0006_maintenance.sql`**: `maint_assets`,
  `maint_tasks`, `maint_records`, `maint_mileage_readings`, and
  `maint_idempotency`, all `maint_`-prefixed and scoped by `user_id`,
  soft deletes via `deleted_at`, indexes on (user, asset), (user,
  next_due), and (user, asset) for readings.
- **Module `src/tools/maintenance/index.js`**: one set of operations
  shared by REST and MCP, following the calories/tasks patterns exactly
  (tenancy scoping with 404 isolation, error helpers, idempotency
  convention on all four creates, row shaping).
  - REST: all 13 routes from the spec under `/api/v1/maintenance/...`,
    including `GET /api/v1/maintenance/due` returning
    `{overdue, next_30_days}` bucketed against the America/Denver date,
    each item carrying `asset_id` and `asset_name`.
  - MCP: the 13 tools from the spec (`create_asset`, `list_assets`,
    `get_asset`, `update_asset`, `delete_asset`,
    `create_maintenance_task`, `update_maintenance_task`,
    `delete_maintenance_task`, `get_asset_maintenance`,
    `record_maintenance`, `get_due_maintenance`, `record_mileage`,
    `get_mileage`), terse descriptions.
  - next_due semantics per the spec (Pineapple's): explicit
    `first_due_date` wins (today/past allowed); else
    `last_completed_date` + interval; else Denver today + interval.
    Recording maintenance against a task sets its `last_completed_date`
    and recomputes `next_due` from the performed date. Rescheduling is
    a plain `next_due` patch on `update_maintenance_task`.
  - Deleting an asset soft-deletes its tasks, records, and mileage
    readings with it.
  - Mileage: a new reading below the asset's latest is a 400; equal is
    allowed; `recorded_on` defaults to the Denver date.
- **Time helpers**: `addMonths` / `addYears` added to
  `src/core/time.js` with end-of-month clamping (Jan 31 + 1 month =
  Feb 28, Feb 29 in leap years; Feb 29 + 1 year = Feb 28). Month/year
  intervals use them; day/week use `addDays`.
- **Tests**: `tests/maintenance.test.js` (16 new) and
  `tests/time.test.js` (3 new): asset/task/record/mileage CRUD happy
  paths, REST/MCP parity (due payloads asserted identical), tenant
  isolation across every resource kind, all three next_due create
  branches, record-advances-schedule, month-end clamping and leap-year
  February (unit and integration), due bucketing boundaries (30 days
  in, 31 out), mileage lower-than-latest rejection, cascade soft
  deletes (rows remain, `deleted_at` set), idempotent create replay +
  409 on changed payload, and registry gating.
  `tests/registry.test.js` was minimally updated where it encoded the
  maintenance stub state (same treatment the tasks module needed).

## Test count

`npm test`: **118 passing, 0 failing** (99 pre-existing + 19 new).

## Decisions and deviations

- **Changing a task's interval does not recompute `next_due`.** The
  spec defines rescheduling as updating `next_due` directly and does
  not specify recompute-on-interval-change, so the stored `next_due`
  stands until it is patched or a record advances it. This matches
  Pineapple, where the schedule and the interval are edited
  independently.
- **`get_mileage`'s `latest` is the full reading object** (or `null`),
  not just the number, so an agent gets the value and its
  `recorded_on` in one call. The body also carries `asset_id`.
- **`record_maintenance` returns `{record, task}`**, with `task` the
  updated schedule when the record completed one and `null` otherwise,
  so the caller sees the new `next_due` without a second call.
- **"Latest" mileage reading means the maximum reading** (ties broken
  by most recent `recorded_on`/`created_at`). Since creates reject
  lower-than-latest, readings are monotonic and max == most recent in
  value; this keeps the rejection rule and `latest` consistent even if
  readings are backdated.
- No deviations from the spec's routes, tools, data model, or
  out-of-scope list. Nothing from Pineapple beyond the named due-date
  semantics was ported: no archive lifecycle, no activity journal, no
  notifications, no team machinery, no record/mileage edit tools.
