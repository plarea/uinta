// The declarative route table (issues #56 and #39): every route states
// its auth class, and these tests pin the consequences.
//   - the EXACT set of public routes (adding a public route is a
//     deliberate edit to this file, never a side effect of where a
//     branch sits);
//   - the whole core route table (method, path, class);
//   - per auth class, which credential kinds are accepted and which are
//     rejected, exercised through every route in the table;
//   - no two routes claim the same request, so the match never depends
//     on table order;
//   - fallbacks for unknown paths and the TEST_OUTBOX-only route.
//
// Credential kinds exercised: none, a valid tb_ token, an OAuth token
// with the toolbox scope, an OAuth token WITHOUT it, an OAuth token for
// another audience, and a browser session (with and without the
// X-Toolbox-Page header). OAuth is simulated through a stub of the
// provider helper the app unwraps tokens with (the real provider is
// covered end to end in tests/oauth.test.js).

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, sessionCookie } from "./helpers.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { run } from "../src/core/db.js";
import { matchRoutes, defineRoutes, compilePath, AUTH_CLASSES, ACCEPTS } from "../src/core/routes.js";
import { audienceIsResource, resourceFromEnv, scopeList } from "../src/core/resource.js";

const BASE = "https://toolbox.txe.app";

// An env whose OAUTH_PROVIDER.unwrapToken knows a few fixed tokens, all
// for user `userId`.
function oauthEnv(userId, extra = {}, uid = undefined) {
  const grants = {
    oauth_ok: { scope: ["toolbox", "offline_access"], audience: BASE },
    oauth_string_scope: { scope: "toolbox", audience: BASE },
    oauth_noscope: { scope: ["offline_access"], audience: BASE },
    oauth_noaud: { scope: ["toolbox"], audience: undefined },
    oauth_wrong_aud: { scope: ["toolbox"], audience: "https://staging.toolbox.txe.app" },
  };
  return {
    APP_BASE_URL: BASE,
    OAUTH_PROVIDER: {
      async unwrapToken(token) {
        const g = grants[token];
        if (!g) return null;
        return { userId: String(userId), scope: g.scope, audience: g.audience, grant: { props: { userId: String(userId), uid } } };
      },
    },
    ...extra,
  };
}

async function build(extra = {}) {
  // Users are created by setup(); a is promoted to admin so that
  // "accepted" on admin routes is distinguishable from a 404.
  const probe = await setup({ withSessions: true });
  await run(probe.db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", probe.users.a.id);
  // Rebuild the app on the same DB with the OAuth stub in env.
  const { createApp } = await import("../src/index.js");
  const app = createApp({ db: probe.db, foodProviders: [], env: { ...oauthEnv(probe.users.a.id, {}, probe.users.a.uid), ...extra } });
  return { ...probe, app };
}

function sampleFor(route) {
  let path = route.path;
  if (path.startsWith("^")) {
    path = path.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/").replace(/\(\[\^\/\]\+\)/g, "x");
  } else {
    path = path.replace(/:\w+/g, "x").replace(/\/\*$/, "/x");
  }
  return path;
}

function methodFor(route) {
  if (route.method !== "*") return route.method;
  return route.path === "/mcp" ? "POST" : "GET";
}

async function call(app, route, creds = {}) {
  const method = methodFor(route);
  const headers = {};
  if (creds.bearer) headers.authorization = `Bearer ${creds.bearer}`;
  if (creds.cookie) headers.cookie = creds.cookie;
  if (creds.page && method !== "GET") headers["x-toolbox-page"] = "1";
  const hasBody = method !== "GET" && method !== "DELETE";
  if (hasBody) headers["content-type"] = "application/json";
  const res = await app.handle(new Request(`http://test${sampleFor(route)}`, {
    method,
    headers,
    body: hasBody ? (route.path === "/mcp" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) : "{}") : undefined,
  }));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, headers: res.headers };
}

// Auth passed (whatever the handler then said): not an auth refusal.
const passed = (r) => r.status !== 401 && r.status !== 403;

