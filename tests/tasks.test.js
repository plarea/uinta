// Tasks module: CRUD, REST/MCP parity, tenant isolation, get_due
// bucketing, idempotency, soft deletes, and registry gating.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, testEnv } from "./helpers.js";
import { registry } from "../src/index.js";
import { addDays, denverDate } from "../src/core/time.js";
import { first } from "../src/core/db.js";

async function setupTasks() {
  const s = await setup({ withSessions: true });
  await registry.setEnabled(s.db, s.users.a.id, "tasks", true);
  await registry.setEnabled(s.db, s.users.b.id, "tasks", true);
  // C: nothing enabled.
  return s;
}

const TASK_TOOLS = ["create_list", "create_task", "delete_task", "get_due", "list_lists", "list_tasks", "update_task"];

// ---------- lists ----------

test("lists: first list_lists lazily creates exactly one Inbox", async () => {
  const { client, tokens } = await setupTasks();
  const r = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.equal(r.json.lists.length, 1);
  assert.equal(r.json.lists[0].name, "Inbox");
  const again = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(again.json.lists.length, 1, "no duplicate Inbox on repeat");
});

test("lists: create, rename, delete happy path (REST)", async () => {
  const { client, tokens } = await setupTasks();
  const created = await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "Groceries" } });
  assert.equal(created.status, 201);
  assert.equal(created.json.list.name, "Groceries");
  assert.equal(created.json.list.deleted_at, null);

  const renamed = await client.req("PATCH", `/api/v1/tasks/lists/${created.json.list.id}`, {
    token: tokens.a, body: { name: "Food" },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.list.name, "Food");

  const lists = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.deepEqual(lists.json.lists.map((l) => l.name), ["Inbox", "Food"]);

  const del = await client.req("DELETE", `/api/v1/tasks/lists/${created.json.list.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.ok(del.json.deleted.deleted_at);
  const after = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.deepEqual(after.json.lists.map((l) => l.name), ["Inbox"]);
});

test("lists: the last remaining list cannot be deleted", async () => {
  const { client, tokens } = await setupTasks();
  const lists = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  const inbox = lists.json.lists[0];
  const del = await client.req("DELETE", `/api/v1/tasks/lists/${inbox.id}`, { token: tokens.a });
  assert.equal(del.status, 400);
  assert.equal(del.json.error.code, "validation_error");
  const after = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(after.json.lists.length, 1);
});

test("lists: deleting a list soft-deletes its open items; done items stay readable by id", async () => {
  const { client, tokens, db, users } = await setupTasks();
  const list = (await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "Chores" } })).json.list;
  const open = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "open one", list_id: list.id } })).json.task;
  const done = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "done one", list_id: list.id } })).json.task;
  await client.req("PATCH", `/api/v1/tasks/${done.id}`, { token: tokens.a, body: { status: "done" } });

  const del = await client.req("DELETE", `/api/v1/tasks/lists/${list.id}`, { token: tokens.a });
  assert.equal(del.status, 200);

  // Open item: gone from queries, row soft-deleted.
  const remaining = await client.req("GET", `/api/v1/tasks?list_id=${list.id}`, { token: tokens.a });
  assert.deepEqual(remaining.json.tasks.map((t) => t.title), ["done one"]);
  const openRow = await first(db, "SELECT deleted_at FROM task_items WHERE id = ?", open.id);
  assert.ok(openRow.deleted_at, "open item row is soft-deleted");

  // Done item: row NOT deleted, still patchable by id (history).
  const doneRow = await first(db, "SELECT deleted_at FROM task_items WHERE id = ?", done.id);
  assert.equal(doneRow.deleted_at, null);
  const patch = await client.req("PATCH", `/api/v1/tasks/${done.id}`, { token: tokens.a, body: { title: "done one (edited)" } });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.task.title, "done one (edited)");
  assert.equal(users.a.id, 1); // sanity
});

// ---------- tasks CRUD ----------

test("tasks: create without list_id lands in the Inbox with defaults", async () => {
  const { client, tokens } = await setupTasks();
  const r = await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "Buy milk" } });
  assert.equal(r.status, 201);
  const t = r.json.task;
  assert.equal(t.title, "Buy milk");
  assert.equal(t.status, "open");
  assert.equal(t.priority, "normal");
  assert.equal(t.notes, null);
  assert.equal(t.due_date, null);
  assert.equal(t.completed_at, null);
  const lists = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(lists.json.lists.length, 1);
  assert.equal(lists.json.lists[0].name, "Inbox");
  assert.equal(t.list_id, lists.json.lists[0].id);
});

test("tasks: create with explicit fields, list, patch, complete, reopen, delete (REST)", async () => {
  const { client, tokens } = await setupTasks();
  const list = (await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "Work" } })).json.list;
  const created = await client.req("POST", "/api/v1/tasks", {
    token: tokens.a,
    body: { title: "Ship it", list_id: list.id, notes: "v1", due_date: "2026-12-20", priority: "high" },
  });
  assert.equal(created.status, 201);
  const t = created.json.task;
  assert.equal(t.list_id, list.id);
  assert.equal(t.due_date, "2026-12-20");
  assert.equal(t.priority, "high");
  assert.equal(t.notes, "v1");

  const patched = await client.req("PATCH", `/api/v1/tasks/${t.id}`, {
    token: tokens.a, body: { title: "Ship it v2", priority: "low", due_date: null },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.task.title, "Ship it v2");
  assert.equal(patched.json.task.priority, "low");
  assert.equal(patched.json.task.due_date, null);

  const completed = await client.req("PATCH", `/api/v1/tasks/${t.id}`, { token: tokens.a, body: { status: "done" } });
  assert.equal(completed.json.task.status, "done");
  assert.ok(completed.json.task.completed_at, "completed_at set on completion");

  const reopened = await client.req("PATCH", `/api/v1/tasks/${t.id}`, { token: tokens.a, body: { status: "open" } });
  assert.equal(reopened.json.task.status, "open");
  assert.equal(reopened.json.task.completed_at, null, "completed_at cleared on reopen");

  const del = await client.req("DELETE", `/api/v1/tasks/${t.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.ok(del.json.deleted.deleted_at);
  const listed = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.deepEqual(listed.json.tasks, []);
});

test("tasks: list filters (list_id, status, due_before, overdue) and position ordering", async () => {
  const { client, tokens } = await setupTasks();
  const today = denverDate();
  const mk = (body) => client.req("POST", "/api/v1/tasks", { token: tokens.a, body });
  const a = (await mk({ title: "a", due_date: addDays(today, -1) })).json.task;
  const b = (await mk({ title: "b", due_date: addDays(today, 2) })).json.task;
  const c = (await mk({ title: "c" })).json.task;
  await client.req("PATCH", `/api/v1/tasks/${c.id}`, { token: tokens.a, body: { status: "done" } });

  const all = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.deepEqual(all.json.tasks.map((t) => t.title), ["a", "b", "c"], "due-dated first by date, undated last");

  const open = await client.req("GET", "/api/v1/tasks?status=open", { token: tokens.a });
  assert.deepEqual(open.json.tasks.map((t) => t.title), ["a", "b"]);
  const done = await client.req("GET", "/api/v1/tasks?status=done", { token: tokens.a });
  assert.deepEqual(done.json.tasks.map((t) => t.title), ["c"]);

  const before = await client.req("GET", `/api/v1/tasks?due_before=${addDays(today, 2)}`, { token: tokens.a });
  assert.deepEqual(before.json.tasks.map((t) => t.title), ["a"], "due_before is exclusive");

  const overdue = await client.req("GET", "/api/v1/tasks?overdue=true", { token: tokens.a });
  assert.deepEqual(overdue.json.tasks.map((t) => t.title), ["a"]);

  const inList = await client.req("GET", `/api/v1/tasks?list_id=${a.list_id}`, { token: tokens.a });
  assert.equal(inList.json.tasks.length, 3);
  assert.ok(a.position < b.position && b.position < c.position, "positions increase within a list");
});

test("tasks: moving a task to another list lands it at the end of that list", async () => {
  const { client, tokens } = await setupTasks();
  const l2 = (await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "Later" } })).json.list;
  const existing = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "already there", list_id: l2.id } })).json.task;
  const moving = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "move me" } })).json.task;
  const moved = await client.req("PATCH", `/api/v1/tasks/${moving.id}`, { token: tokens.a, body: { list_id: l2.id } });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.task.list_id, l2.id);
  assert.ok(moved.json.task.position > existing.position);
});

