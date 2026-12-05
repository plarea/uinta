// docs/contracts.md cannot drift from the code (issue #104): the
// tasks, maintenance and core examples are checked against the real
// requests and responses of a scripted scenario (tests/contract-examples.js),
// and every tool and route of both modules must be documented.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup } from "./helpers.js";
import { runContractScenario } from "./contract-examples.js";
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

// The structure of a value, ignoring the data: object keys (sorted),
// primitive types, null, and for arrays "empty" or the first element's shape.
function shape(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length === 0 ? [] : [shape(v[0])];
  if (typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
  }
  return typeof v;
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

test("every documented example has the shape of the real request and response", async () => {
  const { app, db, users, tokens } = await setup();
  const real = await runContractScenario({ app, db, user: users.a, token: tokens.a });
  const docs = docExamples();

  for (const [name, step] of Object.entries(real)) {
    if (name.includes("/_")) continue; // setup steps with no example
    assert.equal(step.status, EXPECTED_STATUS[name], `${name}: status`);
    const response = docs.get(`${name}.response`);
    assert.ok(response !== undefined, `docs/contracts.md has no example for ${name}.response`);
    assert.deepEqual(shape(response), shape(step.response), `${name}.response`);
  }
  for (const [key, example] of docs) {
    const [name, part] = key.split(".");
    const step = real[name];
    assert.ok(step, `documented example ${key} has no scenario step`);
    if (part === "request") assert.deepEqual(shape(example), shape(step.request), key);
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