async function freshSession(db, { admin = false } = {}) {
  const user = await createUser(db, { name: "Fresh", email: `fresh-${crypto.randomUUID()}@example.com` });
  if (admin) await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  return { user, cookie: await sessionCookie(db, user.id) };
}

// ---------- the pinned tables ----------

test("PINNED: the exact set of public routes", async () => {
  const { app } = await build();
  const publicRoutes = app.routes.describe().filter((r) => r.auth.includes("public"))
    .map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(publicRoutes, [
    "GET /health",
    "POST /auth/magic-link",
    "GET /auth/verify",
    "POST /auth/verify",
    "POST /invite/:token/accept",
    "GET /invite/:token",
    "POST /auth/logout",
    "GET /",
    "GET /account",
    "GET /tools",
    "GET /connect",
    "GET /admin",
    "GET /docs",
    "GET /llms.txt",
  ], "adding a public route is a deliberate, reviewed change to this list");
});

test("PINNED: GET /__test__/outbox is public ONLY when TEST_OUTBOX=1 on a non-production origin", async () => {
  const off = await build();
  assert.ok(!off.app.routes.describe().some((r) => r.path === "/__test__/outbox"));
  const unset = await off.app.handle(new Request("http://test/__test__/outbox?email=a@example.com"));
  assert.equal(unset.status, 401, "without the var the path is just an unknown route");

  // TEST_OUTBOX=1 alone is not enough: the runtime guard (#55) keeps
  // the route off on the production origin.
  const prod = await build({ TEST_OUTBOX: "1", APP_BASE_URL: "https://toolbox.txe.app" });
  assert.ok(!prod.app.routes.describe().some((r) => r.path === "/__test__/outbox"));

  const on = await build({ TEST_OUTBOX: "1", APP_BASE_URL: "https://staging.toolbox.txe.app" });
  const publicRoutes = on.app.routes.describe().filter((r) => r.auth.includes("public"))
    .map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(publicRoutes.filter((r) => r.includes("outbox")), ["GET /__test__/outbox"]);
  assert.equal(publicRoutes.length, 15);
});

test("PINNED: the core (non-module) routes and their auth classes", async () => {
  const { app } = await build();
  const core = app.routes.describe().filter((r) => !r.auth.includes("public"))
    .filter((r) => !r.path.startsWith("^"))
    .map((r) => `${r.method} ${r.path} [${r.auth.join("|")}]`);
  assert.deepEqual(core, [
    "* /api/v1/admin/* [admin]",
    "* /api/v1/account/* [session]",
    "PATCH /api/v1/modules [session]",
    "GET /api/v1/tokens [session]",
    "POST /api/v1/tokens [session]",
    "DELETE /api/v1/tokens/:id [session]",
    "GET /api/v1/modules [session|data]",
    "GET /api/v1/flags [session|data]",
    "* /mcp [data]",
    "GET /api/v1/tools [data]",
    "POST /api/v1/feedback [data]",
  ]);
  // Every module route is registered through the same table as `data`.
  const moduleRoutes = app.routes.describe().filter((r) => r.path.startsWith("^"));
  assert.ok(moduleRoutes.length >= 30, `module routes registered (${moduleRoutes.length})`);
  assert.ok(moduleRoutes.every((r) => r.auth.length === 1 && r.auth[0] === "data"));
});

test("PINNED: the OAuth connection endpoints (#76) are session-class, through the account route", async () => {
  const { app } = await build();
  for (const [method, path] of [
    ["GET", "/api/v1/account/connections"],
    ["DELETE", "/api/v1/account/connections/AAAAAAAAAAAAAAAA"],
    ["POST", "/api/v1/account/sessions/revoke-all"],
  ]) {
    const claimants = matchRoutes(app.routes.table, method, path);
    assert.equal(claimants.length, 1, `${method} ${path} has exactly one route`);
    assert.equal(claimants[0].route.path, "/api/v1/account/*");
    assert.deepEqual(claimants[0].route.auth, ["session"], `${method} ${path} accepts the session cookie only`);
  }
});

