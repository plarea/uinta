# Tasks Module Report

Implements uinta issue #12 to `TASKS_SPEC.md`: the tasks module is live,
replacing the stub at `src/tools/tasks/index.js` with `implemented: true`.

## What was built

- **Migration `migrations/0005_tasks.sql`**: `task_lists`, `task_items`,
  and `task_idempotency`, all `task_`-prefixed and scoped by `user_id`,
  soft deletes via `deleted_at`, indexes on (user, list) and
  (user, status, due_date).
- **Module `src/tools/tasks/index.js`**: one set of operations shared by
  REST and MCP, following the calories module's patterns exactly
  (tenancy scoping with 404 isolation, error helpers, idempotency
  convention, row shaping).
  - REST: all 9 routes from the spec under `/api/v1/tasks...`, including
    `GET /api/v1/tasks/due` returning `{overdue, today, next_7_days}`
    bucketed against the America/Denver date via `core/time.js`.
  - MCP: the 7 tools from the spec (`create_list`, `list_lists`,
    `create_task`, `list_tasks`, `update_task`, `delete_task`,
    `get_due`), unprefixed (no name collisions with existing modules),
    terse descriptions.
  - Completing a task sets `completed_at`; reopening clears it. Moving a
    task to another list lands it at the end of that list (`position` =
    max + 1). Creates without `list_id` go to the Inbox.
- **Tests `tests/tasks.test.js`** (15 new): list and task CRUD happy
  paths (REST), MCP parity for every tool, tenant isolation across REST
  and MCP (404s, A's data untouched), `get_due` bucketing against the
  Denver date (REST and MCP payloads asserted identical), idempotent
  create replay + 409 on changed payload + per-user keys, soft-delete
  row retention, list-delete cascade, last-list guard, validation
  errors, and registry gating (tools/routes appear only when enabled).

## Test count

`npm test`: **99 passing, 0 failing** (84 pre-existing + 15 new).
CI's syntax check (`node --check` over `src` and `tests`) also passes.

## Decisions and deviations

Where the spec left a choice, the option the spec itself names was
picked:

1. **Inbox semantics.** The Inbox is identified by name and created
   lazily by `list_lists` and by task creation without a `list_id`.
   Consequence: if a user renames their Inbox, a fresh Inbox appears on
   the next `list_lists`; the renamed list keeps its tasks and stays
   fully usable. The spec's delete guard is implemented as written: it
   applies to the Inbox when it is the last remaining list (400
   `validation_error`). Deleting any other list is always allowed.
2. **List deletion cascade** (the spec's "simplest correct behavior"):
   deleting a list soft-deletes its open items with it. Done items keep
   `deleted_at` NULL and stay readable by id: they still appear in
   `list_tasks` filtered by that `list_id` and remain patchable and
   deletable by id. The spec defines no GET-by-id route, so those are
   the by-id surfaces that exist.
3. **`due_before` is exclusive** (`due_date < due_before`), matching the
   parameter's name. `overdue=true` means open and `due_date` before
   the Denver today. `next_7_days` is (today, today+7], inclusive of
   day 7.
4. **Idempotency** is honored on both creates (`create_task`,
   `create_list`) via a module-local `task_idempotency` table mirroring
   `cal_idempotency`: replay returns the original row with
   `idempotent_replay: true` and status 200; the same key with a
   different payload is a 409 `idempotency_conflict`.
5. **Ordering** (unspecified in the spec): lists sort Inbox first, then
   by creation; tasks sort by due date (undated last), then `position`,
   then creation.
6. **Two pre-existing tests updated**, minimally, because they encoded
   the stub state: `tests/registry.test.js` asserted `tasks` was
   unimplemented, and `tests/modules.test.js` asserted a user with only
   tasks enabled sees zero MCP tools. Both now assert the implemented
   reality (tasks `implemented: true`; that user sees exactly the 7
   tasks tools). No other pre-existing test was touched.

## Out of scope, as specified

No recurrence, reminders/notifications, sharing, subtasks, or
attachments. `due_date` stays a plain `YYYY-MM-DD` calendar date.
