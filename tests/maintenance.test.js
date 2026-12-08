// Maintenance module: CRUD, REST/MCP parity, tenant isolation,
// next_due semantics (Pineapple's), get_due bucketing, mileage rules,
// cascade soft deletes, idempotency, and registry gating.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { maintenanceModule } from "../src/tools/maintenance/index.js";
import { stableStringify } from "../src/core/idempotency.js";
import { sha256Hex } from "../src/core/auth.js";
import { addDays, addMonths, denverDate } from "../src/core/time.js";
import { all, first } from "../src/core/db.js";

async function setupMaint() {
  const s = await setup();
  await registry.setEnabled(s.db, s.users.a.id, "maintenance", true);
  await registry.setEnabled(s.db, s.users.b.id, "maintenance", true);
  // C: nothing enabled.
  return s;
}

const MAINT_TOOLS = [
  "create_asset", "create_maintenance_task", "delete_asset", "delete_maintenance_task",
  "get_asset", "get_asset_maintenance", "get_due_maintenance", "get_mileage",
  "list_assets", "record_maintenance", "record_mileage", "update_asset",
  "update_maintenance_task",
];

async function makeAsset(client, token, body = {}) {
  const r = await client.req("POST", "/api/v1/maintenance/assets", {
    token, body: { name: "Truck", type: "vehicle", ...body },
  });
  assert.equal(r.status, 201);
  return r.json.asset;
}

async function makeTask(client, token, assetId, body = {}) {
  const r = await client.req("POST", "/api/v1/maintenance/tasks", {
    token,
    body: { asset_id: assetId, title: "Oil change", interval_value: 6, interval_unit: "month", ...body },
  });
  assert.equal(r.status, 201);
  return r.json.task;
}

async function makeOneOff(client, token, assetId, body = {}) {
  const r = await client.req("POST", "/api/v1/maintenance/tasks", {
    token, body: { asset_id: assetId, title: "Replace exhaust pipe", ...body },
  });
  assert.equal(r.status, 201);
  return r.json.task;
}

// ---------- assets ----------