test("no two routes claim the same request (matching never depends on table order)", async () => {
  const { app } = await build();
  const routes = app.routes.table;
  for (const route of routes) {
    const path = sampleFor(route);
    const method = methodFor(route);
    const claimants = matchRoutes(routes, method, path);
    assert.equal(claimants.length, 1,
      `${method} ${path} is claimed by ${claimants.map((c) => `${c.route.method} ${c.route.path}`).join(" and ")}`);
  }
});

test("defineRoutes rejects a missing, unknown, or conflicting auth class", () => {
  const h = () => null;
  assert.throws(() => defineRoutes([{ method: "GET", path: "/x", handler: h }]), /auth must be/);
  assert.throws(() => defineRoutes([{ method: "GET", path: "/x", auth: "root", handler: h }]), /auth must be/);
  assert.throws(() => defineRoutes([{ method: "GET", path: "/x", auth: ["public", "data"], handler: h }]), /public cannot/);
  assert.throws(() => defineRoutes([{ method: "GET", path: "/x", auth: ["admin", "session"], handler: h }]), /admin cannot/);
  assert.throws(() => defineRoutes([{ method: "GET", path: "/x", auth: "data" }]), /handler is required/);
  assert.deepEqual([...AUTH_CLASSES], ["public", "session", "data", "admin"]);
  assert.deepEqual(ACCEPTS.data, ["tb_token", "oauth_token"]);
  assert.deepEqual(ACCEPTS.session, ["session"]);
});

test("compilePath: params, exact paths, and prefix wildcards", () => {
  assert.ok(compilePath("/a/:id").test("/a/1"));
  assert.ok(!compilePath("/a/:id").test("/a/1/2"));
  assert.ok(!compilePath("/a/:id").test("/a"));
  const star = compilePath("/api/v1/admin/*");
  assert.ok(star.test("/api/v1/admin"));
  assert.ok(star.test("/api/v1/admin/users"));
  assert.ok(!star.test("/api/v1/administrator"));
  assert.ok(compilePath("/a.b").test("/a.b") && !compilePath("/a.b").test("/axb"));
});

// ---------- credential matrix per class ----------

test("class session: ONLY the session cookie (+ page header on writes); every bearer kind is refused", async () => {
  const { app, db, tokens } = await build();
  const routes = app.routes.table.filter((r) => r.auth.length === 1 && r.auth[0] === "session");
  assert.ok(routes.length >= 5);
  for (const route of routes) {
    const label = `${methodFor(route)} ${sampleFor(route)}`;
    for (const bearer of [tokens.a, "oauth_ok", "oauth_noscope", "oauth_wrong_aud"]) {
      const r = await call(app, route, { bearer });
      assert.equal(r.status, 401, `${label} with bearer ${bearer.slice(0, 8)}`);
      assert.equal(r.json.error.code, "unauthorized");
    }
    assert.equal((await call(app, route, {})).status, 401, `${label} anonymous`);
    // A bearer plus a LIVE session: the session is what counts, the
    // bearer adds nothing and never substitutes for it.
    const { cookie } = await freshSession(db);
    const ok = await call(app, route, { cookie, page: true, bearer: "oauth_noscope" });
    assert.ok(passed(ok), `${label} with a session (got ${ok.status})`);
    if (methodFor(route) !== "GET") {
      const { cookie: c2 } = await freshSession(db);
      const noHeader = await call(app, route, { cookie: c2, page: false });
      assert.equal(noHeader.status, 403, `${label} cookie write without X-Toolbox-Page`);
      assert.equal(noHeader.json.error.code, "csrf_check_failed");
    }
  }
});

