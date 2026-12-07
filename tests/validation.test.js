// Shared validation kernel (#82) and body/field size limits (#50):
// - MCP tools/call enforces each tool's declared inputSchema before
//   the handler runs (JSON-RPC -32602 invalid params).
// - REST wrappers run the SAME schema over the arguments they build,
//   so a violation is rejected identically on both surfaces
//   (400 validation_error with the same message).
// - readJson caps bodies at 64 KB: the content-length fast path and
//   the streamed-read path both reject with 413 payload_too_large.
// - maxLength on the free-text fields named in #50 is enforced.

import { test } from "node:test";
import assert from "node:assert/strict";

import { setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { MAX_BODY_BYTES } from "../src/app.js";

async function setupAll() {
  const s = await setup();
  await registry.setEnabled(s.db, s.users.a.id, "tasks", true);
  await registry.setEnabled(s.db, s.users.a.id, "maintenance", true);
  return s;
}

// One violation, both surfaces: REST must answer 400 validation_error
// and MCP a JSON-RPC -32602, with the SAME message.
async function assertParity(client, token, { rest, mcpName, mcpArgs, message }) {
  const r = await client.req(rest.method, rest.path, { token, body: rest.body });
  assert.equal(r.status, 400, `REST ${rest.method} ${rest.path}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.error.code, "validation_error");
  assert.equal(r.json.error.message, message);

  const m = await client.mcp(token, "tools/call", { name: mcpName, arguments: mcpArgs });
  assert.equal(m.json.error?.code, -32602, `MCP ${mcpName}: ${JSON.stringify(m.json)}`);
  assert.equal(m.json.error.message, message);
}

test("parity: tasks violations reject identically on REST and MCP", async () => {
  const { client, tokens } = await setupAll();
  const post = (body) => ({ method: "POST", path: "/api/v1/tasks", body });

  await assertParity(client, tokens.a, {
    rest: post({}), mcpName: "create_task", mcpArgs: {},
    message: "title is required",
  });
  await assertParity(client, tokens.a, {
    rest: post({ title: 42 }), mcpName: "create_task", mcpArgs: { title: 42 },
    message: "title must be a string",
  });
  await assertParity(client, tokens.a, {
    rest: post({ title: "x", bogus: 1 }), mcpName: "create_task", mcpArgs: { title: "x", bogus: 1 },
    message: "unknown argument: bogus",
  });
  await assertParity(client, tokens.a, {
    rest: post({ title: "x", priority: "urgent" }), mcpName: "create_task", mcpArgs: { title: "x", priority: "urgent" },
    message: "priority must be one of low|normal|high",
  });
  await assertParity(client, tokens.a, {
    rest: post({ title: "x", due_date: "2026-13-40" }), mcpName: "create_task", mcpArgs: { title: "x", due_date: "2026-13-40" },
    message: "due_date must be a YYYY-MM-DD date",
  });
  await assertParity(client, tokens.a, {
    rest: post({ title: "x".repeat(201) }), mcpName: "create_task", mcpArgs: { title: "x".repeat(201) },
    message: "title must be at most 200 characters",
  });
  await assertParity(client, tokens.a, {
    rest: post({ title: "   " }), mcpName: "create_task", mcpArgs: { title: "   " },
    message: "title must be non-empty",
  });

  // None of the rejected calls created anything.
  const list = await client.mcpCall(tokens.a, "list_tasks", {});
  assert.equal(list.tasks.length, 0);
});

test("parity: calories violations reject identically on REST and MCP", async () => {
  const { client, tokens } = await setupAll();
  const good = {
    meal: "lunch", description: "Salad", quantity: 1, serving_label: "1 bowl",
    nutrition: { kcal: 300, protein_g: 10, carbs_g: 20, fat_g: 15 }, source: "manual",
  };
  const post = (body) => ({ method: "POST", path: "/api/v1/entries", body });

  await assertParity(client, tokens.a, {
    rest: post({ ...good, quantity: "1" }), mcpName: "log_entry", mcpArgs: { ...good, quantity: "1" },
    message: "quantity must be a number",
  });
  await assertParity(client, tokens.a, {
    rest: post({ ...good, nutrition: { ...good.nutrition, kcal: -1 } }),
    mcpName: "log_entry", mcpArgs: { ...good, nutrition: { ...good.nutrition, kcal: -1 } },
    message: "nutrition.kcal must be >= 0",
  });
  await assertParity(client, tokens.a, {
    rest: post({ ...good, nutrition: { ...good.nutrition, protein_g: 10.25 } }),
    mcpName: "log_entry", mcpArgs: { ...good, nutrition: { ...good.nutrition, protein_g: 10.25 } },
    message: "nutrition.protein_g must be a number with max 1 decimal place",
  });
  await assertParity(client, tokens.a, {
    rest: post({ ...good, description: "x".repeat(501) }),
    mcpName: "log_entry", mcpArgs: { ...good, description: "x".repeat(501) },
    message: "description must be at most 500 characters",
  });
  await assertParity(client, tokens.a, {
    rest: post({ ...good, serving_label: "x".repeat(201) }),
    mcpName: "log_entry", mcpArgs: { ...good, serving_label: "x".repeat(201) },
    message: "serving_label must be at most 200 characters",
  });

  const today = await client.mcpCall(tokens.a, "get_today", {});
  assert.equal(today.day.entry_count, 0);
});

test("parity: maintenance violations reject identically on REST and MCP", async () => {
  const { client, tokens } = await setupAll();

  await assertParity(client, tokens.a, {
    rest: { method: "POST", path: "/api/v1/maintenance/assets", body: { name: "" } },
    mcpName: "create_asset", mcpArgs: { name: "" },
    message: "name must be non-empty",
  });
  await assertParity(client, tokens.a, {
    rest: { method: "POST", path: "/api/v1/maintenance/assets", body: { name: "x".repeat(201) } },
    mcpName: "create_asset", mcpArgs: { name: "x".repeat(201) },
    message: "name must be at most 200 characters",
  });
  await assertParity(client, tokens.a, {
    rest: {
      method: "POST", path: "/api/v1/maintenance/tasks",
      body: { asset_id: "a1", title: "Oil", interval_value: 0, interval_unit: "month" },
    },
    mcpName: "create_maintenance_task",
    mcpArgs: { asset_id: "a1", title: "Oil", interval_value: 0, interval_unit: "month" },
    message: "interval_value must be >= 1",
  });
  await assertParity(client, tokens.a, {
    rest: {
      method: "POST", path: "/api/v1/maintenance/tasks",
      body: { asset_id: "a1", title: "Oil", interval_value: 6, interval_unit: "fortnight" },
    },
    mcpName: "create_maintenance_task",
    mcpArgs: { asset_id: "a1", title: "Oil", interval_value: 6, interval_unit: "fortnight" },
    message: "interval_unit must be one of day|week|month|year|null",
  });
  await assertParity(client, tokens.a, {
    rest: {
      method: "POST", path: "/api/v1/maintenance/mileage",
      body: { asset_id: "a1", reading: -1 },
    },
    mcpName: "record_mileage", mcpArgs: { asset_id: "a1", reading: -1 },
    message: "reading must be >= 0",
  });
  await assertParity(client, tokens.a, {
    rest: {
      method: "POST", path: "/api/v1/maintenance/records",
      body: { asset_id: "a1", title: "Oil change", performed_at: "2026-01-01", notes: "x".repeat(5001) },
    },
    mcpName: "record_maintenance",
    mcpArgs: { asset_id: "a1", title: "Oil change", performed_at: "2026-01-01", notes: "x".repeat(5001) },
    message: "notes must be at most 5000 characters",
  });
});

test("maxLength boundaries: exactly at the cap passes, one over fails (MCP)", async () => {
  const { client, tokens } = await setupAll();

  const okTask = await client.mcpCall(tokens.a, "create_task", {
    title: "t".repeat(200), notes: "n".repeat(5000),
  });
  assert.equal(okTask.task.title.length, 200);

  const okAsset = await client.mcpCall(tokens.a, "create_asset", {
    name: "a".repeat(200), details: "d".repeat(5000),
  });
  assert.equal(okAsset.asset.name.length, 200);

  const over = await client.mcp(tokens.a, "tools/call", {
    name: "create_task", arguments: { title: "ok", notes: "n".repeat(5001) },
  });
  assert.equal(over.json.error.code, -32602);
  assert.equal(over.json.error.message, "notes must be at most 5000 characters");
});

test("nullable fields the handlers accept stay accepted on both surfaces", async () => {
  const { client, tokens } = await setupAll();
  // create_task with explicit null notes/due_date/list_id was valid
  // before the kernel (the hand-rolled validators allowed null); the
  // schemas declare it, so it must stay valid.
  const viaMcp = await client.mcpCall(tokens.a, "create_task", {
    title: "nulls", notes: null, due_date: null, list_id: null,
  });
  assert.equal(viaMcp.task.notes, null);
  const viaRest = await client.req("POST", "/api/v1/tasks", {
    token: tokens.a, body: { title: "nulls 2", notes: null, due_date: null },
  });
  assert.equal(viaRest.status, 201);
});

test("REST search limit: coerced then kernel-checked, like MCP", async () => {
  const { client, tokens } = await setupAll();
  // ?limit=abc coerces to NaN and is rejected by the kernel, the same
  // rule an MCP caller passing a non-integer faces.
  const bad = await client.req("GET", "/api/v1/foods/search?q=apple&limit=abc", { token: tokens.a });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "validation_error");

  const mcpBad = await client.mcp(tokens.a, "tools/call", {
    name: "search_food", arguments: { q: "apple", limit: "5" },
  });
  assert.equal(mcpBad.json.error.code, -32602);
  assert.equal(mcpBad.json.error.message, "limit must be an integer");
});

test("body cap: content-length fast path rejects oversized bodies with 413", async () => {
  const { client, tokens } = await setupAll();
  const r = await client.req("POST", "/api/v1/tasks", {
    token: tokens.a, body: { title: "x".repeat(MAX_BODY_BYTES) },
  });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, "payload_too_large");
});

test("body cap: exactly at the cap is not a 413; one byte over is", async () => {
  const { client, tokens } = await setupAll();
  const mk = (total) => `{"pad":"${"x".repeat(total - '{"pad":""}'.length)}"}`;
  const atCap = await client.req("POST", "/api/v1/tasks", {
    token: tokens.a, body: JSON.parse(mk(MAX_BODY_BYTES)),
  });
  // Passed the size gate; fails later as an ordinary validation error
  // (unknown argument), proving the cap is a maximum, not a tripwire.
  assert.equal(atCap.status, 400);
  assert.equal(atCap.json.error.code, "validation_error");

  const over = await client.req("POST", "/api/v1/tasks", {
    token: tokens.a, body: JSON.parse(mk(MAX_BODY_BYTES + 1)),
  });
  assert.equal(over.status, 413);
  assert.equal(over.json.error.code, "payload_too_large");
});

test("body cap: streamed body without content-length is enforced on the read", async () => {
  const { app, tokens } = await setupAll();
  const big = JSON.stringify({ title: "x".repeat(MAX_BODY_BYTES) });
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(big));
      controller.close();
    },
  });
  const res = await app.handle(new Request("http://test/api/v1/tasks", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.a}`, "content-type": "application/json" },
    body: stream,
    duplex: "half",
  }));
  assert.equal(res.status, 413);
  const json = await res.json();
  assert.equal(json.error.code, "payload_too_large");
});