test("assets: create with defaults, list, get, patch, delete (REST)", async () => {
  const { client, tokens } = await setupMaint();
  const created = await client.req("POST", "/api/v1/maintenance/assets", {
    token: tokens.a, body: { name: "House" },
  });
  assert.equal(created.status, 201);
  const a = created.json.asset;
  assert.equal(a.name, "House");
  assert.equal(a.type, "other", "type defaults to other");
  assert.equal(a.details, null);
  assert.equal(a.deleted_at, null);

  const truck = await makeAsset(client, tokens.a, { details: "2022 F-150, VIN 123" });
  assert.equal(truck.details, "2022 F-150, VIN 123");

  const list = await client.req("GET", "/api/v1/maintenance/assets", { token: tokens.a });
  assert.deepEqual(list.json.assets.map((x) => x.name), ["House", "Truck"]);

  const got = await client.req("GET", `/api/v1/maintenance/assets/${a.id}`, { token: tokens.a });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.asset, a);

  const patched = await client.req("PATCH", `/api/v1/maintenance/assets/${a.id}`, {
    token: tokens.a, body: { name: "Home", details: "123 Main St" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.asset.name, "Home");
  assert.equal(patched.json.asset.details, "123 Main St");
  const cleared = await client.req("PATCH", `/api/v1/maintenance/assets/${a.id}`, {
    token: tokens.a, body: { details: null },
  });
  assert.equal(cleared.json.asset.details, null);

  const del = await client.req("DELETE", `/api/v1/maintenance/assets/${a.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.ok(del.json.deleted.deleted_at);
  const after = await client.req("GET", "/api/v1/maintenance/assets", { token: tokens.a });
  assert.deepEqual(after.json.assets.map((x) => x.name), ["Truck"]);
  const gone = await client.req("GET", `/api/v1/maintenance/assets/${a.id}`, { token: tokens.a });
  assert.equal(gone.status, 404);
  assert.equal(gone.json.error.code, "asset_not_found");
});

test("assets: validation errors are 400s", async () => {
  const { client, tokens } = await setupMaint();
  for (const body of [{}, { name: "" }, { name: 42 }, { name: "X", type: "" }, { name: "X", details: 5 }]) {
    const r = await client.req("POST", "/api/v1/maintenance/assets", { token: tokens.a, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, "validation_error");
  }
});

// ---------- tenant isolation ----------

test("isolation: another user's assets, tasks, records, and mileage are 404 and invisible", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const task = await makeTask(client, tokens.a, asset.id);
  await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: asset.id, title: "Oil change", performed_at: "2026-12-01" },
  });
  await client.req("POST", "/api/v1/maintenance/mileage", {
    token: tokens.a, body: { asset_id: asset.id, reading: 50000 },
  });

  // B sees none of it.
  const bList = await client.req("GET", "/api/v1/maintenance/assets", { token: tokens.b });
  assert.deepEqual(bList.json.assets, []);
  const bDue = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.b });
  assert.deepEqual(bDue.json, { overdue: [], next_30_days: [] });

  for (const [method, path, body] of [
    ["GET", `/api/v1/maintenance/assets/${asset.id}`],
    ["PATCH", `/api/v1/maintenance/assets/${asset.id}`, { name: "Stolen" }],
    ["DELETE", `/api/v1/maintenance/assets/${asset.id}`],
    ["GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`],
    ["GET", `/api/v1/maintenance/assets/${asset.id}/mileage`],
    ["PATCH", `/api/v1/maintenance/tasks/${task.id}`, { title: "Stolen" }],
    ["DELETE", `/api/v1/maintenance/tasks/${task.id}`],
    ["POST", "/api/v1/maintenance/tasks", { asset_id: asset.id, title: "X", interval_value: 1, interval_unit: "day" }],
    ["POST", "/api/v1/maintenance/records", { asset_id: asset.id, title: "X", performed_at: "2026-12-01" }],
    ["POST", "/api/v1/maintenance/records", { asset_id: asset.id, task_id: task.id, title: "X", performed_at: "2026-12-01" }],
    ["POST", "/api/v1/maintenance/mileage", { asset_id: asset.id, reading: 1 }],
  ]) {
    const r = await client.req(method, path, { token: tokens.b, body });
    assert.equal(r.status, 404, `${method} ${path}`);
  }

  // A's data is untouched.
  const aAsset = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}`, { token: tokens.a });
  assert.equal(aAsset.json.asset.name, "Truck");
  const aMaint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(aMaint.json.tasks.length, 1);
  assert.equal(aMaint.json.records.length, 1);
});

// ---------- next_due semantics ----------

test("tasks: next_due from first_due_date wins, past dates allowed", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const t = await makeTask(client, tokens.a, asset.id, {
    first_due_date: "2020-01-15", last_completed_date: "2026-11-01",
  });
  assert.equal(t.next_due, "2020-01-15");
  assert.equal(t.last_completed_date, "2026-11-01");
});

test("tasks: next_due from last_completed_date + interval (month-end clamping, leap year)", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const t1 = await makeTask(client, tokens.a, asset.id, {
    title: "Filter", interval_value: 1, interval_unit: "month", last_completed_date: "2026-01-31",
  });
  assert.equal(t1.next_due, "2026-02-28");
  const t2 = await makeTask(client, tokens.a, asset.id, {
    title: "Filter leap", interval_value: 1, interval_unit: "month", last_completed_date: "2024-01-31",
  });
  assert.equal(t2.next_due, "2024-02-29");
  const t3 = await makeTask(client, tokens.a, asset.id, {
    title: "Biweekly", interval_value: 2, interval_unit: "week", last_completed_date: "2026-12-01",
  });
  assert.equal(t3.next_due, "2026-12-15");
  const t4 = await makeTask(client, tokens.a, asset.id, {
    title: "Annual", interval_value: 1, interval_unit: "year", last_completed_date: "2024-02-29",
  });
  assert.equal(t4.next_due, "2025-02-28");
});

test("tasks: next_due defaults to today (Denver) + interval", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const t = await makeTask(client, tokens.a, asset.id, { interval_value: 3, interval_unit: "month" });
  assert.equal(t.next_due, addMonths(denverDate(), 3));
  assert.equal(t.last_completed_date, null);
  const d = await makeTask(client, tokens.a, asset.id, {
    title: "Daily-ish", interval_value: 10, interval_unit: "day",
  });
  assert.equal(d.next_due, addDays(denverDate(), 10));
});

test("tasks: validation of interval and dates", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  for (const body of [
    { interval_value: 0 }, { interval_value: 1.5 }, { interval_value: "6" },
    { interval_unit: "fortnight" }, { first_due_date: "12/01/2026" },
    { last_completed_date: "2026-02-30" }, { title: "" },
  ]) {
    const r = await client.req("POST", "/api/v1/maintenance/tasks", {
      token: tokens.a,
      body: { asset_id: asset.id, title: "X", interval_value: 1, interval_unit: "day", ...body },
    });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("tasks: patch title/interval; next_due moves only when set directly (reschedule)", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const t = await makeTask(client, tokens.a, asset.id, { last_completed_date: "2026-06-01" });
  assert.equal(t.next_due, "2026-12-01");

  const p1 = await client.req("PATCH", `/api/v1/maintenance/tasks/${t.id}`, {
    token: tokens.a, body: { interval_value: 3 },
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.task.interval_value, 3);
  assert.equal(p1.json.task.next_due, "2026-12-01", "interval change alone does not move next_due");

  const p2 = await client.req("PATCH", `/api/v1/maintenance/tasks/${t.id}`, {
    token: tokens.a, body: { next_due: "2027-01-15", title: "Oil + filter" },
  });
  assert.equal(p2.json.task.next_due, "2027-01-15");
  assert.equal(p2.json.task.title, "Oil + filter");

  const bad = await client.req("PATCH", `/api/v1/maintenance/tasks/${t.id}`, {
    token: tokens.a, body: { next_due: "not-a-date" },
  });
  assert.equal(bad.status, 400);

  const del = await client.req("DELETE", `/api/v1/maintenance/tasks/${t.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.deepEqual(maint.json.tasks, []);
});