test("class data: tb_ and OAuth(toolbox, this audience); no session, no scope-less or foreign-audience token", async () => {
  const { app, tokens, sessions } = await build();
  const routes = app.routes.table.filter((r) => r.auth.length === 1 && r.auth[0] === "data");
  assert.ok(routes.length > 30);
  for (const route of routes) {
    const label = `${methodFor(route)} ${sampleFor(route)}`;
    assert.ok(passed(await call(app, route, { bearer: tokens.a })), `${label} tb_`);
    assert.ok(passed(await call(app, route, { bearer: "oauth_ok" })), `${label} OAuth toolbox`);
    assert.ok(passed(await call(app, route, { bearer: "oauth_string_scope" })), `${label} OAuth, space-separated scope form`);

    const noScope = await call(app, route, { bearer: "oauth_noscope" });
    assert.equal(noScope.status, 403, `${label} OAuth without toolbox`);
    assert.equal(noScope.json.error.code, "insufficient_scope");
    assert.ok((noScope.headers.get("www-authenticate") ?? "").includes('error="insufficient_scope"'));

    assert.equal((await call(app, route, { bearer: "oauth_wrong_aud" })).status, 401, `${label} foreign audience`);
    assert.equal((await call(app, route, { bearer: "oauth_noaud" })).status, 401, `${label} unbound audience`);
    assert.equal((await call(app, route, { bearer: "tb_bogus" })).status, 401, `${label} unknown tb_`);
    assert.equal((await call(app, route, {})).status, 401, `${label} anonymous`);
    assert.equal((await call(app, route, { cookie: sessions.a, page: true })).status, 401, `${label} session cookie alone`);
  }
});

test("class session|data (modules, flags reads): data credentials AND the session; scope-less OAuth still refused", async () => {
  const { app, tokens, sessions } = await build();
  const routes = app.routes.table.filter((r) => r.auth.length === 2);
  assert.deepEqual(routes.map((r) => r.path).sort(), ["/api/v1/flags", "/api/v1/modules"]);
  for (const route of routes) {
    const label = sampleFor(route);
    assert.ok(passed(await call(app, route, { bearer: tokens.a })), `${label} tb_`);
    assert.ok(passed(await call(app, route, { bearer: "oauth_ok" })), `${label} OAuth toolbox`);
    assert.ok(passed(await call(app, route, { cookie: sessions.a })), `${label} session`);
    assert.equal((await call(app, route, { bearer: "oauth_noscope" })).status, 403, `${label} OAuth without toolbox`);
    assert.equal((await call(app, route, { bearer: "oauth_wrong_aud" })).status, 401, `${label} foreign audience`);
    assert.equal((await call(app, route, {})).status, 401, `${label} anonymous`);
  }
});

test("class admin: session + is_admin only; no bearer of any kind, even the admin's own", async () => {
  const { app, db, users, tokens } = await build();
  const routes = app.routes.table.filter((r) => r.auth.includes("admin"));
  assert.equal(routes.length, 1);
  const route = routes[0];
  // users.a is the admin; its tb_ and OAuth tokens are valid data credentials.
  for (const bearer of [tokens.a, "oauth_ok"]) {
    assert.equal((await call(app, route, { bearer })).status, 401, `admin route with bearer ${bearer.slice(0, 8)}`);
  }
  assert.equal((await call(app, route, {})).status, 401, "anonymous");
  const adminSession = await freshSession(db, { admin: true });
  assert.ok(passed(await call(app, route, { cookie: adminSession.cookie })), "admin session");
  const userSession = await freshSession(db);
  assert.equal((await call(app, route, { cookie: userSession.cookie })).status, 404,
    "non-admin session: the admin surface does not confirm its own existence");
  assert.ok(users.a.id);
});

test("class public: reachable with no credential, and a credential changes nothing", async () => {
  const { app, tokens } = await build();
  const health = app.routes.table.find((r) => r.path === "/health");
  assert.equal((await call(app, health, {})).status, 200);
  assert.equal((await call(app, health, { bearer: "tb_bogus" })).status, 200, "a bad token on a public route is ignored");
  assert.equal((await call(app, health, { bearer: tokens.a })).status, 200);
  for (const path of ["/docs", "/llms.txt", "/", "/tools", "/connect"]) {
    const r = await app.handle(new Request(`http://test${path}`));
    assert.equal(r.status, 200, path);
  }
});

// ---------- fallbacks ----------