test("tasks: validation errors are 400 validation_error", async () => {
  const { client, tokens } = await setupTasks();
  for (const body of [
    {},
    { title: "  " },
    { title: "x", priority: "urgent" },
    { title: "x", due_date: "2026-13-01" },
    { title: "x", due_date: "12/01/2026" },
    { title: "x", notes: 42 },
  ]) {
    const r = await client.req("POST", "/api/v1/tasks", { token: tokens.a, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, "validation_error");
  }
  const badList = await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "" } });
  assert.equal(badList.status, 400);
});

// ---------- MCP parity ----------

test("MCP parity: the same operations work over MCP tools", async () => {
  const { client, tokens } = await setupTasks();
  const list = await client.mcpCall(tokens.a, "create_list", { name: "Trips" });
  assert.equal(list.list.name, "Trips");

  const lists = await client.mcpCall(tokens.a, "list_lists", {});
  assert.deepEqual(lists.lists.map((l) => l.name), ["Inbox", "Trips"]);

  const today = denverDate();
  const task = await client.mcpCall(tokens.a, "create_task", {
    title: "Book flight", list_id: list.list.id, due_date: today, priority: "high",
  });
  assert.equal(task.task.title, "Book flight");
  assert.equal(task.task.list_id, list.list.id);

  const listed = await client.mcpCall(tokens.a, "list_tasks", { list_id: list.list.id });
  assert.deepEqual(listed.tasks.map((t) => t.title), ["Book flight"]);

  const updated = await client.mcpCall(tokens.a, "update_task", { id: task.task.id, status: "done" });
  assert.equal(updated.task.status, "done");
  assert.ok(updated.task.completed_at);

  const due = await client.mcpCall(tokens.a, "get_due", {});
  assert.deepEqual(due.today, [], "completed task is not due");
  assert.deepEqual(due.overdue, []);

  const deleted = await client.mcpCall(tokens.a, "delete_task", { id: task.task.id });
  assert.ok(deleted.deleted.deleted_at);
  const after = await client.mcpCall(tokens.a, "list_tasks", {});
  assert.deepEqual(after.tasks, []);
});