// ---------- records ----------

test("records: recording against a task advances its schedule; unlinked record does not", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const task = await makeTask(client, tokens.a, asset.id, { last_completed_date: "2026-05-15" });
  assert.equal(task.next_due, "2026-11-15");

  const rec = await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a,
    body: { asset_id: asset.id, task_id: task.id, title: "Oil change", performed_at: "2026-12-01", cost_cents: 8999, notes: "5W-30" },
  });
  assert.equal(rec.status, 201);
  assert.equal(rec.json.record.task_id, task.id);
  assert.equal(rec.json.record.cost_cents, 8999);
  assert.equal(rec.json.task.last_completed_date, "2026-12-01");
  assert.equal(rec.json.task.next_due, "2027-06-01");

  const unlinked = await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: asset.id, title: "Tire rotation", performed_at: "2026-12-02" },
  });
  assert.equal(unlinked.status, 201);
  assert.equal(unlinked.json.record.task_id, null);
  assert.equal(unlinked.json.task, null);

  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(maint.json.tasks[0].next_due, "2027-06-01", "unlinked record left the schedule alone");
  assert.deepEqual(maint.json.records.map((r) => r.title), ["Tire rotation", "Oil change"], "records newest first");
});

test("records: a task from a different asset is a 404; bad cost/date are 400s", async () => {
  const { client, tokens } = await setupMaint();
  const a1 = await makeAsset(client, tokens.a, { name: "Truck" });
  const a2 = await makeAsset(client, tokens.a, { name: "Sedan" });
  const task = await makeTask(client, tokens.a, a1.id);
  const cross = await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: a2.id, task_id: task.id, title: "X", performed_at: "2026-12-01" },
  });
  assert.equal(cross.status, 404);
  for (const body of [
    { cost_cents: -5 }, { cost_cents: 10.5 }, { performed_at: "2026-13-01" }, { title: "" },
  ]) {
    const r = await client.req("POST", "/api/v1/maintenance/records", {
      token: tokens.a, body: { asset_id: a1.id, title: "X", performed_at: "2026-12-01", ...body },
    });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

// ---------- one-off items (#174) ----------

test("one-offs: create with no interval; null interval shape; due date from first_due_date or today", async () => {
  const { client, tokens } = await setupMaint();
  // Frozen Date (observability.test.js pattern): the test and the
  // handlers must agree on "today" (Denver) even if the run
  // crosses midnight between the two reads.
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const asset = await makeAsset(client, tokens.a);
    const dated = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });
    assert.equal(dated.interval_value, null);
    assert.equal(dated.interval_unit, null);
    assert.equal(dated.next_due, "2026-12-20");
    assert.equal(dated.completed_at, null);
    assert.equal(dated.last_completed_date, null);

    const undated = await makeOneOff(client, tokens.a, asset.id, { title: "Touch up paint" });
    assert.equal(undated.next_due, denverDate(), "no due date given: due today (Denver)");

    const past = await makeOneOff(client, tokens.a, asset.id, { title: "Fix gate hinge", first_due_date: "2020-01-15" });
    assert.equal(past.next_due, "2020-01-15", "a past due date is allowed, for already-due work");

    // Explicit nulls are the same as omitting the pair.
    const nulled = await makeOneOff(client, tokens.a, asset.id, {
      title: "Seal driveway", interval_value: null, interval_unit: null, first_due_date: "2027-03-01",
    });
    assert.equal(nulled.interval_value, null);
    assert.equal(nulled.interval_unit, null);
    assert.equal(nulled.next_due, "2027-03-01");
  } finally {
    mock.timers.reset();
  }
});

