// docs/contracts.md cannot drift from the code (issue #104): the
// tasks, maintenance and core examples are checked against the real
// requests and responses of a scripted scenario (tests/contract-examples.js),
// and every tool and route of both modules must be documented.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup } from "./helpers.js";
import { runContractScenario } from "./contract-examples.js";
import { denverDate } from "../src/core/time.js";
import { tasksModule } from "../src/tools/tasks/index.js";
import { maintenanceModule } from "../src/tools/maintenance/index.js";

const DOC = readFileSync(new URL("../docs/contracts.md", import.meta.url), "utf8");

// `<!-- example: <step>.request|response -->` followed by a ```json fence.
function docExamples() {
  const out = new Map();
  const re = /<!-- example: (\S+) -->\s*```json\n([\s\S]*?)\n```/g;
  for (const m of DOC.matchAll(re)) {
    assert.ok(!out.has(m[1]), `duplicate example ${m[1]}`);
    out.set(m[1], JSON.parse(m[2]));
  }
  return out;
}

// Does `real` have the structure of the documented `example`? Object
// keys must be identical (recursively); primitives must have the same
// type and the same null-ness; arrays must both be empty or both
// non-empty, and EVERY element on either side must match the first
// element of the other (so a missing field on any item fails).
function matches(example, real, path = "$") {
  const fail = (why) => { throw new assert.AssertionError({ message: `${path}: ${why}` }); };
  if (example === null || real === null) {
    if (example !== real) fail(`null mismatch (${JSON.stringify(example)} vs ${JSON.stringify(real)})`);
    return;
  }
  if (Array.isArray(example) || Array.isArray(real)) {
    if (!Array.isArray(example) || !Array.isArray(real)) fail("array vs non-array");
    if ((example.length === 0) !== (real.length === 0)) fail("one array is empty and the other is not");
    for (const [i, r] of real.entries()) matches(example[0], r, `${path}[real ${i}]`);
    for (const [i, e] of example.entries()) matches(e, real[0], `${path}[doc ${i}]`);
    return;
  }
  if (typeof example === "object") {
    if (typeof real !== "object") fail("object vs primitive");
    assert.deepEqual(Object.keys(real).sort(), Object.keys(example).sort(), `${path}: keys`);
    for (const k of Object.keys(example)) matches(example[k], real[k], `${path}.${k}`);
    return;
  }
  if (typeof example !== typeof real) fail(`type ${typeof example} vs ${typeof real}`);
}

// The core catalogue responses carry no ids or timestamps, so they are
// compared exactly: the stale `tools` example (#104) must fail.
const EXACT = new Set(["core/tools.response", "core/modules.response"]);
function checkExample(key, example, real) {
  if (EXACT.has(key)) assert.deepEqual(example, real, key);
  else matches(example, real, key);
}

const EXPECTED_STATUS = {
  "core/tools": 200, "core/modules": 200,
  "tasks/create_list": 201, "tasks/replay": 200, "tasks/error_idempotency_conflict": 409,
  "tasks/list_lists": 200, "tasks/rename_list": 200, "tasks/create_task": 201,
  "tasks/list_tasks": 200, "tasks/update_task": 200, "tasks/get_due": 200,
  "tasks/delete_task": 200, "tasks/delete_list": 200, "tasks/error_not_found": 404,
  "tasks/error_validation": 400,
  "maintenance/create_asset": 201, "maintenance/list_assets": 200, "maintenance/get_asset": 200,
  "maintenance/update_asset": 200, "maintenance/create_maintenance_task": 201,
  "maintenance/update_maintenance_task": 200, "maintenance/record_maintenance": 201,
  "maintenance/get_asset_maintenance": 200, "maintenance/get_due_maintenance": 200,
  "maintenance/record_mileage": 201, "maintenance/get_mileage": 200,
  "maintenance/error_mileage_backwards": 400, "maintenance/delete_maintenance_task": 200,
  "maintenance/delete_asset": 200, "maintenance/error_not_found": 404,
};

// The due buckets depend on today's Denver date, which the handlers read
// themselves; if midnight passes mid-scenario, run it again.
async function scenario() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = denverDate();
    const { app, db, users, tokens } = await setup();
    const real = await runContractScenario({ app, db, user: users.a, token: tokens.a });
    if (denverDate() === before) return real;
  }
  throw new Error("the Denver date changed during every attempt");
}

test("every documented example has the shape of the real request and response", async () => {
  const real = await scenario();
  const docs = docExamples();

  for (const [name, step] of Object.entries(real)) {
    if (name.includes("/_")) continue; // setup steps with no example
    assert.equal(step.status, EXPECTED_STATUS[name], `${name}: status`);
    const response = docs.get(`${name}.response`);
    assert.ok(response !== undefined, `docs/contracts.md has no example for ${name}.response`);
    checkExample(`${name}.response`, response, step.response);
  }
  for (const [key, example] of docs) {
    const [name, part] = key.split(".");
    const step = real[name];
    assert.ok(step, `documented example ${key} has no scenario step`);
    if (part === "request") matches(example, step.request, key);
    else assert.equal(part, "response", `bad example key ${key}`);
  }
  assert.deepEqual(Object.keys(EXPECTED_STATUS).sort(),
    Object.keys(real).filter((n) => !n.includes("/_")).sort(), "EXPECTED_STATUS covers exactly the scenario");
});

test("every tasks and maintenance tool, and REST-only route, has a section in docs/contracts.md", () => {
  const names = [...tasksModule.mcpTools, ...maintenanceModule.mcpTools].map((t) => t.def.name);
  assert.equal(names.length, 7 + 13);
  for (const name of [...names, "rename_list", "delete_list"]) {
    assert.ok(new RegExp(`^### ${name} — `, "m").test(DOC), `no "### ${name} — ..." section`);
  }
  // A new route must be documented (and counted here) deliberately.
  assert.equal(tasksModule.routes.length, 9, "tasks routes: document the new one, then update this count");
  assert.equal(maintenanceModule.routes.length, 13, "maintenance routes: document the new one, then update this count");
});

test("every registered tasks and maintenance tool has an MCP heading", () => {
  const registered = new Set([...tasksModule.mcpTools, ...maintenanceModule.mcpTools].map((t) => t.def.name));
  const heads = [...DOC.matchAll(/^### ([a-z_]+) — .*MCP `([a-z_]+)/gm)];
  const documented = new Set(heads.map((m) => m[2]));
  for (const name of registered) assert.ok(documented.has(name), `${name} has no "MCP \`${name}\`" heading`);
});

test("the guard catches drift: the stale /api/v1/tools example and a missing field both fail", async () => {
  const real = await scenario();
  const stale = { tools: [
    { key: "calories", name: "Calories", implemented: true, enabled: true },
    { key: "tasks", name: "Tasks", implemented: false, enabled: false },
  ] };
  assert.throws(() => checkExample("core/tools.response", stale, real["core/tools"].response));
  const due = real["maintenance/get_due_maintenance"].response;
  const withoutAssetName = structuredClone(due);
  delete withoutAssetName.next_30_days[0].asset_name;
  assert.throws(() => matches(withoutAssetName, due), /keys/);
  // A field missing on the SECOND real item is caught too, not just the first.
  const second = structuredClone(due);
  second.overdue.push({ ...second.overdue[0] });
  delete second.overdue[1].asset_name;
  assert.throws(() => matches(due, second));
});
