// Registry / enablement / auth: only enabled tools are exposed, and every
// route requires auth.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, RITZ } from "./helpers.js";

test("disabled tools are not exposed: user with nothing enabled gets an empty MCP tool list", async () => {
  const { client, tokens } = await setup();
  const toolsC = await client.mcpList(tokens.c);
  assert.deepEqual(toolsC, []);
  const toolsA = await client.mcpList(tokens.a);
  assert.ok(toolsA.length > 0, "enabled user sees tools");
  assert.ok(toolsA.every((t) => typeof t.name === "string"));
});

test("disabled tools cannot be called: tools/call for a disabled module errors", async () => {
  const { client, tokens } = await setup();
  const r = await client.mcp(tokens.c, "tools/call", { name: "log_entry", arguments: RITZ });
  assert.ok(r.json.error, "JSON-RPC error returned");
  assert.match(r.json.error.message, /not enabled/);
});

test("disabled module REST routes are blocked (404 tool_not_enabled)", async () => {
  const { client, tokens } = await setup();
  const r = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.c });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "tool_not_enabled");
});

test("the dark expenses module exposes no tools even when listed in /api/v1/tools", async () => {
  const { client, tokens } = await setup();
  const r = await client.req("GET", "/api/v1/tools", { token: tokens.a });
  assert.equal(r.status, 200);
  const byKey = Object.fromEntries(r.json.tools.map((t) => [t.key, t]));
  assert.equal(byKey.calories.enabled, true);
  assert.equal(byKey.calories.implemented, true);
  assert.equal(byKey.tasks.implemented, true);
  assert.equal(byKey.tasks.enabled, false);
  assert.equal(byKey.maintenance.implemented, true);
  assert.equal(byKey.maintenance.enabled, false);
  // Expenses is implemented (#176) but ships dark behind the
  // module:expenses flag (migration 0023) and is not enabled for
  // this user: no tools surface.
  assert.equal(byKey.expenses.implemented, true);
  assert.equal(byKey.expenses.enabled, false);
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.ok(!names.some((n) => /task|expense|maint/.test(n)), "no stub tools in MCP list");
});

test("auth on everything: no token or bad token is 401 with the standard error shape", async () => {
  const { client, tokens } = await setup();
  for (const [method, path] of [
    ["GET", "/api/v1/today"],
    ["GET", "/api/v1/settings"],
    ["GET", "/api/v1/tools"],
    ["POST", "/api/v1/entries"],
    ["POST", "/mcp"],
  ]) {
    const noTok = await client.req(method, path, { body: method === "POST" ? {} : undefined });
    assert.equal(noTok.status, 401, `${method} ${path} without token`);
    assert.equal(noTok.json.error.code, "unauthorized");
    const badTok = await client.req(method, path, { token: "tb_bogus", body: method === "POST" ? {} : undefined });
    assert.equal(badTok.status, 401, `${method} ${path} with bad token`);
  }
  assert.ok(tokens.a); // sanity: valid tokens were issued by setup
});

test("A11 (#83): registry construction rejects missing or mistyped required fields", async () => {
  const { Registry } = await import("../src/core/registry.js");
  const fakeModule = (overrides = {}) => ({
    key: "fake",
    name: "Fake",
    implemented: true,
    userTables: [],
    mcpTools: [],
    routes: [],
    ...overrides,
  });
  const cases = [
    ["not an object", [null], /module at index 0 is not an object/],
    ["missing key", [fakeModule({ key: undefined })], /invalid key/],
    ["empty key", [fakeModule({ key: "" })], /invalid key/],
    ["missing name", [fakeModule({ name: undefined })], /invalid name/],
    ["missing implemented", [fakeModule({ implemented: undefined })], /invalid implemented flag/],
    ["non-boolean implemented", [fakeModule({ implemented: "yes" })], /invalid implemented flag/],
    ["missing mcpTools", [fakeModule({ mcpTools: undefined })], /invalid mcpTools/],
    ["tool without def.name", [fakeModule({ mcpTools: [{ def: {}, handler: async () => {} }] })], /no valid def\.name/],
    ["missing routes", [fakeModule({ routes: undefined })], /invalid routes/],
    ["route without a RegExp pattern", [fakeModule({ routes: [{ method: "GET", pattern: "/x", run: async () => {} }] })], /invalid method or pattern/],
    ["route without a method", [fakeModule({ routes: [{ pattern: /^\/x$/, run: async () => {} }] })], /invalid method or pattern/],
  ];
  for (const [label, modules, message] of cases) {
    assert.throws(() => new Registry(modules), message, label);
  }
  assert.throws(() => new Registry("nope"), /modules must be an array/);
  // A well-formed module constructs and is retrievable.
  const ok = new Registry([fakeModule()]);
  assert.equal(ok.get("fake").name, "Fake");
});

