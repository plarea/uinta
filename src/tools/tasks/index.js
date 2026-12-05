// Tasks module: to-do lists and tasks (uinta issue #12).
// Follows the calories module's patterns exactly: every query scoped by
// user_id with cross-tenant access returning 404, soft deletes via
// deleted_at, the shared idempotency convention on creates, and REST/MCP
// parity over one set of operations.

import { all, batch, first, run } from "../../core/db.js";
import { badRequest, notFound, HttpError } from "../../core/errors.js";
import { sha256Hex } from "../../core/auth.js";
import { addDays, denverDate } from "../../core/time.js";
import { validateArgs } from "../../core/validate.js";

const PRIORITIES = ["low", "normal", "high"];
const STATUSES = ["open", "done"];
const DEFAULT_LIST_NAME = "Inbox";

// Argument validation lives in the shared kernel (core/validate.js,
// #82): MCP calls are checked against the schemas below in app.js,
// and the REST wrappers at the bottom run the same schemas over the
// arguments they build. Handlers therefore receive arguments that are
// already type/length/enum/date checked and only apply defaults and
// semantic rules.

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

// ---------- row shaping ----------

function listFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

function taskFromRow(r) {
  return {
    id: r.id,
    list_id: r.list_id,
    title: r.title,
    notes: r.notes,
    due_date: r.due_date,
    priority: r.priority,
    status: r.status,
    completed_at: r.completed_at,
    position: r.position,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

// ---------- lists ----------

async function getListRow(db, userId, listId) {
  const row = await first(
    db,
    "SELECT * FROM task_lists WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    listId, userId,
  );
  // Another user's list is indistinguishable from a missing one: 404.
  if (!row) throw notFound("list_not_found", "list not found");
  return row;
}

// The default list is the Inbox, identified by name. It is created lazily
// the first time a task is created without a list_id, and by list_lists
// if none exists. (Consequence: if a user renames
// their Inbox, a fresh Inbox appears on the next list_lists; the renamed
// list keeps its tasks and stays fully usable.)
async function ensureInbox(db, userId) {
  const existing = await first(
    db,
    `SELECT * FROM task_lists WHERE user_id = ? AND name = ? AND deleted_at IS NULL
      ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    userId, DEFAULT_LIST_NAME,
  );
  if (existing) return existing;
  const now = new Date().toISOString();
  const list = {
    id: crypto.randomUUID(),
    name: DEFAULT_LIST_NAME,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  await run(
    db,
    "INSERT INTO task_lists (id, user_id, name, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)",
    list.id, userId, list.name, list.created_at, list.updated_at,
  );
  return { ...list, user_id: userId };
}

async function nextPosition(db, userId, listId) {
  const row = await first(
    db,
    "SELECT COALESCE(MAX(position), 0) + 1 AS pos FROM task_items WHERE user_id = ? AND list_id = ? AND deleted_at IS NULL",
    userId, listId,
  );
  return row.pos;
}

// ---------- idempotency (same convention as calories) ----------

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
    "SELECT * FROM task_idempotency WHERE user_id = ? AND operation = ? AND idem_key = ?",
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
    `INSERT INTO task_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(userId, operation, key, hash, status, JSON.stringify(body), new Date().toISOString());
}

// Commit a module write and its idempotency record atomically (A6).
async function commitWrite(db, statements) {
  await batch(db, statements.filter(Boolean));
}

// ---------- operations (shared by REST and MCP) ----------

async function createList(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idemLookup(db, user.id, "create_list", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const name = args.name;
  const now = new Date().toISOString();
  const list = { id: crypto.randomUUID(), name, created_at: now, updated_at: now, deleted_at: null };
  const body = { list, idempotent_replay: false };
  await commitWrite(db, [
    db.prepare(
      "INSERT INTO task_lists (id, user_id, name, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)",
    ).bind(list.id, user.id, list.name, list.created_at, list.updated_at),
    idemStatement(db, user.id, "create_list", args.idempotency_key, idem?.hash, 201, body),
  ]);
  return { status: 201, body };
}

async function listLists(ctx) {
  const { db, user } = ctx;
  await ensureInbox(db, user.id);
  const rows = await all(
    db,
    `SELECT * FROM task_lists WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY (name = ?) DESC, created_at ASC, rowid ASC`,
    user.id, DEFAULT_LIST_NAME,
  );
  return { status: 200, body: { lists: rows.map(listFromRow) } };
}

async function renameList(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getListRow(db, user.id, args.list_id);
  const name = args.name;
  const now = new Date().toISOString();
  await run(db, "UPDATE task_lists SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    name, now, row.id, user.id);
  return { status: 200, body: { list: listFromRow({ ...row, name, updated_at: now }) } };
}

async function deleteList(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getListRow(db, user.id, args.list_id);
  const countRow = await first(
    db,
    "SELECT COUNT(*) AS n FROM task_lists WHERE user_id = ? AND deleted_at IS NULL",
    user.id,
  );
  // Spec rule: the Inbox may be deleted only when it is not the last
  // remaining list.
  if (row.name === DEFAULT_LIST_NAME && countRow.n <= 1) {
    throw badRequest("cannot delete the last remaining list");
  }
  const now = new Date().toISOString();
  // The list and its open items are soft-deleted together, atomically
  // (A6, #59). Done items keep deleted_at NULL: they stay readable
  // (and patchable) by id as history.
  await batch(db, [
    db.prepare("UPDATE task_lists SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, now, row.id, user.id),
    db.prepare(
      `UPDATE task_items SET deleted_at = ?, updated_at = ?
        WHERE list_id = ? AND user_id = ? AND status = 'open' AND deleted_at IS NULL`,
    ).bind(now, now, row.id, user.id),
  ]);
  return { status: 200, body: { deleted: listFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

async function createTask(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idemLookup(db, user.id, "create_task", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const title = args.title;
  const notes = args.notes ?? null;
  const dueDate = args.due_date ?? null;
  const priority = args.priority ?? "normal";

  let list;
  if (args.list_id !== undefined && args.list_id !== null) {
    list = await getListRow(db, user.id, args.list_id);
  } else {
    list = await ensureInbox(db, user.id);
  }

  const now = new Date().toISOString();
  const task = {
    id: crypto.randomUUID(),
    list_id: list.id,
    title,
    notes,
    due_date: dueDate,
    priority,
    status: "open",
    completed_at: null,
    position: await nextPosition(db, user.id, list.id),
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { task, idempotent_replay: false };
  await commitWrite(db, [
    db.prepare(
      `INSERT INTO task_items (id, user_id, list_id, title, notes, due_date, priority, status,
         completed_at, position, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?, NULL)`,
    ).bind(task.id, user.id, task.list_id, task.title, task.notes, task.due_date,
      task.priority, task.position, task.created_at, task.updated_at),
    idemStatement(db, user.id, "create_task", args.idempotency_key, idem?.hash, 201, body),
  ]);
  return { status: 201, body };
}

async function getTaskRow(db, userId, taskId) {
  const row = await first(
    db,
    "SELECT * FROM task_items WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    taskId, userId,
  );
  // Another user's task is indistinguishable from a missing one: 404.
  if (!row) throw notFound("task_not_found", "task not found");
  return row;
}

async function listTasks(ctx, args = {}) {
  const { db, user } = ctx;
  const status = args.status;
  const dueBefore = args.due_before;
  const overdueOnly = args.overdue === true;

  const clauses = ["user_id = ?", "deleted_at IS NULL"];
  const binds = [user.id];
  if (args.list_id !== undefined && args.list_id !== null) {
    clauses.push("list_id = ?");
    binds.push(args.list_id);
  }
  if (status !== undefined) {
    clauses.push("status = ?");
    binds.push(status);
  }
  if (dueBefore !== undefined) {
    clauses.push("due_date IS NOT NULL AND due_date < ?");
    binds.push(dueBefore);
  }
  if (overdueOnly) {
    clauses.push("status = 'open' AND due_date IS NOT NULL AND due_date < ?");
    binds.push(denverDate());
  }
  const rows = await all(
    db,
    `SELECT * FROM task_items WHERE ${clauses.join(" AND ")}
      ORDER BY (due_date IS NULL), due_date ASC, position ASC, created_at ASC`,
    ...binds,
  );
  return { status: 200, body: { tasks: rows.map(taskFromRow) } };
}

async function updateTask(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getTaskRow(db, user.id, args.id);

  const next = {
    title: row.title,
    notes: row.notes,
    due_date: row.due_date,
    priority: row.priority,
    status: row.status,
    completed_at: row.completed_at,
    list_id: row.list_id,
    position: row.position,
  };
  if (has(args, "title")) next.title = args.title;
  if (has(args, "notes")) next.notes = args.notes;
  if (has(args, "due_date")) next.due_date = args.due_date;
  if (has(args, "priority")) next.priority = args.priority;
  if (has(args, "status")) {
    next.status = args.status;
    if (next.status === "done" && row.status !== "done") {
      next.completed_at = new Date().toISOString();
    } else if (next.status === "open") {
      next.completed_at = null;
    }
  }
  if (has(args, "list_id") && args.list_id !== row.list_id) {
    // Moving to another list: the target must be the user's own live list
    // (404 otherwise), and the task lands at the end of it.
    const target = await getListRow(db, user.id, args.list_id);
    next.list_id = target.id;
    next.position = await nextPosition(db, user.id, target.id);
  }

  const now = new Date().toISOString();
  await run(
    db,
    `UPDATE task_items SET title = ?, notes = ?, due_date = ?, priority = ?, status = ?,
       completed_at = ?, list_id = ?, position = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    next.title, next.notes, next.due_date, next.priority, next.status,
    next.completed_at, next.list_id, next.position, now, row.id, user.id,
  );
  return { status: 200, body: { task: taskFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteTask(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getTaskRow(db, user.id, args.id);
  const now = new Date().toISOString();
  await run(db, "UPDATE task_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    now, now, row.id, user.id);
  return { status: 200, body: { deleted: taskFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

async function getDue(ctx) {
  const { db, user } = ctx;
  const today = denverDate();
  const weekEnd = addDays(today, 7);
  const base = "user_id = ? AND status = 'open' AND deleted_at IS NULL AND due_date IS NOT NULL";
  const order = "ORDER BY due_date ASC, position ASC, created_at ASC";
  const overdue = await all(db, `SELECT * FROM task_items WHERE ${base} AND due_date < ? ${order}`, user.id, today);
  const dueToday = await all(db, `SELECT * FROM task_items WHERE ${base} AND due_date = ? ${order}`, user.id, today);
  const next7 = await all(
    db,
    `SELECT * FROM task_items WHERE ${base} AND due_date > ? AND due_date <= ? ${order}`,
    user.id, today, weekEnd,
  );
  return {
    status: 200,
    body: {
      overdue: overdue.map(taskFromRow),
      today: dueToday.map(taskFromRow),
      next_7_days: next7.map(taskFromRow),
    },
  };
}

// ---------- MCP tool definitions (terse on purpose: token-minimal) ----------

const TOOLS = [
  {
    def: {
      name: "create_list",
      description: "Create a task list.",
      inputSchema: {
        type: "object",
        properties: { idempotency_key: { type: "string", maxLength: 128 }, name: { type: "string", minLength: 1, maxLength: 200 } },
        required: ["name"],
      },
    },
    handler: createList,
  },
  {
    def: { name: "list_lists", description: "List task lists. Creates the default Inbox on first use.", inputSchema: { type: "object", properties: {} } },
    handler: listLists,
  },
  {
    def: {
      name: "create_task",
      description: "Create a task. Without list_id it goes to the default list (Inbox).",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          list_id: { type: ["string", "null"], maxLength: 128 },
          notes: { type: ["string", "null"], maxLength: 5000 },
          due_date: { type: ["string", "null"], format: "date" },
          priority: { type: "string", enum: PRIORITIES },
        },
        required: ["title"],
      },
    },
    handler: createTask,
  },
  {
    def: {
      name: "list_tasks",
      description: "List tasks. Filters: list_id, status, due_before (exclusive), overdue (open and past due).",
      inputSchema: {
        type: "object",
        properties: {
          list_id: { type: "string", maxLength: 128 },
          status: { type: "string", enum: STATUSES },
          due_before: { type: "string", format: "date" },
          overdue: { type: "boolean" },
        },
      },
    },
    handler: listTasks,
  },
  {
    def: {
      name: "update_task",
      description: "Partially update a task. status done completes it, open reopens it. Null clears notes/due_date.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          notes: { type: ["string", "null"], maxLength: 5000 },
          due_date: { type: ["string", "null"], format: "date" },
          priority: { type: "string", enum: PRIORITIES },
          status: { type: "string", enum: STATUSES },
          list_id: { type: "string", maxLength: 128 },
        },
        required: ["id"],
      },
    },
    handler: updateTask,
  },
  {
    def: { name: "delete_task", description: "Soft-delete a task by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: deleteTask,
  },
  {
    def: { name: "get_due", description: "Open tasks bucketed: overdue, due today, due in the next 7 days (America/Denver).", inputSchema: { type: "object", properties: {} } },
    handler: getDue,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

// Every wrapper validates the arguments it builds against the same
// schema the MCP surface enforces (#82), so REST and MCP reject
// identically. rename_list / delete_list are REST-only operations and
// carry their own schemas here.
const S = (name) => TOOLS.find((t) => t.def.name === name).def.inputSchema;
const RENAME_LIST_SCHEMA = {
  type: "object",
  properties: { list_id: { type: "string", maxLength: 128 }, name: { type: "string", minLength: 1, maxLength: 200 } },
  required: ["list_id", "name"],
};
const DELETE_LIST_SCHEMA = {
  type: "object",
  properties: { list_id: { type: "string", maxLength: 128 } },
  required: ["list_id"],
};

const ROUTES = [
  { method: "GET", pattern: /^\/api\/v1\/tasks\/lists$/, run: (ctx) => listLists(ctx) },
  { method: "POST", pattern: /^\/api\/v1\/tasks\/lists$/, run: (ctx, m, body) => createList(ctx, validateArgs(S("create_list"), body ?? {})) },
  { method: "PATCH", pattern: /^\/api\/v1\/tasks\/lists\/([^/]+)$/, run: (ctx, m, body) => renameList(ctx, validateArgs(RENAME_LIST_SCHEMA, { ...(body ?? {}), list_id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/tasks\/lists\/([^/]+)$/, run: (ctx, m) => deleteList(ctx, validateArgs(DELETE_LIST_SCHEMA, { list_id: decodeURIComponent(m[1]) })) },
  { method: "GET", pattern: /^\/api\/v1\/tasks\/due$/, run: (ctx) => getDue(ctx) },
  {
    method: "GET", pattern: /^\/api\/v1\/tasks$/,
    run: (ctx, m, body, url) => listTasks(ctx, validateArgs(S("list_tasks"), {
      list_id: url.searchParams.get("list_id") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      due_before: url.searchParams.get("due_before") ?? undefined,
      overdue: url.searchParams.get("overdue") === "true" ? true : undefined,
    })),
  },
  { method: "POST", pattern: /^\/api\/v1\/tasks$/, run: (ctx, m, body) => createTask(ctx, validateArgs(S("create_task"), body ?? {})) },
  { method: "PATCH", pattern: /^\/api\/v1\/tasks\/([^/]+)$/, run: (ctx, m, body) => updateTask(ctx, validateArgs(S("update_task"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/tasks\/([^/]+)$/, run: (ctx, m) => deleteTask(ctx, validateArgs(S("delete_task"), { id: decodeURIComponent(m[1]) })) },
];

export const tasksModule = {
  key: "tasks",
  name: "Tasks",
  description: "To-do lists and task tracking.",
  implemented: true,
  // User-data tables this module owns (A5, #58), CHILD-FIRST:
  // task_items reference task_lists and foreign keys are enforced.
  userTables: ["task_items", "task_lists", "task_idempotency"],
  mcpTools: TOOLS,
  routes: ROUTES,
};
