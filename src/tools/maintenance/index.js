// @ts-nocheck — issue #63: module handlers receive untyped arg objects; JSDoc annotation of the module seam is the held-cleanup ratchet.
// Maintenance module: asset maintenance for homes, vehicles, and
// equipment (uinta issue #13).
//
// Agent-first reimplementation informed by Pineapple's domain model, NOT
// a port: only Pineapple's due-date/interval semantics carry over
// (first_due_date wins; otherwise last_completed + interval; otherwise
// today + interval; recording work advances the schedule). Items with
// no interval are one-offs (#174): next_due is simply their due date,
// and recording work against one completes it instead of advancing
// it. Pineapple's archive lifecycle, activity journal, notifications,
// and team machinery stay behind; Toolbox uses soft deletes like its
// other modules.
//
// Patterns match calories/tasks exactly: every query scoped by user_id
// with cross-tenant access returning 404, soft deletes via deleted_at,
// the shared idempotency convention on creates, REST/MCP parity over one
// set of operations.

import { all, batch, first, run } from "../../core/db.js";
import { badRequest, notFound } from "../../core/errors.js";
import { createIdempotency } from "../../core/idempotency.js";
import { addDays, addMonths, addYears, denverDate } from "../../core/time.js";
import { validateArgs } from "../../core/validate.js";
import { PAGE_SCHEMA_PROPS, pageParams, nextCursor } from "../../core/pagination.js";

const INTERVAL_UNITS = ["day", "week", "month", "year"];

// Argument validation lives in the shared kernel (core/validate.js,
// #82): MCP calls are checked against the schemas below in app.js,
// and the REST wrappers at the bottom run the same schemas over the
// arguments they build. Handlers only keep stateful rules (an
// odometer running backwards, a record's task belonging to its asset).

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

// ---------- interval math ----------

function addInterval(dateStr, value, unit) {
  switch (unit) {
    case "day": return addDays(dateStr, value);
    case "week": return addDays(dateStr, value * 7);
    case "month": return addMonths(dateStr, value);
    case "year": return addYears(dateStr, value);
    default: throw badRequest(`interval_unit must be one of ${INTERVAL_UNITS.join("|")}`);
  }
}

// ---------- row shaping ----------

function assetFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    details: r.details,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