// ---------- get_due bucketing ----------

test("get_due: overdue / today / next_7_days bucketing against the Denver date (REST + MCP agree)", async () => {
  const { client, tokens } = await setupTasks();
  const today = denverDate();
  const mk = (title, due_date, done = false) => (async () => {
    const t = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title, due_date } })).json.task;
    if (done) await client.req("PATCH", `/api/v1/tasks/${t.id}`, { token: tokens.a, body: { status: "done" } });
    return t;
  })();
  await mk("past", addDays(today, -3));
  await mk("today", today);
  await mk("plus3", addDays(today, 3));
  await mk("plus7", addDays(today, 7));
  await mk("plus8", addDays(today, 8));
  await mk("no date", null);
  await mk("done past", addDays(today, -1), true);

  const r = await client.req("GET", "/api/v1/tasks/due", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.overdue.map((t) => t.title), ["past"]);
  assert.deepEqual(r.json.today.map((t) => t.title), ["today"]);
  assert.deepEqual(r.json.next_7_days.map((t) => t.title), ["plus3", "plus7"], "next 7 days is inclusive of day 7, exclusive of day 8");

  const m = await client.mcpCall(tokens.a, "get_due", {});
  assert.deepEqual(m, r.json, "MCP get_due returns the same payload as REST");
});

// ---------- idempotency ----------

test("idempotency: replayed create_task returns the original, no duplicate; changed payload is 409", async () => {
  const { client, tokens } = await setupTasks();
  const key = "33333333-3333-4333-8333-333333333333";
  const body = { title: "Once only", idempotency_key: key };
  const first = await client.req("POST", "/api/v1/tasks", { token: tokens.a, body });
  assert.equal(first.status, 201);
  assert.equal(first.json.idempotent_replay, false);
  const replay = await client.req("POST", "/api/v1/tasks", { token: tokens.a, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.task.id, first.json.task.id);
  const listed = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.equal(listed.json.tasks.length, 1, "replay did not duplicate the task");

  const conflict = await client.req("POST", "/api/v1/tasks", {
    token: tokens.a, body: { title: "Different", idempotency_key: key },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");

  // Same convention for list creation, and keys are per-user.
  const lkey = "44444444-4444-4444-8444-444444444444";
  const l1 = await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "Once", idempotency_key: lkey } });
  const l2 = await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "Once", idempotency_key: lkey } });
  assert.equal(l2.json.list.id, l1.json.list.id);
  const other = await client.req("POST", "/api/v1/tasks", { token: tokens.b, body });
  assert.equal(other.status, 201);
  assert.notEqual(other.json.task.id, first.json.task.id);
});

// ---------- soft deletes ----------

test("soft delete: deleted task disappears from lists but the row remains", async () => {
  const { client, tokens, db } = await setupTasks();
  const t = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "temp" } })).json.task;
  await client.req("DELETE", `/api/v1/tasks/${t.id}`, { token: tokens.a });
  const listed = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.deepEqual(listed.json.tasks, []);
  const row = await first(db, "SELECT * FROM task_items WHERE id = ?", t.id);
  assert.ok(row, "row still exists");
  assert.ok(row.deleted_at, "row is soft-deleted");
  const again = await client.req("DELETE", `/api/v1/tasks/${t.id}`, { token: tokens.a });
  assert.equal(again.status, 404, "deleting twice is a 404");
});

