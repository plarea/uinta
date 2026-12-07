// docs/contracts.md cannot drift from the code (issue #104): the
// tasks, maintenance, notes and core examples are checked against the real
// requests and responses of a scripted scenario (tests/contract-examples.js),
// and every tool and route of both modules must be documented.
//
// What the guard enforces is SHAPE and STATUS: identical keys, value
// types, null-ness and array emptiness for every element, and the
// documented HTTP status of each response. Concrete values (ids,
// timestamps, names, dates, amounts) in the examples are illustrative and
// are deliberately not compared, except for the core catalogue responses
// (EXACT below), which carry no ids or timestamps. docs/contracts.md
// ("Examples") says the same, so nobody reads a value as a promise.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup } from "./helpers.js";
import { runContractScenario } from "./contract-examples.js";
import { registry } from "../src/index.js";
import { denverDate } from "../src/core/time.js";
import { tasksModule } from "../src/tools/tasks/index.js";
import { maintenanceModule } from "../src/tools/maintenance/index.js";
import { notesModule } from "../src/tools/notes/index.js";

const DOC = readFileSync(new URL("../docs/contracts.md", import.meta.url), "utf8");

// `<!-- example: <step>.request -->` or `<!-- example: <step>.response <status> -->`
// followed by a ```json fence. Returns key -> { example, status }.
function docExamples() {
  const out = new Map();
  const re = /<!-- example: (\S+?)(?: (\d{3}))? -->\s*```json\n([\s\S]*?)\n```/g;
  for (const m of DOC.matchAll(re)) {
    assert.ok(!out.has(m[1]), `duplicate example ${m[1]}`);
    out.set(m[1], { example: JSON.parse(m[3]), status: m[2] ? Number(m[2]) : null });
  }
  return out;
}

// Does `real` have the structure of the documented `example`? Object
// keys must be identical (recursively); primitives must have the same
// type and the same null-ness; arrays must have the same length (the
// scenario is deterministic, so a trimmed example is drift), and EVERY
// element on either side must match the first element of the other (so
// a missing field on any item fails).
function matches(example, real, path = "$") {
  const fail = (why) => { throw new assert.AssertionError({ message: `${path}: ${why}` }); };
  if (example === null || real === null) {
    if (example !== real) fail(`null mismatch (${JSON.stringify(example)} vs ${JSON.stringify(real)})`);
    return;
  }
  if (Array.isArray(example) || Array.isArray(real)) {
    if (!Array.isArray(example) || !Array.isArray(real)) fail("array vs non-array");
    if (example.length !== real.length) fail(`documented array has ${example.length} element(s), the real one ${real.length}`);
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

// The status is part of the contract: it is written in the marker
// (`<!-- example: <step>.response <status> -->`) and must be the real one.
function checkStatus(key, docStatus, realStatus) {
  assert.notEqual(docStatus, null, `${key}: the marker must carry the HTTP status`);
  assert.equal(realStatus, docStatus, `${key}: documented status ${docStatus}, real ${realStatus}`);
}

// The core catalogue responses carry no ids or timestamps, so they are
// compared exactly: the stale `tools` example (#104) must fail.
const EXACT = new Set(["core/tools.response", "core/modules.response"]);
function checkExample(key, example, real) {
  if (EXACT.has(key)) assert.deepEqual(example, real, key);
  else matches(example, real, key);
}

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
    const response = docs.get(`${name}.response`);
    assert.ok(response !== undefined, `docs/contracts.md has no example for ${name}.response`);
    checkExample(`${name}.response`, response.example, step.response);
  }
  for (const [key, { example, status }] of docs) {
    const [name, part] = key.split(".");
    const step = real[name];
    assert.ok(step, `documented example ${key} has no scenario step`);
    if (part === "request") {
      assert.equal(status, null, `${key}: a request example carries no status`);
      matches(example, step.request, key);
    } else {
      assert.equal(part, "response", `bad example key ${key}`);
      checkStatus(key, status, step.status);
    }
  }
});

test("the guard catches a wrong or missing documented status", () => {
  const docs = docExamples();
  const created = docs.get("tasks/create_list.response");
  assert.equal(created.status, 201);
  checkStatus("tasks/create_list.response", created.status, 201);
  assert.throws(() => checkStatus("tasks/create_list.response", 200, 201), /documented status 200, real 201/);
  assert.throws(() => checkStatus("tasks/create_list.response", null, 201), /must carry the HTTP status/);
});