test("one-offs: exactly one of the interval pair is a 400", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  for (const body of [
    { interval_value: 6 }, { interval_unit: "month" },
    { interval_value: 6, interval_unit: null }, { interval_value: null, interval_unit: "month" },
  ]) {
    const r = await client.req("POST", "/api/v1/maintenance/tasks", {
      token: tokens.a, body: { asset_id: asset.id, title: "X", ...body },
    });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, "validation_error");
  }
});

test("one-offs: acceptance — due view shows it, recording completes it, history keeps the record", async () => {
  const { client, tokens } = await setupMaint();
  // Frozen Date (observability.test.js pattern): the test and the
  // handlers must agree on "today" (Denver) even if the run
  // crosses midnight between the two reads.
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const asset = await makeAsset(client, tokens.a);
    const today = denverDate();
    const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: today });
    const overdueItem = await makeOneOff(client, tokens.a, asset.id, {
      title: "Patch roof vent", first_due_date: addDays(today, -1),
    });

    const dueBefore = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.a });
    assert.deepEqual(dueBefore.json.overdue.map((t) => t.id), [overdueItem.id]);
    assert.deepEqual(dueBefore.json.next_30_days.map((t) => t.id), [item.id]);
    assert.equal(dueBefore.json.next_30_days[0].interval_value, null, "a one-off is told apart by its null interval");
    assert.equal(dueBefore.json.next_30_days[0].asset_name, "Truck");

    const rec = await client.req("POST", "/api/v1/maintenance/records", {
      token: tokens.a,
      body: {
        asset_id: asset.id, task_id: item.id, title: "Replace exhaust pipe",
        performed_at: "2026-12-10", cost_cents: 45000, notes: "Pipe and muffler",
      },
    });
    assert.equal(rec.status, 201);
    assert.equal(rec.json.record.task_id, item.id);
    assert.equal(rec.json.task.completed_at, "2026-12-10");
    assert.equal(rec.json.task.last_completed_date, "2026-12-10");
    assert.equal(rec.json.task.next_due, today, "completion does not move or regenerate the due date");
    assert.equal(rec.json.task.interval_value, null);

    const dueAfter = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.a });
    assert.deepEqual(dueAfter.json.next_30_days, [], "completed one-off leaves the due view");
    assert.deepEqual(dueAfter.json.overdue.map((t) => t.id), [overdueItem.id], "the still-open one-off remains due");

    const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
    const done = maint.json.tasks.find((t) => t.id === item.id);
    assert.ok(done, "completed one-off stays in the asset view");
    assert.equal(done.completed_at, "2026-12-10");
    assert.deepEqual(maint.json.records.map((r) => r.id), [rec.json.record.id],
      "the record stays in the asset's history, linked to the item");
  } finally {
    mock.timers.reset();
  }
});

test("one-offs: recording against a completed one-off is a 400 and writes nothing", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  const first = await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: asset.id, task_id: item.id, title: "Replace exhaust pipe", performed_at: "2026-12-18" },
  });
  assert.equal(first.status, 201);

  const second = await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: asset.id, task_id: item.id, title: "Replace exhaust pipe again", performed_at: "2026-12-19" },
  });
  assert.equal(second.status, 400);
  assert.equal(second.json.error.code, "validation_error");

  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(maint.json.records.length, 1, "the rejected record was not written");
  assert.equal(maint.json.tasks[0].completed_at, "2026-12-18", "the first completion stands");
});

test("one-offs: two concurrent completions — exactly one wins, the other is a 400", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  // Distinct idempotency keys (so neither request replays the other).
  // In practice the two calls serialize on the auth hash before
  // either writes, so the loser is rejected by the already-completed
  // read; the in-batch gate that decides a true interleave is pinned
  // deterministically by the handler-level racing tests below. This
  // test pins the API-level invariant: exactly one winner.
  const attempt = (title, performed_at, key) => client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: asset.id, task_id: item.id, title, performed_at, idempotency_key: key },
  });
  const [r1, r2] = await Promise.all([
    attempt("First crew", "2026-12-18", "race-1"),
    attempt("Second crew", "2026-12-19", "race-2"),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 400], "exactly one completion is accepted");
  const loser = r1.status === 400 ? r1 : r2;
  assert.equal(loser.json.error.code, "validation_error");
  const winner = r1.status === 201 ? r1 : r2;

  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(maint.json.records.length, 1, "only the winner's record was written");
  assert.equal(maint.json.records[0].id, winner.json.record.id);
  assert.equal(maint.json.tasks[0].completed_at, winner.json.record.performed_at,
    "completed_at is the winner's performed date, never overwritten by the loser");
});