test("A11 (#83): duplicate module key throws at construction", async () => {
  const { Registry } = await import("../src/core/registry.js");
  const mod = (key) => ({ key, name: key, implemented: false, userTables: [], mcpTools: [], routes: [] });
  assert.throws(() => new Registry([mod("dup"), mod("other"), mod("dup")]), /duplicate module key "dup"/);
});

test("A11 (#83): duplicate MCP tool name throws, across modules and within one module", async () => {
  const { Registry } = await import("../src/core/registry.js");
  const tool = (name) => ({ def: { name, description: "", inputSchema: { type: "object", properties: {} } }, handler: async () => {} });
  const mod = (key, mcpTools) => ({ key, name: key, implemented: true, userTables: [], mcpTools, routes: [] });
  assert.throws(
    () => new Registry([mod("a", [tool("same_tool")]), mod("b", [tool("same_tool")])]),
    /duplicate MCP tool name "same_tool" declared by modules "a" and "b"/,
  );
  assert.throws(
    () => new Registry([mod("a", [tool("same_tool"), tool("same_tool")])]),
    /duplicate MCP tool name "same_tool" declared twice by module "a"/,
  );
  // Distinct names across modules are fine.
  assert.ok(new Registry([mod("a", [tool("tool_a")]), mod("b", [tool("tool_b")])]));
});

test("A11 (#83): duplicate (method, pattern) route throws; same pattern on another method is fine", async () => {
  const { Registry } = await import("../src/core/registry.js");
  const route = (method, pattern) => ({ method, pattern, run: async () => ({ status: 200, body: {} }) });
  const mod = (key, routes) => ({ key, name: key, implemented: true, userTables: [], mcpTools: [], routes });
  assert.throws(
    () => new Registry([mod("a", [route("GET", /^\/api\/v1\/x$/)]), mod("b", [route("GET", /^\/api\/v1\/x$/)])]),
    /duplicate route GET .* declared by modules "a" and "b"/,
  );
  assert.throws(
    () => new Registry([mod("a", [route("GET", /^\/api\/v1\/x$/), route("GET", /^\/api\/v1\/x$/)])]),
    /duplicate route GET .* declared twice by module "a"/,
  );
  assert.ok(new Registry([mod("a", [route("GET", /^\/api\/v1\/x$/)]), mod("b", [route("POST", /^\/api\/v1\/x$/)])]));
});

test("A11 (#83): overlapping same-method route patterns throw; non-overlapping ones pass", async () => {
  const { Registry } = await import("../src/core/registry.js");
  const route = (method, pattern) => ({ method, pattern, run: async () => ({ status: 200, body: {} }) });
  const mod = (key, routes) => ({ key, name: key, implemented: true, userTables: [], mcpTools: [], routes });
  // A literal route shadowed by an earlier-registered param route.
  assert.throws(
    () => new Registry([
      mod("a", [route("GET", /^\/api\/v1\/things\/([^/]+)$/)]),
      mod("b", [route("GET", /^\/api\/v1\/things\/special$/)]),
    ]),
    /overlapping routes for GET: .* both match "\/api\/v1\/things\/special"/,
  );
  // Overlap within a single module counts too.
  assert.throws(
    () => new Registry([mod("a", [route("GET", /^\/api\/v1\/things\/special$/), route("GET", /^\/api\/v1\/things\/([^/]+)$/)])]),
    /overlapping routes for GET/,
  );
  // Sibling shapes from the real tasks module do NOT overlap: the param
  // segment cannot swallow the extra literal segment, in either order.
  assert.ok(new Registry([mod("tasks", [
    route("PATCH", /^\/api\/v1\/tasks\/lists\/([^/]+)$/),
    route("PATCH", /^\/api\/v1\/tasks\/([^/]+)$/),
    route("GET", /^\/api\/v1\/tasks\/lists$/),
    route("GET", /^\/api\/v1\/tasks\/due$/),
    route("GET", /^\/api\/v1\/tasks$/),
  ])]));
  // Different depths under one param route do not overlap either.
  assert.ok(new Registry([mod("maint", [
    route("GET", /^\/api\/v1\/maintenance\/assets\/([^/]+)$/),
    route("GET", /^\/api\/v1\/maintenance\/assets\/([^/]+)\/maintenance$/),
    route("GET", /^\/api\/v1\/maintenance\/due$/),
  ])]));
});