test("unknown paths: 401 without a credential, a 404 route_not_found with one", async () => {
  const { app, tokens } = await build();
  for (const path of ["/nope", "/api/v1/nope", "/api/v1/tasks/lists/a/b/c"]) {
    const anon = await app.handle(new Request(`http://test${path}`));
    assert.equal(anon.status, 401, `${path} anonymous`);
    const authed = await app.handle(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${tokens.a}` } }));
    assert.equal(authed.status, 404, `${path} authenticated`);
    assert.equal((await authed.json()).error.code, "route_not_found");
  }
  // A wrong method on a known path is the same unknown-route answer.
  const wrong = await app.handle(new Request("http://test/api/v1/today", {
    method: "DELETE", headers: { authorization: `Bearer ${tokens.a}` },
  }));
  assert.equal(wrong.status, 404);
});

test("module routes keep the module-enablement gate behind the data class", async () => {
  const { app, tokens } = await build();
  // User c has nothing enabled: authenticated, then 404 tool_not_enabled.
  const c = await app.handle(new Request("http://test/api/v1/tasks/lists", {
    headers: { authorization: `Bearer ${tokens.c}` },
  }));
  assert.equal(c.status, 404);
  assert.equal((await c.json()).error.code, "tool_not_enabled");
});

test("the OAuth wrapper's handleAuthed only serves data-class routes", async () => {
  const { app, users } = await build();
  const user = { id: users.a.id, name: "Tyler", email: null, is_admin: 1 };
  const ok = await app.handleAuthed(new Request("http://test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }), user);
  assert.equal(ok.status, 200);
  for (const [method, path] of [["POST", "/api/v1/tokens"], ["GET", "/api/v1/admin/users"], ["DELETE", "/api/v1/account"], ["GET", "/"]]) {
    const r = await app.handleAuthed(new Request(`http://test${path}`, { method }), user);
    assert.equal(r.status, 403, `${method} ${path} through the provider's API handler`);
  }
});

// ---------- scope / audience helpers ----------

test("scopeList and audienceIsResource normalize every shape and fail closed", () => {
  assert.deepEqual(scopeList(["toolbox", "offline_access"]), ["toolbox", "offline_access"]);
  assert.deepEqual(scopeList("toolbox  offline_access"), ["toolbox", "offline_access"]);
  assert.deepEqual(scopeList(undefined), []);
  assert.deepEqual(scopeList(null), []);
  assert.deepEqual(scopeList({ toolbox: true }), []);
  assert.deepEqual(scopeList([1, "toolbox"]), ["toolbox"]);
  assert.ok(!scopeList("toolbox_admin").includes("toolbox"), "no substring matching");

  assert.equal(audienceIsResource(BASE, BASE), true);
  assert.equal(audienceIsResource(`${BASE}/`, BASE), true);
  assert.equal(audienceIsResource([`${BASE}`, "https://other"], BASE), true);
  assert.equal(audienceIsResource(undefined, BASE), false);
  assert.equal(audienceIsResource("https://other.example", BASE), false);
  assert.equal(audienceIsResource([], BASE), false);

  // No production fallback (#80): a missing APP_BASE_URL is a config error.
  assert.throws(() => resourceFromEnv({}), { name: "ConfigError", variable: "APP_BASE_URL" });
  assert.equal(resourceFromEnv({ APP_BASE_URL: BASE }), BASE);
  assert.equal(resourceFromEnv({ APP_BASE_URL: "https://staging.toolbox.txe.app/" }), "https://staging.toolbox.txe.app");
});

test("a tb_ token minted by a session works on the data plane only", async () => {
  const { app, db, users } = await build();
  const { cookie } = await freshSession(db);
  const mint = await app.handle(new Request("http://test/api/v1/tokens", {
    method: "POST",
    headers: { cookie, "x-toolbox-page": "1", "content-type": "application/json" },
    body: JSON.stringify({ label: "agent" }),
  }));
  assert.equal(mint.status, 201);
  const { token } = await mint.json();
  const mintAgain = await app.handle(new Request("http://test/api/v1/tokens", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-toolbox-page": "1" },
    body: JSON.stringify({ label: "child" }),
  }));
  assert.equal(mintAgain.status, 401, "a minted token cannot mint more tokens");
  assert.ok(await issueToken(db, users.a.id, "x"));
});