function maintTaskFromRow(r) {
  const task = {
    id: r.id,
    asset_id: r.asset_id,
    title: r.title,
    interval_value: r.interval_value,
    interval_unit: r.interval_unit,
    last_completed_date: r.last_completed_date,
    next_due: r.next_due,
    completed_at: r.completed_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
  if (r.asset_name !== undefined) task.asset_name = r.asset_name;
  return task;
}

function recordFromRow(r) {
  return {
    id: r.id,
    asset_id: r.asset_id,
    task_id: r.task_id,
    title: r.title,
    performed_at: r.performed_at,
    cost_cents: r.cost_cents,
    notes: r.notes,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

function readingFromRow(r) {
  return {
    id: r.id,
    asset_id: r.asset_id,
    reading: r.reading,
    recorded_on: r.recorded_on,
    created_at: r.created_at,
    deleted_at: r.deleted_at,
  };
}

// ---------- row getters (tenant-scoped; foreign rows are 404s) ----------

async function getAssetRow(db, userId, assetId) {
  const row = await first(
    db,
    "SELECT * FROM maint_assets WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    assetId, userId,
  );
  // Another user's asset is indistinguishable from a missing one: 404.
  if (!row) throw notFound("asset_not_found", "asset not found");
  return row;
}

async function getMaintTaskRow(db, userId, taskId) {
  const row = await first(
    db,
    "SELECT * FROM maint_tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    taskId, userId,
  );
  if (!row) throw notFound("maintenance_task_not_found", "maintenance task not found");
  return row;
}

// ---------- idempotency (shared helper, A7 #77) ----------

const idempotency = createIdempotency("maint_idempotency");

// ---------- assets ----------

async function createAsset(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_asset", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const name = args.name;
  const type = args.type === undefined ? "other" : args.type;
  const details = args.details ?? null;

  const now = new Date().toISOString();
  const asset = { id: crypto.randomUUID(), name, type, details, created_at: now, updated_at: now, deleted_at: null };
  const body = { asset, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO maint_assets (id, user_id, name, type, details, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(asset.id, user.id, asset.name, asset.type, asset.details, asset.created_at, asset.updated_at),
    idempotency.statement(db, user.id, "create_asset", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function listAssets(ctx, args = {}) {
  const { db, user } = ctx;
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM maint_assets WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY name ASC, created_at ASC, rowid ASC
      LIMIT ? OFFSET ?`,
    user.id, page.limit, page.offset,
  );
  return { status: 200, body: { assets: rows.map(assetFromRow), next_cursor: nextCursor(rows.length, page) } };
}

async function getAsset(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getAssetRow(db, user.id, args.id);
  return { status: 200, body: { asset: assetFromRow(row) } };
}

async function updateAsset(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getAssetRow(db, user.id, args.id);
  const next = { name: row.name, type: row.type, details: row.details };
  if (has(args, "name")) next.name = args.name;
  if (has(args, "type")) next.type = args.type;
  if (has(args, "details")) next.details = args.details;

  const now = new Date().toISOString();
  await run(
    db,
    "UPDATE maint_assets SET name = ?, type = ?, details = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    next.name, next.type, next.details, now, row.id, user.id,
  );
  return { status: 200, body: { asset: assetFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteAsset(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getAssetRow(db, user.id, args.id);
  const now = new Date().toISOString();
  // The asset and its children are soft-deleted together, atomically
  // (A6, #59).
  await batch(db, [
    db.prepare("UPDATE maint_assets SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, now, row.id, user.id),
    db.prepare("UPDATE maint_tasks SET deleted_at = ?, updated_at = ? WHERE asset_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, now, row.id, user.id),
    db.prepare("UPDATE maint_records SET deleted_at = ?, updated_at = ? WHERE asset_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, now, row.id, user.id),
    db.prepare("UPDATE maint_mileage_readings SET deleted_at = ? WHERE asset_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, row.id, user.id),
  ]);
  return { status: 200, body: { deleted: assetFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

// ---------- maintenance tasks (recurring schedules and one-off items) ----------

async function createMaintTask(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_maintenance_task", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const asset = await getAssetRow(db, user.id, args.asset_id);
  const title = args.title;
  // The interval is an optional pair (#174): both given makes a
  // recurring schedule; neither (absent or null) makes a one-off item;
  // exactly one is a validation error.
  const intervalValue = args.interval_value ?? null;
  const intervalUnit = args.interval_unit ?? null;
  if ((intervalValue === null) !== (intervalUnit === null)) {
    throw badRequest("interval_value and interval_unit must be given together, or both omitted for a one-off item");
  }
  const firstDue = args.first_due_date ?? null;
  const lastCompleted = args.last_completed_date ?? null;

  // Pineapple's next_due semantics for a schedule: an explicit first due
  // date wins (today or past allowed, for already-due work); else last
  // completed + interval; else a full interval out from today (Denver).
  // A one-off has no interval to derive from: its next_due is simply its
  // due date, the first due date if given, else today (Denver).
  const nextDue = intervalValue === null
    ? (firstDue ?? denverDate())
    : firstDue
      ?? (lastCompleted
        ? addInterval(lastCompleted, intervalValue, intervalUnit)
        : addInterval(denverDate(), intervalValue, intervalUnit));

  const now = new Date().toISOString();
  const task = {
    id: crypto.randomUUID(),
    asset_id: asset.id,
    title,
    interval_value: intervalValue,
    interval_unit: intervalUnit,
    last_completed_date: lastCompleted,
    next_due: nextDue,
    completed_at: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { task, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
         last_completed_date, next_due, completed_at, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(task.id, user.id, task.asset_id, task.title, task.interval_value, task.interval_unit,
      task.last_completed_date, task.next_due, task.completed_at, task.created_at, task.updated_at),
    idempotency.statement(db, user.id, "create_maintenance_task", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function updateMaintTask(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getMaintTaskRow(db, user.id, args.id);
  const next = {
    title: row.title,
    interval_value: row.interval_value,
    interval_unit: row.interval_unit,
    next_due: row.next_due,
  };
  if (has(args, "title")) next.title = args.title;
  if (has(args, "interval_value")) next.interval_value = args.interval_value;
  if (has(args, "interval_unit")) next.interval_unit = args.interval_unit;
  // No silent conversion between one-off and recurring (#174): the
  // resulting interval pair must be the same shape as the stored one —
  // both set for a schedule, both null for a one-off, never mixed.
  if ((next.interval_value === null) !== (next.interval_unit === null)) {
    throw badRequest("interval_value and interval_unit must be set together");
  }
  if (row.interval_value === null && next.interval_value !== null) {
    throw badRequest("a one-off item cannot be given an interval; create a recurring schedule instead");
  }
  if (row.interval_value !== null && next.interval_value === null) {
    throw badRequest("a recurring schedule's interval cannot be cleared; delete it and create a one-off item instead");
  }
  // Rescheduling is just setting next_due directly; changing the interval
  // alone does not move an existing next_due.
  if (has(args, "next_due")) next.next_due = args.next_due;

  const now = new Date().toISOString();
  await run(
    db,
    `UPDATE maint_tasks SET title = ?, interval_value = ?, interval_unit = ?, next_due = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    next.title, next.interval_value, next.interval_unit, next.next_due, now, row.id, user.id,
  );
  return { status: 200, body: { task: maintTaskFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteMaintTask(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getMaintTaskRow(db, user.id, args.id);
  const now = new Date().toISOString();
  await run(db, "UPDATE maint_tasks SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    now, now, row.id, user.id);
  return { status: 200, body: { deleted: maintTaskFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

async function getAssetMaintenance(ctx, args = {}) {
  const { db, user } = ctx;
  const asset = await getAssetRow(db, user.id, args.id);
  // One page window applied to both lists (A8, #78): next_cursor is
  // non-null when EITHER list filled its page.
  const page = pageParams(args);
  const tasks = await all(
    db,
    `SELECT * FROM maint_tasks WHERE user_id = ? AND asset_id = ? AND deleted_at IS NULL
      ORDER BY next_due ASC, created_at ASC
      LIMIT ? OFFSET ?`,
    user.id, asset.id, page.limit, page.offset,
  );
  const records = await all(
    db,
    `SELECT * FROM maint_records WHERE user_id = ? AND asset_id = ? AND deleted_at IS NULL
      ORDER BY performed_at DESC, created_at DESC
      LIMIT ? OFFSET ?`,
    user.id, asset.id, page.limit, page.offset,
  );
  return {
    status: 200,
    body: {
      tasks: tasks.map(maintTaskFromRow),
      records: records.map(recordFromRow),
      next_cursor: nextCursor(Math.max(tasks.length, records.length), page),
    },
  };
}

// ---------- records (completed work) ----------

async function createRecord(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_record", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const asset = await getAssetRow(db, user.id, args.asset_id);
  const title = args.title;
  const performedAt = args.performed_at;
  const costCents = args.cost_cents ?? null;
  const notes = args.notes ?? null;

  // A record may complete a scheduled task; the task must be the caller's
  // own and belong to the same asset (404 otherwise).
  let task = null;
  if (args.task_id !== undefined && args.task_id !== null) {
    task = await getMaintTaskRow(db, user.id, args.task_id);
    if (task.asset_id !== asset.id) throw notFound("maintenance_task_not_found", "maintenance task not found");
    // A one-off item closes exactly once (#174): a second record
    // against it is a validation error, not a re-completion.
    if (task.interval_value === null && task.completed_at !== null) {
      throw badRequest("this one-off item is already completed");
    }
  }

  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    asset_id: asset.id,
    task_id: task ? task.id : null,
    title,
    performed_at: performedAt,
    cost_cents: costCents,
    notes,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };

  // Completing a task updates it in the same atomic write (A6, #59):
  // a recurring schedule advances from the performed date; a one-off
  // item closes instead — completed_at is set and next_due is left
  // exactly where it was, so no new due date is generated (#174).
  const isOneOff = task !== null && task.interval_value === null;
  let updatedTask = null;
  if (task) {
    updatedTask = isOneOff
      ? maintTaskFromRow({ ...task, last_completed_date: performedAt, completed_at: performedAt, updated_at: now })
      : maintTaskFromRow({
        ...task,
        last_completed_date: performedAt,
        next_due: addInterval(performedAt, task.interval_value, task.interval_unit),
        updated_at: now,
      });
  }
  const body = { record, task: updatedTask, idempotent_replay: false };

  let statements;
  if (isOneOff) {
    // Closes-exactly-once, enforced inside the batch rather than by
    // the read above (which two concurrent calls could both pass):
    // the record insert and the idempotency record are gated on the
    // item still being open when the batch runs, and the closing
    // update is conditional on the same fact. The gated inserts run
    // first, while the pre-update state is what the gate must see.
    // A call that loses the race writes nothing at all; the caller
    // detects that below and answers as the sequential path would.
    const gate = "EXISTS (SELECT 1 FROM maint_tasks WHERE id = ? AND user_id = ? AND completed_at IS NULL)";
    statements = [
      db.prepare(
        `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
           notes, created_at, updated_at, deleted_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL WHERE ${gate}`,
      ).bind(record.id, user.id, record.asset_id, record.task_id, record.title, record.performed_at,
        record.cost_cents, record.notes, record.created_at, record.updated_at, task.id, user.id),
    ];
    if (args.idempotency_key) {
      // The idempotency statement, gated the same way: an ungated one
      // would store a replayable 201 for a request that lost the race
      // and wrote no record.
      statements.push(db.prepare(
        `INSERT INTO maint_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${gate}`,
      ).bind(user.id, "create_record", args.idempotency_key, idem?.hash, 201, JSON.stringify(body),
        new Date().toISOString(), task.id, user.id));
    }
    statements.push(db.prepare(
      `UPDATE maint_tasks SET last_completed_date = ?, completed_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND completed_at IS NULL`,
    ).bind(performedAt, performedAt, now, task.id, user.id));
  } else {
    statements = [
      db.prepare(
        `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
           notes, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).bind(record.id, user.id, record.asset_id, record.task_id, record.title, record.performed_at,
        record.cost_cents, record.notes, record.created_at, record.updated_at),
    ];
    if (task) {
      statements.push(db.prepare(
        `UPDATE maint_tasks SET last_completed_date = ?, next_due = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).bind(performedAt, updatedTask.next_due, now, task.id, user.id));
    }
    statements.push(idempotency.statement(db, user.id, "create_record", args.idempotency_key, idem?.hash, 201, body));
  }

  const replay = await idempotency.commit(db, statements, idem?.claim);
  if (replay) return replay;

  if (isOneOff) {
    // A lost race committed as a no-op above: the record is absent.
    // Answer as the sequential already-completed path does — or, when
    // the winner was this same key and payload, with its replay.
    const written = await first(db, "SELECT id FROM maint_records WHERE id = ? AND user_id = ?", record.id, user.id);
    if (!written) {
      if (idem?.claim) {
        const again = await idempotency.lookup(db, user.id, "create_record", args.idempotency_key, payload);
        if (again?.replay) return again.replay;
      }
      throw badRequest("this one-off item is already completed");
    }
  }
  return { status: 201, body };
}

// ---------- due view ----------

async function getDueMaintenance(ctx) {
  const { db, user } = ctx;
  const today = denverDate();
  const in30 = addDays(today, 30);
  const base = `
    SELECT t.*, a.name AS asset_name
    FROM maint_tasks t
    JOIN maint_assets a ON a.id = t.asset_id
    WHERE t.user_id = ? AND t.deleted_at IS NULL AND a.deleted_at IS NULL
      AND t.completed_at IS NULL`;
  const order = "ORDER BY t.next_due ASC, t.created_at ASC";
  const overdue = await all(db, `${base} AND t.next_due < ? ${order}`, user.id, today);
  const next30 = await all(db, `${base} AND t.next_due >= ? AND t.next_due <= ? ${order}`, user.id, today, in30);
  return {
    status: 200,
    body: {
      overdue: overdue.map(maintTaskFromRow),
      next_30_days: next30.map(maintTaskFromRow),
    },
  };
}

// ---------- mileage ----------

async function latestReadingRow(db, userId, assetId) {
  return first(
    db,
    `SELECT * FROM maint_mileage_readings
     WHERE user_id = ? AND asset_id = ? AND deleted_at IS NULL
     ORDER BY reading DESC, recorded_on DESC, created_at DESC LIMIT 1`,
    userId, assetId,
  );
}

async function recordMileage(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "record_mileage", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const asset = await getAssetRow(db, user.id, args.asset_id);
  const recordedOn = args.recorded_on === undefined ? denverDate() : args.recorded_on;

  // Odometers do not run backwards: a new reading below the asset's
  // latest is rejected. (Editing a reading is out of scope for v1.)
  const latest = await latestReadingRow(db, user.id, asset.id);
  if (latest && args.reading < latest.reading) {
    throw badRequest(`reading ${args.reading} is lower than the latest recorded reading ${latest.reading}`);
  }

  const now = new Date().toISOString();
  const reading = {
    id: crypto.randomUUID(),
    asset_id: asset.id,
    reading: args.reading,
    recorded_on: recordedOn,
    created_at: now,
    deleted_at: null,
  };
  const body = { reading, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO maint_mileage_readings (id, user_id, asset_id, reading, recorded_on, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(reading.id, user.id, reading.asset_id, reading.reading, reading.recorded_on, reading.created_at),
    idempotency.statement(db, user.id, "record_mileage", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function getMileage(ctx, args = {}) {
  const { db, user } = ctx;
  const asset = await getAssetRow(db, user.id, args.id);
  const latest = await latestReadingRow(db, user.id, asset.id);
  const rows = await all(
    db,
    `SELECT * FROM maint_mileage_readings
     WHERE user_id = ? AND asset_id = ? AND deleted_at IS NULL
     ORDER BY recorded_on DESC, created_at DESC`,
    user.id, asset.id,
  );
  return {
    status: 200,
    body: {
      asset_id: asset.id,
      latest: latest ? readingFromRow(latest) : null,
      readings: rows.map(readingFromRow),
    },
  };
}

// ---------- MCP tool definitions (terse on purpose: token-minimal) ----------

const TOOLS = [
  {
    def: {
      name: "create_asset",
      description: "Create an asset (home, vehicle, equipment). type is free text; details holds make/model/year/VIN notes.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          name: { type: "string", minLength: 1, maxLength: 200 },
          type: { type: "string", minLength: 1, maxLength: 100 },
          details: { type: ["string", "null"], maxLength: 5000 },
        },
        required: ["name"],
      },
    },
    handler: createAsset,
  },
  {
    def: { name: "list_assets", description: "List the user's assets (paginated: limit/cursor, see next_cursor).", inputSchema: { type: "object", properties: { ...PAGE_SCHEMA_PROPS } } },
    handler: listAssets,
  },
  {
    def: { name: "get_asset", description: "Get one asset by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: getAsset,
  },
  {
    def: {
      name: "update_asset",
      description: "Partially update an asset. Null clears details.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", maxLength: 128 },
          name: { type: "string", minLength: 1, maxLength: 200 },
          type: { type: "string", minLength: 1, maxLength: 100 },
          details: { type: ["string", "null"], maxLength: 5000 },
        },
        required: ["id"],
      },
    },
    handler: updateAsset,
  },
  {
    def: { name: "delete_asset", description: "Soft-delete an asset and its tasks, records, and mileage readings.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: deleteAsset,
  },
  {
    def: {
      name: "create_maintenance_task",
      description: "Create a maintenance item for an asset. With interval_value and interval_unit (both required together) it is a recurring schedule: next_due is first_due_date if given, else last_completed_date + interval, else today + interval. With neither, it is a one-off item: next_due is first_due_date if given, else today.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          asset_id: { type: "string", maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          interval_value: { type: ["integer", "null"], minimum: 1 },
          interval_unit: { type: ["string", "null"], enum: [...INTERVAL_UNITS, null] },
          first_due_date: { type: ["string", "null"], format: "date" },
          last_completed_date: { type: ["string", "null"], format: "date" },
        },
        required: ["asset_id", "title"],
      },
    },
    handler: createMaintTask,
  },
  {
    def: {
      name: "update_maintenance_task",
      description: "Partially update a maintenance item. Setting next_due reschedules it; changing the interval alone does not move next_due. An interval cannot be set on a one-off item or cleared from a recurring schedule.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          interval_value: { type: ["integer", "null"], minimum: 1 },
          interval_unit: { type: ["string", "null"], enum: [...INTERVAL_UNITS, null] },
          next_due: { type: "string", format: "date" },
        },
        required: ["id"],
      },
    },
    handler: updateMaintTask,
  },
  {
    def: { name: "delete_maintenance_task", description: "Soft-delete a maintenance item by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: deleteMaintTask,
  },
  {
    def: {
      name: "get_asset_maintenance",
      description: "An asset's maintenance items (schedules and one-offs, by next due; completed one-offs included with completed_at set) and service records (newest first). Both lists share one pagination window (limit/cursor, see next_cursor).",
      inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 }, ...PAGE_SCHEMA_PROPS }, required: ["id"] },
    },
    handler: getAssetMaintenance,
  },
  {
    def: {
      name: "record_maintenance",
      description: "Record completed work on an asset. With task_id: a recurring schedule advances (last_completed = performed_at, next_due = performed_at + interval); a one-off item is completed instead (completed_at set, next_due unchanged) and cannot be recorded against again.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          asset_id: { type: "string", maxLength: 128 },
          task_id: { type: ["string", "null"], maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          performed_at: { type: "string", format: "date" },
          cost_cents: { type: ["integer", "null"], minimum: 0 },
          notes: { type: ["string", "null"], maxLength: 5000 },
        },
        required: ["asset_id", "title", "performed_at"],
      },
    },
    handler: createRecord,
  },
  {
    def: { name: "get_due_maintenance", description: "Open maintenance items bucketed across all assets: overdue and due in the next 30 days (America/Denver). Schedules and open one-offs are included; completed one-offs are not. Items carry asset_id and asset_name.", inputSchema: { type: "object", properties: {} } },
    handler: getDueMaintenance,
  },
  {
    def: {
      name: "record_mileage",
      description: "Record an odometer/mileage reading for an asset. recorded_on defaults to today (Denver). A reading below the latest is rejected.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          asset_id: { type: "string", maxLength: 128 },
          reading: { type: "integer", minimum: 0 },
          recorded_on: { type: "string", format: "date" },
        },
        required: ["asset_id", "reading"],
      },
    },
    handler: recordMileage,
  },
  {
    def: {
      name: "get_mileage",
      description: "An asset's latest mileage reading and reading history, recent first.",
      inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] },
    },
    handler: getMileage,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

// Every wrapper validates the arguments it builds against the same
// schema the MCP surface enforces (#82), so REST and MCP reject
// identically.
const S = (name) => TOOLS.find((t) => t.def.name === name).def.inputSchema;

// List endpoints take limit/cursor as query parameters; limit is
// coerced with Number(...) and the kernel then applies the same
// integer rule an MCP caller faces (the calories search precedent).
const pageQuery = (url) => ({
  limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
  cursor: url.searchParams.get("cursor") ?? undefined,
});

const ROUTES = [
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/assets$/, run: (ctx, m, body) => createAsset(ctx, validateArgs(S("create_asset"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets$/, run: (ctx, m, body, url) => listAssets(ctx, validateArgs(S("list_assets"), pageQuery(url))) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)$/, run: (ctx, m) => getAsset(ctx, validateArgs(S("get_asset"), { id: decodeURIComponent(m[1]) })) },
  { method: "PATCH", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)$/, run: (ctx, m, body) => updateAsset(ctx, validateArgs(S("update_asset"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)$/, run: (ctx, m) => deleteAsset(ctx, validateArgs(S("delete_asset"), { id: decodeURIComponent(m[1]) })) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)\/maintenance$/, run: (ctx, m, body, url) => getAssetMaintenance(ctx, validateArgs(S("get_asset_maintenance"), { id: decodeURIComponent(m[1]), ...pageQuery(url) })) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)\/mileage$/, run: (ctx, m) => getMileage(ctx, validateArgs(S("get_mileage"), { id: decodeURIComponent(m[1]) })) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/due$/, run: (ctx) => getDueMaintenance(ctx) },
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/tasks$/, run: (ctx, m, body) => createMaintTask(ctx, validateArgs(S("create_maintenance_task"), body ?? {})) },
  { method: "PATCH", pattern: /^\/api\/v1\/maintenance\/tasks\/([^/]+)$/, run: (ctx, m, body) => updateMaintTask(ctx, validateArgs(S("update_maintenance_task"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/maintenance\/tasks\/([^/]+)$/, run: (ctx, m) => deleteMaintTask(ctx, validateArgs(S("delete_maintenance_task"), { id: decodeURIComponent(m[1]) })) },
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/records$/, run: (ctx, m, body) => createRecord(ctx, validateArgs(S("record_maintenance"), body ?? {})) },
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/mileage$/, run: (ctx, m, body) => recordMileage(ctx, validateArgs(S("record_mileage"), body ?? {})) },
];

export const maintenanceModule = {
  key: "maintenance",
  name: "Maintenance",
  description: "Maintenance reminders for your home, vehicles, and equipment.",
  implemented: true,
  // User-data tables this module owns (A5, #58), CHILD-FIRST: records
  // and mileage readings reference assets, and records also reference
  // maintenance tasks; foreign keys are enforced.
  userTables: ["maint_records", "maint_mileage_readings", "maint_tasks", "maint_assets", "maint_idempotency"],
  mcpTools: TOOLS,
  routes: ROUTES,
};
