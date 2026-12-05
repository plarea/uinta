// Maintenance module: asset maintenance for homes, vehicles, and
// equipment (uinta issue #13).
//
// Agent-first reimplementation informed by Pineapple's domain model, NOT
// a port: only Pineapple's due-date/interval semantics carry over
// (first_due_date wins; otherwise last_completed + interval; otherwise
// today + interval; recording work advances the schedule). Pineapple's
// archive lifecycle, activity journal, notifications, and team machinery
// stay behind; Toolbox uses soft deletes like its other modules.
//
// Patterns match calories/tasks exactly: every query scoped by user_id
// with cross-tenant access returning 404, soft deletes via deleted_at,
// the shared idempotency convention on creates, REST/MCP parity over one
// set of operations.

import { all, batch, first, run } from "../../core/db.js";
import { badRequest, notFound, HttpError } from "../../core/errors.js";
import { sha256Hex } from "../../core/auth.js";
import { addDays, addMonths, addYears, denverDate, isValidDateStr } from "../../core/time.js";

const INTERVAL_UNITS = ["day", "week", "month", "year"];

// ---------- validation helpers ----------

function requireText(v, field) {
  if (typeof v !== "string" || v.trim() === "") throw badRequest(`${field} must be non-empty`);
  return v;
}

function optionalText(v, field) {
  if (v === undefined) return undefined;
  if (v !== null && typeof v !== "string") throw badRequest(`${field} must be a string or null`);
  return v;
}

function requireDate(v, field) {
  if (!isValidDateStr(v)) throw badRequest(`${field} must be a YYYY-MM-DD date`);
  return v;
}

function optionalDate(v, field) {
  if (v === undefined) return undefined;
  if (v !== null && !isValidDateStr(v)) throw badRequest(`${field} must be a YYYY-MM-DD date or null`);
  return v;
}

function requireIntervalValue(v) {
  if (!Number.isInteger(v) || v < 1) throw badRequest("interval_value must be an integer >= 1");
  return v;
}

function requireIntervalUnit(v) {
  if (!INTERVAL_UNITS.includes(v)) throw badRequest(`interval_unit must be one of ${INTERVAL_UNITS.join("|")}`);
  return v;
}

function optionalCostCents(v) {
  if (v === undefined) return undefined;
  if (v !== null && (!Number.isInteger(v) || v < 0)) throw badRequest("cost_cents must be an integer >= 0 or null");
  return v;
}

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

// ---------- idempotency (same convention as calories/tasks) ----------

function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}

async function idemLookup(db, userId, operation, key, payload) {
  if (!key) return null;
  const hash = await sha256Hex(stableStringify(payload));
  const row = await first(
    db,
    "SELECT * FROM maint_idempotency WHERE user_id = ? AND operation = ? AND idem_key = ?",
    userId, operation, key,
  );
  if (!row) return { hash, replay: null };
  if (row.payload_hash !== hash) {
    throw new HttpError(409, "idempotency_conflict", "idempotency_key was already used with a different payload");
  }
  const body = JSON.parse(row.response_json);
  body.idempotent_replay = true;
  return { hash, replay: { status: 200, body } };
}

// The idempotency record as a prepared statement (A6, #59), so the
// caller can commit it in the same atomic batch as the write it
// belongs to. Null when no key was supplied.
function idemStatement(db, userId, operation, key, hash, status, body) {
  if (!key) return null;
  return db.prepare(
    `INSERT INTO maint_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(userId, operation, key, hash, status, JSON.stringify(body), new Date().toISOString());
}

// Commit a module write and its idempotency record atomically (A6).
async function commitWrite(db, statements) {
  await batch(db, statements.filter(Boolean));
}

// ---------- assets ----------

async function createAsset(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idemLookup(db, user.id, "create_asset", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const name = requireText(args.name, "name");
  const type = args.type === undefined ? "other" : requireText(args.type, "type");
  const details = optionalText(args.details, "details") ?? null;

  const now = new Date().toISOString();
  const asset = { id: crypto.randomUUID(), name, type, details, created_at: now, updated_at: now, deleted_at: null };
  const body = { asset, idempotent_replay: false };
  await commitWrite(db, [
    db.prepare(
      `INSERT INTO maint_assets (id, user_id, name, type, details, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(asset.id, user.id, asset.name, asset.type, asset.details, asset.created_at, asset.updated_at),
    idemStatement(db, user.id, "create_asset", args.idempotency_key, idem?.hash, 201, body),
  ]);
  return { status: 201, body };
}