test("body cap: a streamed under-cap body still works", async () => {
  const { app, tokens } = await setupAll();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ title: "streamed ok" })));
      controller.close();
    },
  });
  const res = await app.handle(new Request("http://test/api/v1/tasks", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.a}`, "content-type": "application/json" },
    body: stream,
    duplex: "half",
  }));
  assert.equal(res.status, 201);
});

test("body cap: the MCP envelope is capped too", async () => {
  const { client, tokens } = await setupAll();
  const r = await client.req("POST", "/mcp", {
    token: tokens.a,
    body: {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "create_task", arguments: { title: "x".repeat(MAX_BODY_BYTES) } },
    },
  });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, "payload_too_large");
});

// ---------- arrays (#166: the recipes module's string lists) ----------

import { validateArgs } from "../src/core/validate.js";

const LIST_SCHEMA = {
  type: "object",
  properties: {
    ingredients: { type: ["array", "null"], maxItems: 3, items: { type: "string", maxLength: 5 } },
  },
};

test("kernel arrays: a valid array (or null, or absent) passes", () => {
  assert.deepEqual(validateArgs(LIST_SCHEMA, { ingredients: ["a", "bc"] }), { ingredients: ["a", "bc"] });
  assert.deepEqual(validateArgs(LIST_SCHEMA, { ingredients: null }), { ingredients: null });
  assert.deepEqual(validateArgs(LIST_SCHEMA, {}), {});
});

test("kernel arrays: non-array, oversize, and bad items are 400s with field paths", () => {
  assert.throws(() => validateArgs(LIST_SCHEMA, { ingredients: "nope" }), /ingredients must be an array or null/);
  assert.throws(() => validateArgs(LIST_SCHEMA, { ingredients: ["a", "b", "c", "d"] }), /ingredients must have at most 3 items/);
  assert.throws(() => validateArgs(LIST_SCHEMA, { ingredients: [42] }), /ingredients\.0 must be a string/);
  assert.throws(() => validateArgs(LIST_SCHEMA, { ingredients: ["toolong"] }), /ingredients\.0 must be at most 5 characters/);
});