// Drive record_maintenance's handler with a db whose batch() first
// commits a competing completion of the item (the race winner,
// performed 2026-12-18), then runs the handler's own batch — the
// lost-race interleaving two concurrent calls can produce, made
// deterministic. (Through the HTTP client the two calls serialize
// on the auth hash before either writes, so the interleaving cannot
// be forced from outside.) winnerIdem, when given, is the winner's
// maint_idempotency row ({ key, hash, body }) for a same-key race.
function racingDbFor(db, { userId, asset, item, winnerIdem = null }) {
  let raced = false;
  return {
    ...db,
    batch: async (statements) => {
      if (!raced) {
        raced = true;
        await db.prepare(
          "UPDATE maint_tasks SET last_completed_date = '2026-12-18', completed_at = '2026-12-18' WHERE id = ?",
        ).bind(item.id).run();
        await db.prepare(
          `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
             notes, created_at, updated_at, deleted_at)
           VALUES ('winner-record', ?, ?, ?, 'Winner', '2026-12-18', NULL, NULL, ?, ?, NULL)`,
        ).bind(userId, asset.id, item.id, "2026-12-18T00:00:00.000Z", "2026-12-18T00:00:00.000Z").run();
        if (winnerIdem) {
          await db.prepare(
            `INSERT INTO maint_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
             VALUES (?, 'create_record', ?, ?, 201, ?, '2026-12-18T00:00:00.000Z')`,
          ).bind(userId, winnerIdem.key, winnerIdem.hash, JSON.stringify(winnerIdem.body)).run();
        }
      }
      return db.batch(statements);
    },
  };
}

const recordHandler = maintenanceModule.mcpTools.find((t) => t.def.name === "record_maintenance").handler;

test("one-offs: a completion landing between the read and the write is a 400, not a second record", async () => {
  const { client, tokens, db, users } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  const racingDb = racingDbFor(db, { userId: users.a.id, asset, item });
  await assert.rejects(
    recordHandler({ db: racingDb, user: users.a }, {
      asset_id: asset.id, task_id: item.id, title: "Loser", performed_at: "2026-12-19",
    }),
    (err) => err.status === 400 && err.code === "validation_error",
  );
  const records = await all(db, "SELECT * FROM maint_records WHERE task_id = ?", item.id);
  assert.equal(records.length, 1, "only the winner's record exists");
  assert.equal(records[0].id, "winner-record");
  const row = await first(db, "SELECT completed_at FROM maint_tasks WHERE id = ?", item.id);
  assert.equal(row.completed_at, "2026-12-18", "the winner's completion was not overwritten");
});

test("one-offs: a keyed completion losing the race stores no idempotency row", async () => {
  const { client, tokens, db, users } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  const racingDb = racingDbFor(db, { userId: users.a.id, asset, item });
  await assert.rejects(
    recordHandler({ db: racingDb, user: users.a }, {
      asset_id: asset.id, task_id: item.id, title: "Loser", performed_at: "2026-12-19",
      idempotency_key: "k-loser",
    }),
    (err) => err.status === 400 && err.code === "validation_error",
  );
  // The gated idempotency insert wrote nothing for the loser: an
  // ungated one would leave a replayable 201 for a record that was
  // never written, and a retry with this key would replay a phantom.
  const idem = await all(db, "SELECT * FROM maint_idempotency WHERE idem_key = 'k-loser'");
  assert.deepEqual(idem, []);
  const records = await all(db, "SELECT * FROM maint_records WHERE task_id = ?", item.id);
  assert.equal(records.length, 1, "only the winner's record exists");
});

test("one-offs: a same-key completion losing the race replays the winner, not a 400", async () => {
  const { client, tokens, db, users } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  // The winner used the same key and payload (a racing retry of the
  // same request), so its stored response is this call's replay.
  const args = {
    asset_id: asset.id, task_id: item.id, title: "Same job", performed_at: "2026-12-19",
    idempotency_key: "k-race",
  };
  const payload = { ...args };
  delete payload.idempotency_key;
  const winnerBody = {
    record: {
      id: "winner-record", asset_id: asset.id, task_id: item.id, title: "Same job",
      performed_at: "2026-12-18", cost_cents: null, notes: null,
      created_at: "2026-12-18T00:00:00.000Z", updated_at: "2026-12-18T00:00:00.000Z", deleted_at: null,
    },
    task: { id: item.id, completed_at: "2026-12-18" },
    idempotent_replay: false,
  };
  const racingDb = racingDbFor(db, {
    userId: users.a.id, asset, item,
    winnerIdem: { key: "k-race", hash: await sha256Hex(stableStringify(payload)), body: winnerBody },
  });
  const res = await recordHandler({ db: racingDb, user: users.a }, args);
  assert.equal(res.status, 200);
  assert.equal(res.body.idempotent_replay, true);
  assert.equal(res.body.record.id, "winner-record");
  const records = await all(db, "SELECT * FROM maint_records WHERE task_id = ?", item.id);
  assert.equal(records.length, 1, "the replay wrote no second record");
});