async function listAssets(ctx) {
  const { db, user } = ctx;
  const rows = await all(
    db,
    `SELECT * FROM maint_assets WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY name ASC, created_at ASC, rowid ASC`,
    user.id,
  );
  return { status: 200, body: { assets: rows.map(assetFromRow) } };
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
  if (has(args, "name")) next.name = requireText(args.name, "name");
  if (has(args, "type")) next.type = requireText(args.type, "type");
  if (has(args, "details")) next.details = optionalText(args.details, "details");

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

// ---------- maintenance tasks (recurring schedules) ----------

async function createMaintTask(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idemLookup(db, user.id, "create_maintenance_task", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const asset = await getAssetRow(db, user.id, args.asset_id);
  const title = requireText(args.title, "title");
  const intervalValue = requireIntervalValue(args.interval_value);
  const intervalUnit = requireIntervalUnit(args.interval_unit);
  const firstDue = optionalDate(args.first_due_date, "first_due_date") ?? null;
  const lastCompleted = optionalDate(args.last_completed_date, "last_completed_date") ?? null;

  // Pineapple's next_due semantics: an explicit first due date wins (today
  // or past allowed, for already-due work); else last completed + interval;
  // else a full interval out from today (Denver).
  const nextDue = firstDue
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
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { task, idempotent_replay: false };
  await commitWrite(db, [
    db.prepare(
      `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
         last_completed_date, next_due, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(task.id, user.id, task.asset_id, task.title, task.interval_value, task.interval_unit,
      task.last_completed_date, task.next_due, task.created_at, task.updated_at),
    idemStatement(db, user.id, "create_maintenance_task", args.idempotency_key, idem?.hash, 201, body),
  ]);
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
  if (has(args, "title")) next.title = requireText(args.title, "title");
  if (has(args, "interval_value")) next.interval_value = requireIntervalValue(args.interval_value);
  if (has(args, "interval_unit")) next.interval_unit = requireIntervalUnit(args.interval_unit);
  // Rescheduling is just setting next_due directly; changing the interval
  // alone does not move an existing next_due.
  if (has(args, "next_due")) next.next_due = requireDate(args.next_due, "next_due");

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
  const tasks = await all(
    db,
    `SELECT * FROM maint_tasks WHERE user_id = ? AND asset_id = ? AND deleted_at IS NULL
      ORDER BY next_due ASC, created_at ASC`,
    user.id, asset.id,
  );
  const records = await all(
    db,
    `SELECT * FROM maint_records WHERE user_id = ? AND asset_id = ? AND deleted_at IS NULL
      ORDER BY performed_at DESC, created_at DESC`,
    user.id, asset.id,
  );
  return {
    status: 200,
    body: { tasks: tasks.map(maintTaskFromRow), records: records.map(recordFromRow) },
  };
}

// ---------- records (completed work) ----------

async function createRecord(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idemLookup(db, user.id, "create_record", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const asset = await getAssetRow(db, user.id, args.asset_id);
  const title = requireText(args.title, "title");
  const performedAt = requireDate(args.performed_at, "performed_at");
  const costCents = optionalCostCents(args.cost_cents) ?? null;
  const notes = optionalText(args.notes, "notes") ?? null;

  // A record may complete a scheduled task; the task must be the caller's
  // own and belong to the same asset (404 otherwise).
  let task = null;
  if (args.task_id !== undefined && args.task_id !== null) {
    task = await getMaintTaskRow(db, user.id, args.task_id);
    if (task.asset_id !== asset.id) throw notFound("maintenance_task_not_found", "maintenance task not found");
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
  const statements = [
    db.prepare(
      `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
         notes, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(record.id, user.id, record.asset_id, record.task_id, record.title, record.performed_at,
      record.cost_cents, record.notes, record.created_at, record.updated_at),
  ];

  // Completing a task advances its schedule from the performed date;
  // the record, the schedule advance, and the idempotency record
  // commit together or not at all (A6, #59).
  let updatedTask = null;
  if (task) {
    const nextDue = addInterval(performedAt, task.interval_value, task.interval_unit);
    statements.push(db.prepare(
      `UPDATE maint_tasks SET last_completed_date = ?, next_due = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).bind(performedAt, nextDue, now, task.id, user.id));
    updatedTask = maintTaskFromRow({ ...task, last_completed_date: performedAt, next_due: nextDue, updated_at: now });
  }

  const body = { record, task: updatedTask, idempotent_replay: false };
  statements.push(idemStatement(db, user.id, "create_record", args.idempotency_key, idem?.hash, 201, body));
  await commitWrite(db, statements);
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
    WHERE t.user_id = ? AND t.deleted_at IS NULL AND a.deleted_at IS NULL`;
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
  const idem = await idemLookup(db, user.id, "record_mileage", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const asset = await getAssetRow(db, user.id, args.asset_id);
  if (!Number.isInteger(args.reading) || args.reading < 0) {
    throw badRequest("reading must be an integer >= 0");
  }
  const recordedOn = args.recorded_on === undefined ? denverDate() : requireDate(args.recorded_on, "recorded_on");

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
  await commitWrite(db, [
    db.prepare(
      `INSERT INTO maint_mileage_readings (id, user_id, asset_id, reading, recorded_on, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(reading.id, user.id, reading.asset_id, reading.reading, reading.recorded_on, reading.created_at),
    idemStatement(db, user.id, "record_mileage", args.idempotency_key, idem?.hash, 201, body),
  ]);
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
          idempotency_key: { type: "string" },
          name: { type: "string" },
          type: { type: "string" },
          details: { type: "string" },
        },
        required: ["name"],
      },
    },
    handler: createAsset,
  },
  {
    def: { name: "list_assets", description: "List the user's assets.", inputSchema: { type: "object", properties: {} } },
    handler: listAssets,
  },
  {
    def: { name: "get_asset", description: "Get one asset by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    handler: getAsset,
  },
  {
    def: {
      name: "update_asset",
      description: "Partially update an asset. Null clears details.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          type: { type: "string" },
          details: { type: ["string", "null"] },
        },
        required: ["id"],
      },
    },
    handler: updateAsset,
  },
  {
    def: { name: "delete_asset", description: "Soft-delete an asset and its tasks, records, and mileage readings.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    handler: deleteAsset,
  },
  {
    def: {
      name: "create_maintenance_task",
      description: "Create a recurring maintenance schedule for an asset. next_due: first_due_date if given, else last_completed_date + interval, else today + interval.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string" },
          asset_id: { type: "string" },
          title: { type: "string" },
          interval_value: { type: "integer" },
          interval_unit: { type: "string", enum: INTERVAL_UNITS },
          first_due_date: { type: "string" },
          last_completed_date: { type: "string" },
        },
        required: ["asset_id", "title", "interval_value", "interval_unit"],
      },
    },
    handler: createMaintTask,
  },
  {
    def: {
      name: "update_maintenance_task",
      description: "Partially update a maintenance schedule. Setting next_due reschedules it; changing the interval alone does not move next_due.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          interval_value: { type: "integer" },
          interval_unit: { type: "string", enum: INTERVAL_UNITS },
          next_due: { type: "string" },
        },
        required: ["id"],
      },
    },
    handler: updateMaintTask,
  },
  {
    def: { name: "delete_maintenance_task", description: "Soft-delete a maintenance schedule by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    handler: deleteMaintTask,
  },
  {
    def: {
      name: "get_asset_maintenance",
      description: "An asset's maintenance schedules (by next due) and service records (newest first).",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
    handler: getAssetMaintenance,
  },
  {
    def: {
      name: "record_maintenance",
      description: "Record completed work on an asset. With task_id, the schedule advances: last_completed = performed_at, next_due = performed_at + interval.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string" },
          asset_id: { type: "string" },
          task_id: { type: "string" },
          title: { type: "string" },
          performed_at: { type: "string" },
          cost_cents: { type: "integer" },
          notes: { type: "string" },
        },
        required: ["asset_id", "title", "performed_at"],
      },
    },
    handler: createRecord,
  },
  {
    def: { name: "get_due_maintenance", description: "Maintenance schedules bucketed across all assets: overdue and due in the next 30 days (America/Denver). Items carry asset_id and asset_name.", inputSchema: { type: "object", properties: {} } },
    handler: getDueMaintenance,
  },
  {
    def: {
      name: "record_mileage",
      description: "Record an odometer/mileage reading for an asset. recorded_on defaults to today (Denver). A reading below the latest is rejected.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string" },
          asset_id: { type: "string" },
          reading: { type: "integer" },
          recorded_on: { type: "string" },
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
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
    handler: getMileage,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

const ROUTES = [
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/assets$/, run: (ctx, m, body) => createAsset(ctx, body ?? {}) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets$/, run: (ctx) => listAssets(ctx) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)$/, run: (ctx, m) => getAsset(ctx, { id: decodeURIComponent(m[1]) }) },
  { method: "PATCH", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)$/, run: (ctx, m, body) => updateAsset(ctx, { ...(body ?? {}), id: decodeURIComponent(m[1]) }) },
  { method: "DELETE", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)$/, run: (ctx, m) => deleteAsset(ctx, { id: decodeURIComponent(m[1]) }) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)\/maintenance$/, run: (ctx, m) => getAssetMaintenance(ctx, { id: decodeURIComponent(m[1]) }) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/assets\/([^/]+)\/mileage$/, run: (ctx, m) => getMileage(ctx, { id: decodeURIComponent(m[1]) }) },
  { method: "GET", pattern: /^\/api\/v1\/maintenance\/due$/, run: (ctx) => getDueMaintenance(ctx) },
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/tasks$/, run: (ctx, m, body) => createMaintTask(ctx, body ?? {}) },
  { method: "PATCH", pattern: /^\/api\/v1\/maintenance\/tasks\/([^/]+)$/, run: (ctx, m, body) => updateMaintTask(ctx, { ...(body ?? {}), id: decodeURIComponent(m[1]) }) },
  { method: "DELETE", pattern: /^\/api\/v1\/maintenance\/tasks\/([^/]+)$/, run: (ctx, m) => deleteMaintTask(ctx, { id: decodeURIComponent(m[1]) }) },
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/records$/, run: (ctx, m, body) => createRecord(ctx, body ?? {}) },
  { method: "POST", pattern: /^\/api\/v1\/maintenance\/mileage$/, run: (ctx, m, body) => recordMileage(ctx, body ?? {}) },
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
