// Module enablement: GET/PATCH /api/v1/modules, the public /tools page,
// and the new-user default (calories on at first magic-link verify, never
// reset afterwards). Enablement is per-user: one user's toggles must
// never affect another's tool list or routes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { all, first, run } from "../src/core/db.js";
import { PAGE_ASSETS } from "../src/core/page-assets-content.js";

// Stub for the Cloudflare Email Sending binding: captures every send.
function emailStub() {
  const sent = [];
  return { sent, EMAIL: { send: async (msg) => { sent.push(msg); return { messageId: "test" }; } } };
}

async function raw(app, method, path, { body, headers = {} } = {}) {
  const res = await app.handle(new Request(`http://test${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json", ...headers } : headers,
    body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  }));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML pages */ }
  return {
    status: res.status, text, json, contentType: res.headers.get("content-type"),
    setCookie: res.headers.get("set-cookie") ?? "",
  };
}

function magicTokenFromEmail(msg) {
  const m = /token=(ml_[0-9a-f]+)/.exec(msg.text);
  assert.ok(m, "email text contains a magic-link token");
  return m[1];
}

function byKey(modules) {
  return Object.fromEntries(modules.map((m) => [m.key, m]));
}

test("GET and PATCH /api/v1/modules require auth (401, standard error shape)", async () => {
  const { client, tokens } = await setup();
  for (const method of ["GET", "PATCH"]) {
    const opts = method === "PATCH" ? { body: { key: "calories", enabled: true } } : {};
    const noTok = await client.req(method, "/api/v1/modules", opts);
    assert.equal(noTok.status, 401, `${method} without token`);
    assert.equal(noTok.json.error.code, "unauthorized");
    const badTok = await client.req(method, "/api/v1/modules", { token: "tb_bogus", ...opts });
    assert.equal(badTok.status, 401, `${method} with bad token`);
    assert.equal(badTok.json.error.code, "unauthorized");
  }
  // PATCH is session-only (issue #39): even a VALID tb_ token is refused.
  const viaToken = await client.req("PATCH", "/api/v1/modules", {
    token: tokens.a, body: { key: "tasks", enabled: true },
  });
  assert.equal(viaToken.status, 401, "a valid tb_ token cannot change module enablement");
  assert.equal(viaToken.json.error.code, "unauthorized");
});

test("GET /api/v1/modules lists every module with metadata and per-user enabled flags", async () => {
  const { client, tokens } = await setup();
  const r = await client.req("GET", "/api/v1/modules", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.modules.map((m) => m.key), ["calories", "tasks", "expenses", "maintenance", "recipes", "notes"]);
  for (const m of r.json.modules) {
    assert.equal(typeof m.name, "string");
    assert.ok(m.name.length > 0, `${m.key} has a human name`);
    assert.equal(typeof m.description, "string");
    assert.ok(m.description.length > 0, `${m.key} has a description`);
    assert.equal(typeof m.enabled, "boolean");
    assert.equal(typeof m.available, "boolean");
  }
  const a = byKey(r.json.modules);
  assert.equal(a.calories.enabled, true);
  assert.equal(a.tasks.enabled, false);
  assert.equal(a.expenses.enabled, false);
  assert.equal(a.maintenance.enabled, false);

  // User C (nothing enabled) sees the same catalogue, all disabled.
  const rc = await client.req("GET", "/api/v1/modules", { token: tokens.c });
  assert.equal(rc.status, 200);
  assert.ok(rc.json.modules.every((m) => m.enabled === false));
});

test("PATCH toggles a module, returns the updated entry, and GET reflects it", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  const r = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "tasks", enabled: true },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.module.key, "tasks");
  assert.equal(r.json.module.enabled, true);
  assert.equal(r.json.module.name, "Tasks");
  assert.ok(r.json.module.description.length > 0);

  const after = await client.req("GET", "/api/v1/modules", { token: tokens.a });
  assert.equal(byKey(after.json.modules).tasks.enabled, true);

  const off = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "tasks", enabled: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.module.enabled, false);
});

test("PATCH is idempotent: repeating the same toggle returns the same state", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  const body = { key: "calories", enabled: false };
  const first = await client.req("PATCH", "/api/v1/modules", { session: sessions.a, body });
  const second = await client.req("PATCH", "/api/v1/modules", { session: sessions.a, body });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json);
});

test("PATCH toggles are reflected in MCP tools/list", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  assert.deepEqual(await client.mcpList(tokens.c), []);
  await client.req("PATCH", "/api/v1/modules", {
    session: sessions.c, body: { key: "calories", enabled: true },
  });
  const tools = await client.mcpList(tokens.c);
  assert.equal(tools.length, 10, "calories module contributes its 10 tools once enabled");
  await client.req("PATCH", "/api/v1/modules", {
    session: sessions.c, body: { key: "calories", enabled: false },
  });
  assert.deepEqual(await client.mcpList(tokens.c), []);
});

test("PATCH toggles are reflected in REST route availability", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  // C enables calories -> its REST routes open up.
  await client.req("PATCH", "/api/v1/modules", {
    session: sessions.c, body: { key: "calories", enabled: true },
  });
  const ok = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.c });
  assert.equal(ok.status, 200);
  // A disables calories -> its REST routes close again.
  await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "calories", enabled: false },
  });
  const blocked = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(blocked.status, 404);
  assert.equal(blocked.json.error.code, "tool_not_enabled");
});

test("tenant isolation: one user's toggles never affect another user", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  // B turns calories OFF and tasks ON.
  await client.req("PATCH", "/api/v1/modules", {
    session: sessions.b, body: { key: "calories", enabled: false },
  });
  await client.req("PATCH", "/api/v1/modules", {
    session: sessions.b, body: { key: "tasks", enabled: true },
  });
  // B's own view changed...
  const bView = byKey((await client.req("GET", "/api/v1/modules", { token: tokens.b })).json.modules);
  assert.equal(bView.calories.enabled, false);
  assert.equal(bView.tasks.enabled, true);
  // B sees exactly the tasks module's tools (calories is off for B).
  assert.deepEqual(
    (await client.mcpList(tokens.b)).map((t) => t.name).sort(),
    ["create_list", "create_task", "delete_task", "get_due", "list_lists", "list_tasks", "update_task"],
  );
  // ...but A's view, tool list, and routes are untouched.
  const aView = byKey((await client.req("GET", "/api/v1/modules", { token: tokens.a })).json.modules);
  assert.equal(aView.calories.enabled, true);
  assert.equal(aView.tasks.enabled, false);
  assert.equal((await client.mcpList(tokens.a)).length, 10);
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.status, 200);
});

test("PATCH with an unknown module key is a 404 and changes nothing", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  const r = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "nope", enabled: true },
  });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "module_not_found");
  const after = await client.req("GET", "/api/v1/modules", { token: tokens.a });
  assert.equal(byKey(after.json.modules).calories.enabled, true);
});

test("PATCH with a malformed body is a 400 validation_error", async () => {
  const { app, client, tokens, sessions } = await setup({ withSessions: true });
  for (const body of [
    {},
    { key: "calories" },
    { enabled: true },
    { key: "calories", enabled: "yes" },
    { key: 42, enabled: true },
  ]) {
    const r = await client.req("PATCH", "/api/v1/modules", { session: sessions.a, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, "validation_error");
  }
  // Not JSON at all.
  const rawBad = await raw(app, "PATCH", "/api/v1/modules", {
    body: "{not json",
    headers: { cookie: sessions.a, "x-toolbox-page": "1" },
  });
  assert.equal(rawBad.status, 400);
  assert.equal(rawBad.json.error.code, "validation_error");
});

test("new magic-link user gets calories enabled by default, exactly once", async () => {
  const stub = emailStub();
  const { app, client } = await setup({ env: stub });

  // First sign-in: brand-new user.
  await raw(app, "POST", "/auth/magic-link", { body: { email: "fresh@example.com" } });
  const page = await raw(app, "POST", "/auth/verify", { body: { token: magicTokenFromEmail(stub.sent[0]) } });
  assert.equal(page.status, 200);
  const apiToken = /(tb_[0-9a-f]+)/.exec(page.text)[1];
  const cookie = page.setCookie.split(";")[0];

  // The verify page links straight into tool selection; the session
  // cookie signs /tools in, so no token rides in the URL (issue #45).
  assert.ok(page.text.includes('<a href="/tools">'), "verify page links to plain /tools");
  assert.ok(!page.text.includes("#token="), "no token fragment in the link");

  // Default: calories on, everything else off; MCP list is not empty.
  const view = byKey((await client.req("GET", "/api/v1/modules", { token: apiToken })).json.modules);
  assert.equal(view.calories.enabled, true);
  assert.equal(view.tasks.enabled, false);
  assert.equal((await client.mcpList(apiToken)).length, 10);

  // The user changes their mind: calories off, tasks on.
  await client.req("PATCH", "/api/v1/modules", { session: cookie, body: { key: "calories", enabled: false } });
  await client.req("PATCH", "/api/v1/modules", { session: cookie, body: { key: "tasks", enabled: true } });

  // Second sign-in for the same email: toggles must NOT be reset.
  await raw(app, "POST", "/auth/magic-link", { body: { email: "fresh@example.com" } });
  const page2 = await raw(app, "POST", "/auth/verify", { body: { token: magicTokenFromEmail(stub.sent[1]) } });
  assert.equal(page2.status, 200);
  const apiToken2 = /(tb_[0-9a-f]+)/.exec(page2.text)[1];
  const view2 = byKey((await client.req("GET", "/api/v1/modules", { token: apiToken2 })).json.modules);
  assert.equal(view2.calories.enabled, false, "re-verify must not re-enable a module the user disabled");
  assert.equal(view2.tasks.enabled, true, "re-verify must not clear other toggles");
});

test("GET /tools serves the enablement page publicly, without a token", async () => {
  const { app } = await setup();
  const r = await raw(app, "GET", "/tools");
  assert.equal(r.status, 200);
  assert.match(r.contentType, /text\/html/);
  assert.ok(r.text.includes("Choose your tools"));
  assert.ok(r.text.includes('id="token"'), "page has the token paste field");
  assert.ok(r.text.includes('id="modules"'), "page has the module list container");
  // The page's behavior lives in its script asset (issue #74); the
  // API wiring and the never-persist rules are asserted against the
  // asset the page loads.
  assert.ok(r.text.includes('src="/assets/tools.js?v='), "page loads its script asset");
  const script = PAGE_ASSETS["tools.js"];
  assert.ok(script.includes("/api/v1/modules"), "page calls the modules API");
  // A gated module (available: false) renders its switch inert, the
  // same treatment unimplemented modules get: a live switch would
  // only ever PATCH into a module_not_available refusal (#166).
  assert.ok(
    script.includes("if (!m.implemented || m.available === false) box.disabled = true;"),
    "page renders the switch inert for unimplemented and gated modules",
  );
  assert.ok(script.includes('" (not available yet)"'), "gated modules are labelled not available yet");
  // The token must never be persisted by the page.
  assert.ok(!script.includes("localStorage"), "page does not use localStorage");
  assert.ok(!script.includes("document.cookie"), "page does not use cookies");
});

test("PATCH enabling expenses is refused while its rollout flag is off (#176)", async () => {
  const { client, tokens, sessions } = await setup({ withSessions: true });
  const r = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "expenses", enabled: true },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "module_not_available");
  // Nothing changed: the module is implemented but still dark for
  // everyone (migration 0023 seeds module:expenses default OFF).
  const view = byKey((await client.req("GET", "/api/v1/modules", { token: tokens.a })).json.modules);
  assert.equal(view.expenses.implemented, true);
  assert.equal(view.expenses.enabled, false);
  assert.equal((await client.mcpList(tokens.a)).length, 10, "still only the calories tools");
});

test("PATCH disabling expenses is allowed (A14, #86)", async () => {
  const { client, sessions } = await setup({ withSessions: true });
  const r = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "expenses", enabled: false },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.module.key, "expenses");
  assert.equal(r.json.module.enabled, false);
});

test("a stale enabled row for expenses never surfaces as enabled (A14, #86)", async () => {
  const { db, client, tokens, sessions, users } = await setup({ withSessions: true });
  // A stored enabled row on its own never surfaces the module: in
  // the stub era the implemented check held it dark; since #176 the
  // module:expenses flag gate (default OFF) does.
  await run(db, "INSERT INTO core_user_tools (user_id, tool_key, enabled) VALUES (?, 'expenses', 1)", users.a.id);

  const view = byKey((await client.req("GET", "/api/v1/modules", { token: tokens.a })).json.modules);
  assert.equal(view.expenses.enabled, false, "catalogue ignores the stale row");
  const tools = await client.req("GET", "/api/v1/tools", { token: tokens.a });
  const t = Object.fromEntries(tools.json.tools.map((x) => [x.key, x]));
  assert.equal(t.expenses.enabled, false, "tools catalogue ignores the stale row");
  assert.deepEqual(
    (await client.mcpList(tokens.a)).map((x) => x.name).sort(),
    ["delete_entry", "get_range", "get_settings", "get_today", "get_weights", "log_entry", "log_weight", "search_food", "undo_last", "update_target"],
    "MCP list is exactly the calories tools; the account otherwise works",
  );
  // And the stale row can still be cleaned up through the API.
  const off = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "expenses", enabled: false },
  });
  assert.equal(off.status, 200);
});

test("PATCH enabling a module whose module:<key> flag resolves off is refused (module_not_available)", async () => {
  const { db, client, tokens, sessions, users } = await setup({ withSessions: true });
  // Define a gate flag for tasks, default OFF, the way migration 0019
  // gates recipes (#166): the refusal must apply to ANY gated module,
  // not just recipes. Inserted before any request so the flag
  // definitions cache starts out seeing it.
  const now = new Date().toISOString();
  await run(
    db,
    "INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES ('module:tasks', NULL, 0, ?, ?)",
    now, now,
  );

  const r = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "tasks", enabled: true },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "module_not_available");
  const rows = await all(
    db, "SELECT enabled FROM core_user_tools WHERE user_id = ? AND tool_key = 'tasks'", users.a.id,
  );
  assert.deepEqual(rows, [], "no enablement row was stored");

  // The catalogue reports the gate: tasks is unavailable (and so
  // effectively disabled) for this user, while ungated modules stay
  // available — the /tools page renders the gated switch inert.
  const gated = byKey((await client.req("GET", "/api/v1/modules", { token: tokens.a })).json.modules);
  assert.equal(gated.tasks.available, false);
  assert.equal(gated.tasks.enabled, false);
  assert.equal(gated.calories.available, true);

  // The gated-off module is not named in the MCP initialize
  // instructions either: /tools cannot enable it, so the instructions
  // must not send an agent there for it.
  const init = await client.mcp(tokens.a, "initialize", { protocolVersion: "2025-03-26" });
  assert.ok(!init.json.result.instructions.includes("tasks"), "gated-off module is not named");
  assert.ok(init.json.result.instructions.includes("calories"), "ungated modules are still named");

  // Disabling stays allowed while the gate is closed.
  const off = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "tasks", enabled: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.module.enabled, false);
  assert.equal(off.json.module.available, false, "the entry still reports the closed gate");

  // Ungated modules are unaffected by the new flag's existence.
  const ok = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "maintenance", enabled: true },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.module.enabled, true);

  // A user target ON opens the gate for that user: enabling works.
  const flag = await first(db, "SELECT id FROM core_flags WHERE key = 'module:tasks'");
  await run(
    db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (?, 'user', ?, NULL, NULL, 1, ?)`,
    flag.id, users.a.id, now,
  );
  const on = await client.req("PATCH", "/api/v1/modules", {
    session: sessions.a, body: { key: "tasks", enabled: true },
  });
  assert.equal(on.status, 200);
  assert.equal(on.json.module.enabled, true);
  assert.equal(on.json.module.available, true);
  const open = byKey((await client.req("GET", "/api/v1/modules", { token: tokens.a })).json.modules);
  assert.equal(open.tasks.available, true, "the catalogue reports the gate open for this user");
  assert.equal(open.tasks.enabled, true);
});
