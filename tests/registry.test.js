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

test("stub modules expose no tools even when listed in /api/v1/tools", async () => {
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
  for (const key of ["expenses"]) {
    assert.equal(byKey[key].implemented, false);
    assert.equal(byKey[key].enabled, false);
  }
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