// ---------- tenant isolation ----------

test("isolation: B cannot read, patch, or delete A's lists or tasks (404)", async () => {
  const { client, tokens } = await setupTasks();
  const list = (await client.req("POST", "/api/v1/tasks/lists", { token: tokens.a, body: { name: "A only" } })).json.list;
  const task = (await client.req("POST", "/api/v1/tasks", { token: tokens.a, body: { title: "A task", list_id: list.id } })).json.task;

  // B's own views are empty of A's data.
  const bLists = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.b });
  assert.ok(bLists.json.lists.every((l) => l.id !== list.id));
  const bTasks = await client.req("GET", `/api/v1/tasks?list_id=${list.id}`, { token: tokens.b });
  assert.deepEqual(bTasks.json.tasks, []);
  const bDue = await client.req("GET", "/api/v1/tasks/due", { token: tokens.b });
  assert.deepEqual(bDue.json, { overdue: [], today: [], next_7_days: [] });

  // Direct access by id: 404 across the board.
  for (const [method, path, body] of [
    ["PATCH", `/api/v1/tasks/lists/${list.id}`, { name: "hijack" }],
    ["DELETE", `/api/v1/tasks/lists/${list.id}`, undefined],
    ["PATCH", `/api/v1/tasks/${task.id}`, { status: "done" }],
    ["DELETE", `/api/v1/tasks/${task.id}`, undefined],
    ["POST", "/api/v1/tasks", { title: "into A list", list_id: list.id }],
  ]) {
    const r = await client.req(method, path, { token: tokens.b, body });
    assert.equal(r.status, 404, `${method} ${path} as B`);
  }

  // A's data is untouched.
  const aTask = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.equal(aTask.json.tasks.length, 1);
  assert.equal(aTask.json.tasks[0].status, "open");

  // MCP is scoped the same way.
  const mcpPatch = await client.mcp(tokens.b, "tools/call", { name: "update_task", arguments: { id: task.id, status: "done" } });
  assert.equal(mcpPatch.json.result.isError, true);
  assert.equal(mcpPatch.json.result.structuredContent.error.code, "task_not_found");
});

// ---------- registry gating ----------

test("registry: tasks tools and routes appear only when the module is enabled", async () => {
  const { client, tokens, sessions } = await setupTasks();
  // C has nothing enabled: no tools, routes blocked.
  assert.deepEqual(await client.mcpList(tokens.c), []);
  const blocked = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.c });
  assert.equal(blocked.status, 404);
  assert.equal(blocked.json.error.code, "tool_not_enabled");

  // Enable tasks for C: exactly the 7 tasks tools appear, routes open.
  await client.req("PATCH", "/api/v1/modules", { session: sessions.c, body: { key: "tasks", enabled: true } });
  assert.deepEqual((await client.mcpList(tokens.c)).map((t) => t.name).sort(), [...TASK_TOOLS].sort());
  const open = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.c });
  assert.equal(open.status, 200);

  // A (calories + tasks) sees both modules' tools.
  const aNames = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.equal(aNames.length, 17);
  for (const name of TASK_TOOLS) assert.ok(aNames.includes(name), `A sees ${name}`);
});

test("A6 (#59): a module create is atomic — an injected mid-batch failure writes neither row", async () => {
  const { createLocalDb, applyMigrations } = await import("../src/local/d1-adapter.js");
  const { createUser, issueToken } = await import("../src/core/auth.js");
  const { createApp, registry } = await import("../src/index.js");
  const { all } = await import("../src/core/db.js");
  const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  const user = await createUser(db, { name: "Atomic" });
  await registry.setEnabled(db, user.id, "tasks", true);
  const token = await issueToken(db, user.id, "test");
  // Wrap the db so every batch gains a failing final statement.
  const failingDb = {
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => db.exec(sql),
    batch: (statements) => db.batch([
      ...statements,
      db.prepare("INSERT INTO table_that_does_not_exist (id) VALUES (1)").bind(),
    ]),
  };
  const app = createApp({ db: failingDb, env: testEnv() });
  const res = await app.handle(new Request("http://test/api/v1/tasks/lists", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Doomed list", idempotency_key: "atomic-1" }),
  }));
  assert.equal(res.status, 500);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM task_lists WHERE user_id = ?", user.id))[0].n, 0,
    "the list insert rolled back with the batch");
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM task_idempotency WHERE user_id = ?", user.id))[0].n, 0,
    "no idempotency record survived either");
});