test("each documented REST method and path matches the one the scenario really called", async () => {
  const real = await scenario();
  // `### name — \`METHOD /api/v1/path/{id}?query\`` -> name -> { method, path regex }
  const headings = new Map();
  for (const m of DOC.matchAll(/^### (\w+) — `([A-Z]+) (\/api\/v1[^`?\s]*)[^`]*`/gm)) {
    const pattern = m[3].split("/").map((seg) => (/^\{\w+\}$/.test(seg) ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/");
    headings.set(m[1], { method: m[2], path: new RegExp(`^${pattern}$`), text: `${m[2]} ${m[3]}` });
  }
  let checked = 0;
  for (const [name, step] of Object.entries(real)) {
    const [mod, op] = name.split("/");
    if (mod === "core" || op.startsWith("_") || op.startsWith("error_") || op === "replay") continue;
    const heading = headings.get(op);
    assert.ok(heading, `${name}: no "### ${op} — \`METHOD /api/v1/...\`" heading`);
    assert.equal(step.method, heading.method, `${name}: documented ${heading.text}, real ${step.method} ${step.path}`);
    assert.match(step.path.split("?")[0], heading.path, `${name}: documented ${heading.text}, real ${step.method} ${step.path}`);
    checked++;
  }
  assert.ok(checked >= 20, `checked ${checked} documented routes`);
  // The check bites: a renamed path or a changed verb is caught.
  const h = headings.get("record_maintenance");
  assert.doesNotMatch("/api/v1/maintenance/services", h.path);
  assert.notEqual("PUT", headings.get("rename_list").method);
});

test("mileage rule as documented: below the highest reading is a 400; recorded_on is not considered", async () => {
  const { app, db, users, tokens } = await setup();
  await registry.setEnabled(db, users.a.id, "maintenance", true);
  const post = (path, body) => app.handle(new Request(`http://test${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.a}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const asset = (await (await post("/api/v1/maintenance/assets", { name: "Truck", type: "vehicle" })).json()).asset;
  const reading = (n, recorded_on) => post("/api/v1/maintenance/mileage", { asset_id: asset.id, reading: n, recorded_on });
  assert.equal((await reading(62000, "2098-12-10")).status, 201);
  assert.equal((await reading(70000, "2000-01-01")).status, 201, "higher but earlier-dated: accepted");
  assert.equal((await reading(65000, "2099-01-01")).status, 400, "below the highest (70000), though above the latest-dated");
});

test("every tasks, maintenance and notes tool, and REST-only route, has a section in docs/contracts.md", () => {
  const names = [...tasksModule.mcpTools, ...maintenanceModule.mcpTools, ...notesModule.mcpTools].map((t) => t.def.name);
  assert.equal(names.length, 7 + 13 + 6);
  for (const name of [...names, "rename_list", "delete_list"]) {
    assert.ok(new RegExp(`^### ${name} — `, "m").test(DOC), `no "### ${name} — ..." section`);
  }
  // A new route must be documented (and counted here) deliberately.
  assert.equal(tasksModule.routes.length, 9, "tasks routes: document the new one, then update this count");
  assert.equal(maintenanceModule.routes.length, 13, "maintenance routes: document the new one, then update this count");
  assert.equal(notesModule.routes.length, 5, "notes routes: document the new one, then update this count");
});

test("every registered tasks, maintenance and notes tool has an MCP heading", () => {
  const registered = new Set([...tasksModule.mcpTools, ...maintenanceModule.mcpTools, ...notesModule.mcpTools].map((t) => t.def.name));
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
  // Same length on both sides, so only the missing key can make it throw.
  const doc2 = structuredClone(due);
  doc2.overdue.push({ ...doc2.overdue[0] });
  const second = structuredClone(doc2);
  delete second.overdue[1].asset_name;
  assert.throws(() => matches(doc2, second), /\[real 1\].*keys/s);
  // A trimmed example (one list where the real response has two) is caught.
  const lists = real["tasks/list_lists"].response;
  assert.ok(lists.lists.length >= 2, "the scenario lists the Inbox and the list it created");
  const trimmed = structuredClone(lists);
  trimmed.lists.pop();
  assert.throws(() => matches(trimmed, lists), /documented array has 1 element/);
});
