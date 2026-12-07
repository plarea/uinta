// The scripted scenario behind docs/contracts.md's tasks,
// maintenance and notes examples (issue #104). tests/contracts-docs.test.js runs
// it and checks every documented example against the real request and
// response it produced, so the examples cannot drift from the code.
//
// Each step records { method, path, request, status, response } under a
// name the doc references as `<!-- example: <name>.request|response -->`.

import { registry } from "../src/index.js";
import { first, run } from "../src/core/db.js";
import { addDays, denverDate } from "../src/core/time.js";

export async function runContractScenario({ app, db, user, token }) {
  await registry.setEnabled(db, user.id, "tasks", true);
  await registry.setEnabled(db, user.id, "maintenance", true);
  const out = {};

  async function call(name, method, path, body) {
    const headers = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.handle(new Request(`http://test${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text();
    out[name] = {
      method, path, request: body ?? null, status: res.status, response: text ? JSON.parse(text) : null,
    };
    return out[name].response;
  }

  // ---- core ----
  await call("core/tools", "GET", "/api/v1/tools");
  await call("core/modules", "GET", "/api/v1/modules");

  // ---- tasks ----
  const list = (await call("tasks/create_list", "POST", "/api/v1/tasks/lists", { name: "Errands" })).list;
  await call("tasks/list_lists", "GET", "/api/v1/tasks/lists");
  // Idempotency: the same key and payload replays (200); a different payload is a 409.
  await call("tasks/_idem_first", "POST", "/api/v1/tasks/lists", { idempotency_key: "9f1c6a52-3d0b-4c3e-8a39-6c1d0f7a2b44", name: "Garage" });
  await call("tasks/replay", "POST", "/api/v1/tasks/lists", { idempotency_key: "9f1c6a52-3d0b-4c3e-8a39-6c1d0f7a2b44", name: "Garage" });
  await call("tasks/error_idempotency_conflict", "POST", "/api/v1/tasks/lists", { idempotency_key: "9f1c6a52-3d0b-4c3e-8a39-6c1d0f7a2b44", name: "Attic" });
  await call("tasks/rename_list", "PATCH", `/api/v1/tasks/lists/${list.id}`, { name: "Errands and chores" });
  const task = (await call("tasks/create_task", "POST", "/api/v1/tasks", {
    list_id: list.id, title: "Renew registration", notes: "Bring proof of insurance",
    due_date: "2099-01-15", priority: "high",
  })).task;
  await call("tasks/list_tasks", "GET", `/api/v1/tasks?list_id=${list.id}&status=open&limit=50`);
  await call("tasks/update_task", "PATCH", `/api/v1/tasks/${task.id}`, { status: "done" });
  // One task in each due bucket, so the example shows every list populated.
  const today = denverDate();
  for (const [title, due] of [["Pay water bill", today], ["Mail package", addDays(today, 3)], ["File old form", "2000-01-01"]]) {
    await call("tasks/_due_setup", "POST", "/api/v1/tasks", { title, due_date: due });
  }
  await call("tasks/get_due", "GET", "/api/v1/tasks/due");
  await call("tasks/delete_task", "DELETE", `/api/v1/tasks/${task.id}`);
  await call("tasks/delete_list", "DELETE", `/api/v1/tasks/lists/${list.id}`);
  await call("tasks/error_not_found", "PATCH", `/api/v1/tasks/${task.id}`, { status: "open" });
  await call("tasks/error_validation", "POST", "/api/v1/tasks", { title: "" });

  // ---- maintenance ----
  const asset = (await call("maintenance/create_asset", "POST", "/api/v1/maintenance/assets", {
    name: "Subaru Outback", type: "vehicle", details: "2019, VIN ending 4821",
  })).asset;
  await call("maintenance/list_assets", "GET", "/api/v1/maintenance/assets?limit=50");
  await call("maintenance/get_asset", "GET", `/api/v1/maintenance/assets/${asset.id}`);
  await call("maintenance/update_asset", "PATCH", `/api/v1/maintenance/assets/${asset.id}`, { details: "2019, 62k miles" });
  const mtask = (await call("maintenance/create_maintenance_task", "POST", "/api/v1/maintenance/tasks", {
    asset_id: asset.id, title: "Oil change", interval_value: 6, interval_unit: "month",
    last_completed_date: "2098-06-01",
  })).task;
  await call("maintenance/update_maintenance_task", "PATCH", `/api/v1/maintenance/tasks/${mtask.id}`, { next_due: "2098-12-15" });
  await call("maintenance/record_maintenance", "POST", "/api/v1/maintenance/records", {
    asset_id: asset.id, task_id: mtask.id, title: "Oil change", performed_at: "2098-12-10",
    cost_cents: 8995, notes: "Synthetic 0W-20",
  });
  await call("maintenance/get_asset_maintenance", "GET", `/api/v1/maintenance/assets/${asset.id}/maintenance?limit=50`);
  for (const [title, due] of [["Rotate tires", "2000-01-01"], ["Replace wipers", addDays(today, 10)]]) {
    await call("maintenance/_due_setup", "POST", "/api/v1/maintenance/tasks", {
      asset_id: asset.id, title, interval_value: 1, interval_unit: "year", first_due_date: due,
    });
  }
  await call("maintenance/get_due_maintenance", "GET", "/api/v1/maintenance/due");
  await call("maintenance/record_mileage", "POST", "/api/v1/maintenance/mileage", {
    asset_id: asset.id, reading: 62000, recorded_on: "2098-12-10",
  });
  await call("maintenance/get_mileage", "GET", `/api/v1/maintenance/assets/${asset.id}/mileage`);
  await call("maintenance/error_mileage_backwards", "POST", "/api/v1/maintenance/mileage", { asset_id: asset.id, reading: 100 });
  await call("maintenance/delete_maintenance_task", "DELETE", `/api/v1/maintenance/tasks/${mtask.id}`);
  await call("maintenance/delete_asset", "DELETE", `/api/v1/maintenance/assets/${asset.id}`);
  await call("maintenance/error_not_found", "GET", `/api/v1/maintenance/assets/${asset.id}`);

  // ---- notes ----
  // Notes ships behind the module:notes flag (migration 0021, default
  // OFF), so grant it to the scenario user the way an owner's user
  // target in /admin would. This runs after the core catalogue calls
  // above, whose exact examples show notes disabled.
  await registry.setEnabled(db, user.id, "notes", true);
  const notesFlag = await first(db, "SELECT id FROM core_flags WHERE key = 'module:notes'");
  await run(
    db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (?, 'user', ?, NULL, NULL, 1, ?)`,
    notesFlag.id, user.id, new Date().toISOString(),
  );
  const note = (await call("notes/create_note", "POST", "/api/v1/notes", {
    title: "Garden plan", body: "Tomatoes on the south fence; peppers in the raised bed.",
    tags: ["garden", " home ", "garden"],
  })).note;
  // Idempotency: the same key and payload replays (200); a different payload is a 409.
  await call("notes/_idem_first", "POST", "/api/v1/notes", {
    idempotency_key: "7b2f9d41-5c1a-4e8b-b3d2-2a6f0c9e5d17", title: "Garden tools",
    body: "Sharpen the mower blade.", tags: ["garden", "tools"],
  });
  await call("notes/replay", "POST", "/api/v1/notes", {
    idempotency_key: "7b2f9d41-5c1a-4e8b-b3d2-2a6f0c9e5d17", title: "Garden tools",
    body: "Sharpen the mower blade.", tags: ["garden", "tools"],
  });
  await call("notes/error_idempotency_conflict", "POST", "/api/v1/notes", {
    idempotency_key: "7b2f9d41-5c1a-4e8b-b3d2-2a6f0c9e5d17", title: "Tool shed",
  });
  await call("notes/list_notes", "GET", "/api/v1/notes?limit=50");
  await call("notes/search_notes", "GET", "/api/v1/notes?q=garden&limit=50");
  await call("notes/get_note", "GET", `/api/v1/notes/${note.id}`);
  await call("notes/update_note", "PATCH", `/api/v1/notes/${note.id}`, {
    body: "Tomatoes on the south fence; add basil by the peppers.",
  });
  await call("notes/delete_note", "DELETE", `/api/v1/notes/${note.id}`);
  await call("notes/error_not_found", "GET", `/api/v1/notes/${note.id}`);
  return out;
}