test("A11 (#83): the real module set constructs cleanly", async () => {
  const { Registry } = await import("../src/core/registry.js");
  const { caloriesModule } = await import("../src/tools/calories/index.js");
  const { tasksModule } = await import("../src/tools/tasks/index.js");
  const { expensesModule } = await import("../src/tools/expenses/index.js");
  const { maintenanceModule } = await import("../src/tools/maintenance/index.js");
  const { recipesModule } = await import("../src/tools/recipes/index.js");
  const { notesModule } = await import("../src/tools/notes/index.js");
  const r = new Registry([caloriesModule, tasksModule, expensesModule, maintenanceModule, recipesModule, notesModule]);
  assert.deepEqual(r.list().map((m) => m.key), ["calories", "tasks", "expenses", "maintenance", "recipes", "notes"]);
});

test("A5 (#58): every registered module declares userTables; an undeclared module throws", async () => {
  const { registry } = await import("../src/index.js");
  for (const mod of registry.list()) {
    assert.ok(Array.isArray(mod.userTables), `module ${mod.key} declares userTables`);
  }
  const tables = registry.userTables();
  assert.ok(tables.includes("task_items") && tables.indexOf("task_items") < tables.indexOf("task_lists"),
    "module tables aggregate child-first");

  const { Registry } = await import("../src/core/registry.js");
  const bad = new Registry([{ key: "undeclared", name: "X", implemented: false, mcpTools: [], routes: [] }]);
  assert.throws(() => bad.userTables(), /does not declare userTables/);
  const empty = new Registry([{ key: "empty", name: "X", implemented: false, userTables: [], mcpTools: [], routes: [] }]);
  assert.deepEqual(empty.userTables(), []);
});

test("A14 (#86): setEnabled refuses to enable an unimplemented module, allows disabling it", async () => {
  const { db, users } = await setup();
  const { Registry } = await import("../src/core/registry.js");
  // No registered module is a stub any more (expenses, the last one,
  // landed in #176), so the refusal is exercised against a synthetic
  // stub in its own registry over the same database.
  const stub = {
    key: "stubmod", name: "Stub", implemented: false, userTables: [], routes: [],
    mcpTools: [{ def: { name: "stub_tool", description: "Stub tool.", inputSchema: { type: "object", properties: {} } } }],
  };
  const real = { key: "realmod", name: "Real", implemented: true, userTables: [], mcpTools: [], routes: [] };
  const r = new Registry([stub, real]);
  await assert.rejects(
    r.setEnabled(db, users.c.id, "stubmod", true),
    (err) => err.code === "module_not_implemented" && err.status === 400,
  );
  // Disabling is always allowed (stale-row cleanup), and enabling an
  // implemented module still works.
  await r.setEnabled(db, users.c.id, "stubmod", false);
  await r.setEnabled(db, users.c.id, "realmod", true);
  assert.deepEqual(await r.enabledKeys(db, users.c.id), ["realmod"]);
  // Unknown keys are refused by the registry itself, not just the REST layer.
  await assert.rejects(
    r.setEnabled(db, users.c.id, "nope", true),
    (err) => err.code === "module_not_found" && err.status === 404,
  );
  // A stale enabled=1 row for the stub — the row setEnabled(false)
  // wrote above, flipped to enabled as rows from before the refusal
  // existed would look: enabledKeys must still exclude the stub (the
  // implemented filter), and mcpToolsFor must not surface its tool.
  const { run } = await import("../src/core/db.js");
  await run(db, "UPDATE core_user_tools SET enabled = 1 WHERE user_id = ? AND tool_key = 'stubmod'", users.c.id);
  assert.deepEqual(await r.enabledKeys(db, users.c.id), ["realmod"], "a stale row never enables an unimplemented module");
  assert.deepEqual(await r.mcpToolsFor(db, users.c.id), [], "and none of its tools are exposed");
});

test("A14 (#86): enabledKeys never reports expenses on a stale enabled row alone", async () => {
  const { db, users } = await setup();
  const { registry } = await import("../src/index.js");
  const { run } = await import("../src/core/db.js");
  // In the stub era the implemented check held the row dark; since
  // #176 the module:expenses flag gate (migration 0023, default OFF)
  // does. Either way a stored enabled row alone never surfaces it.
  await run(db, "INSERT INTO core_user_tools (user_id, tool_key, enabled) VALUES (?, 'expenses', 1)", users.a.id);
  assert.deepEqual(await registry.enabledKeys(db, users.a.id), ["calories"]);
  assert.deepEqual(await registry.mcpToolsFor(db, users.a.id).then((t) => t.length), 10);
});