test("one-offs: a keyed completion repeated after the fact replays, not a 400", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  const body = {
    asset_id: asset.id, task_id: item.id, title: "Replace exhaust pipe",
    performed_at: "2026-12-18", idempotency_key: "seq-1",
  };
  const firstTry = await client.req("POST", "/api/v1/maintenance/records", { token: tokens.a, body });
  assert.equal(firstTry.status, 201);
  const replay = await client.req("POST", "/api/v1/maintenance/records", { token: tokens.a, body });
  assert.equal(replay.status, 200, "the same key and payload replay the original response");
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.record.id, firstTry.json.record.id);

  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(maint.json.records.length, 1, "the replay wrote no second record");
  assert.equal(maint.json.tasks[0].completed_at, "2026-12-18");
});

test("one-offs: title and next_due are editable; conversion either direction is a 400; delete works", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: "2026-12-20" });

  const p = await client.req("PATCH", `/api/v1/maintenance/tasks/${item.id}`, {
    token: tokens.a, body: { title: "Replace exhaust pipe and muffler", next_due: "2027-01-10" },
  });
  assert.equal(p.status, 200);
  assert.equal(p.json.task.title, "Replace exhaust pipe and muffler");
  assert.equal(p.json.task.next_due, "2027-01-10");
  assert.equal(p.json.task.interval_value, null);

  const give = await client.req("PATCH", `/api/v1/maintenance/tasks/${item.id}`, {
    token: tokens.a, body: { interval_value: 1, interval_unit: "year" },
  });
  assert.equal(give.status, 400, "a one-off cannot be given an interval");
  assert.equal(give.json.error.code, "validation_error");

  const sched = await makeTask(client, tokens.a, asset.id);
  for (const body of [
    { interval_value: null, interval_unit: null },
    { interval_value: null },
    { interval_unit: null },
  ]) {
    const r = await client.req("PATCH", `/api/v1/maintenance/tasks/${sched.id}`, { token: tokens.a, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, "validation_error");
  }
  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  const s = maint.json.tasks.find((t) => t.id === sched.id);
  assert.equal(s.interval_value, 6, "the rejected clears left the schedule untouched");
  assert.equal(s.interval_unit, "month");

  const del = await client.req("DELETE", `/api/v1/maintenance/tasks/${item.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.equal(del.json.deleted.completed_at, null);
  const after = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.deepEqual(after.json.tasks.map((t) => t.id), [sched.id]);
});

test("one-offs: tenant isolation — another user cannot see, patch, or record against them", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const item = await makeOneOff(client, tokens.a, asset.id, { first_due_date: denverDate() });

  const bDue = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.b });
  assert.deepEqual(bDue.json, { overdue: [], next_30_days: [] });

  for (const [method, path, body] of [
    ["PATCH", `/api/v1/maintenance/tasks/${item.id}`, { title: "Stolen" }],
    ["DELETE", `/api/v1/maintenance/tasks/${item.id}`],
    ["POST", "/api/v1/maintenance/records", { asset_id: asset.id, task_id: item.id, title: "X", performed_at: "2026-12-01" }],
  ]) {
    const r = await client.req(method, path, { token: tokens.b, body });
    assert.equal(r.status, 404, `${method} ${path}`);
  }

  // A's item is untouched: still open, no records.
  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(maint.json.tasks[0].completed_at, null);
  assert.deepEqual(maint.json.records, []);
});

test("one-offs: MCP parity — create, complete, and pair validation match REST", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  const created = await client.mcpCall(tokens.a, "create_maintenance_task", {
    asset_id: asset.id, title: "Repaint fence", first_due_date: "2027-04-01",
  });
  assert.equal(created.task.interval_value, null);
  assert.equal(created.task.interval_unit, null);
  assert.equal(created.task.next_due, "2027-04-01");
  assert.equal(created.task.completed_at, null);

  const rec = await client.mcpCall(tokens.a, "record_maintenance", {
    asset_id: asset.id, task_id: created.task.id, title: "Repaint fence", performed_at: "2027-03-28",
  });
  assert.equal(rec.task.completed_at, "2027-03-28");
  assert.equal(rec.task.next_due, "2027-04-01", "no new due date over MCP either");

  const again = await client.mcpCall(tokens.a, "record_maintenance", {
    asset_id: asset.id, task_id: created.task.id, title: "Repaint fence", performed_at: "2027-03-29",
  });
  assert.equal(again.error.code, "validation_error", "double completion is rejected over MCP too");

  const badPair = await client.mcpCall(tokens.a, "create_maintenance_task", {
    asset_id: asset.id, title: "X", interval_value: 3,
  });
  assert.equal(badPair.error.code, "validation_error", "exactly one interval field is rejected over MCP too");
});

// ---------- due view ----------

test("due: bucketing against the Denver date, items carry asset name", async () => {
  const { client, tokens } = await setupMaint();
  // Frozen Date (observability.test.js pattern): the test and the
  // handlers must agree on "today" (Denver) even if the run
  // crosses midnight between the two reads.
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const asset = await makeAsset(client, tokens.a);
    const today = denverDate();
    await makeTask(client, tokens.a, asset.id, { title: "Overdue", first_due_date: addDays(today, -1) });
    await makeTask(client, tokens.a, asset.id, { title: "Today", first_due_date: today });
    await makeTask(client, tokens.a, asset.id, { title: "In 30", first_due_date: addDays(today, 30) });
    await makeTask(client, tokens.a, asset.id, { title: "In 31", first_due_date: addDays(today, 31) });

    const r = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.a });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.overdue.map((t) => t.title), ["Overdue"]);
    assert.deepEqual(r.json.next_30_days.map((t) => t.title), ["Today", "In 30"]);
    assert.equal(r.json.overdue[0].asset_id, asset.id);
    assert.equal(r.json.overdue[0].asset_name, "Truck");
  } finally {
    mock.timers.reset();
  }
});

// ---------- mileage ----------

test("mileage: record, lower-than-latest rejected, latest and history from get", async () => {
  const { client, tokens } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);

  const empty = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/mileage`, { token: tokens.a });
  assert.equal(empty.json.latest, null);
  assert.deepEqual(empty.json.readings, []);

  const r1 = await client.req("POST", "/api/v1/maintenance/mileage", {
    token: tokens.a, body: { asset_id: asset.id, reading: 50000, recorded_on: "2026-11-20" },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.json.reading.reading, 50000);

  const lower = await client.req("POST", "/api/v1/maintenance/mileage", {
    token: tokens.a, body: { asset_id: asset.id, reading: 49999 },
  });
  assert.equal(lower.status, 400);
  assert.equal(lower.json.error.code, "validation_error");

  const equal = await client.req("POST", "/api/v1/maintenance/mileage", {
    token: tokens.a, body: { asset_id: asset.id, reading: 50000, recorded_on: "2026-11-25" },
  });
  assert.equal(equal.status, 201, "equal to latest is allowed");

  const r2 = await client.req("POST", "/api/v1/maintenance/mileage", {
    token: tokens.a, body: { asset_id: asset.id, reading: 51250 },
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.json.reading.recorded_on, denverDate(), "recorded_on defaults to today (Denver)");

  const got = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/mileage`, { token: tokens.a });
  assert.equal(got.json.latest.reading, 51250);
  assert.deepEqual(got.json.readings.map((x) => x.reading), [51250, 50000, 50000], "recent first");

  for (const body of [{ reading: -1 }, { reading: 1.5 }, { reading: "50000" }, { recorded_on: "nope" }]) {
    const bad = await client.req("POST", "/api/v1/maintenance/mileage", {
      token: tokens.a, body: { asset_id: asset.id, ...body },
    });
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
});

// ---------- cascade delete ----------

test("assets: delete cascades soft deletes to tasks, records, and readings", async () => {
  const { client, tokens, db } = await setupMaint();
  const asset = await makeAsset(client, tokens.a);
  await makeTask(client, tokens.a, asset.id);
  await client.req("POST", "/api/v1/maintenance/records", {
    token: tokens.a, body: { asset_id: asset.id, title: "X", performed_at: "2026-12-01" },
  });
  await client.req("POST", "/api/v1/maintenance/mileage", {
    token: tokens.a, body: { asset_id: asset.id, reading: 10 },
  });

  const del = await client.req("DELETE", `/api/v1/maintenance/assets/${asset.id}`, { token: tokens.a });
  assert.equal(del.status, 200);

  for (const table of ["maint_tasks", "maint_records", "maint_mileage_readings"]) {
    const rows = await all(db, `SELECT deleted_at FROM ${table} WHERE asset_id = ?`, asset.id);
    assert.equal(rows.length, 1, table);
    assert.ok(rows[0].deleted_at, `${table} row soft-deleted, not hard-deleted`);
  }
  const maint = await client.req("GET", `/api/v1/maintenance/assets/${asset.id}/maintenance`, { token: tokens.a });
  assert.equal(maint.status, 404);
  const due = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.a });
  assert.deepEqual(due.json, { overdue: [], next_30_days: [] });
});

// ---------- MCP parity + registry gating ----------

test("MCP: tools work and match REST shapes; exactly the 13 maintenance tools when enabled", async () => {
  const { client, tokens } = await setupMaint();
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  for (const n of MAINT_TOOLS) assert.ok(names.includes(n), `tool ${n} listed`);

  const created = await client.mcpCall(tokens.a, "create_asset", { name: "House", type: "home" });
  assert.equal(created.asset.name, "House");
  const listed = await client.mcpCall(tokens.a, "list_assets", {});
  assert.deepEqual(listed.assets.map((x) => x.name), ["House"]);

  const task = await client.mcpCall(tokens.a, "create_maintenance_task", {
    asset_id: created.asset.id, title: "Furnace filter", interval_value: 3, interval_unit: "month",
    last_completed_date: "2026-10-31",
  });
  assert.equal(task.task.next_due, "2027-01-31");

  const rec = await client.mcpCall(tokens.a, "record_maintenance", {
    asset_id: created.asset.id, task_id: task.task.id, title: "Furnace filter", performed_at: "2026-12-04",
  });
  assert.equal(rec.task.next_due, "2027-03-04");

  const dueRest = await client.req("GET", "/api/v1/maintenance/due", { token: tokens.a });
  const dueMcp = await client.mcpCall(tokens.a, "get_due_maintenance", {});
  assert.deepEqual(dueMcp, dueRest.json, "REST and MCP due payloads are identical");

  const miles = await client.mcpCall(tokens.a, "record_mileage", { asset_id: created.asset.id, reading: 100 });
  assert.equal(miles.reading.reading, 100);
  const gotMiles = await client.mcpCall(tokens.a, "get_mileage", { id: created.asset.id });
  assert.equal(gotMiles.latest.reading, 100);

  // Cross-tenant through MCP is the same 404-shaped error.
  const stolen = await client.mcpCall(tokens.b, "get_asset", { id: created.asset.id });
  assert.equal(stolen.error.code, "asset_not_found");
});

test("registry gating: maintenance routes and tools are hidden until enabled", async () => {
  const { client, tokens } = await setup(); // nobody has maintenance enabled
  const r = await client.req("GET", "/api/v1/maintenance/assets", { token: tokens.c });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "tool_not_enabled");
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.ok(!names.some((n) => MAINT_TOOLS.includes(n)), "no maintenance tools without enablement");
});

// ---------- idempotency ----------

test("idempotency: create replay returns the original, different payload is a 409", async () => {
  const { client, tokens, db } = await setupMaint();
  const body = { name: "Truck", type: "vehicle", idempotency_key: "asset-1" };
  const firstTry = await client.req("POST", "/api/v1/maintenance/assets", { token: tokens.a, body });
  assert.equal(firstTry.status, 201);
  assert.equal(firstTry.json.idempotent_replay, false);

  const replay = await client.req("POST", "/api/v1/maintenance/assets", { token: tokens.a, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.asset.id, firstTry.json.asset.id);
  const rows = await all(db, "SELECT * FROM maint_assets WHERE user_id = ?", 1);
  assert.equal(rows.length, 1, "replay created no duplicate row");

  const conflict = await client.req("POST", "/api/v1/maintenance/assets", {
    token: tokens.a, body: { ...body, name: "Other" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");

  // Tasks and records follow the same convention.
  const asset = firstTry.json.asset;
  const tBody = { asset_id: asset.id, title: "Oil", interval_value: 6, interval_unit: "month", idempotency_key: "task-1" };
  const t1 = await client.req("POST", "/api/v1/maintenance/tasks", { token: tokens.a, body: tBody });
  const t2 = await client.req("POST", "/api/v1/maintenance/tasks", { token: tokens.a, body: tBody });
  assert.equal(t1.status, 201);
  assert.equal(t2.status, 200);
  assert.equal(t2.json.task.id, t1.json.task.id);

  const rBody = { asset_id: asset.id, task_id: t1.json.task.id, title: "Oil", performed_at: "2026-12-01", idempotency_key: "rec-1" };
  const r1 = await client.req("POST", "/api/v1/maintenance/records", { token: tokens.a, body: rBody });
  const r2 = await client.req("POST", "/api/v1/maintenance/records", { token: tokens.a, body: rBody });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 200);
  assert.equal(r2.json.record.id, r1.json.record.id);
  const recRows = await all(db, "SELECT * FROM maint_records WHERE user_id = ?", 1);
  assert.equal(recRows.length, 1, "record replay did not duplicate or double-advance");
  const taskRow = await first(db, "SELECT * FROM maint_tasks WHERE id = ?", t1.json.task.id);
  assert.equal(taskRow.next_due, "2027-06-01");
});
