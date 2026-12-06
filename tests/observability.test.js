// Observability (issue #20):
//   - every authenticated REST and MCP request lands in core_request_log
//     (metadata only — bodies and token material never appear);
//   - error responses carry their request_id, and the log row is
//     findable by it; failed-auth attempts are logged with user NULL;
//   - admin endpoints: admin reads all of them, non-admin gets 404,
//     anonymous gets 401; ADMIN_EMAIL promotes at magic-link sign-in;
//   - overview/usage aggregation math on seeded rows;
//   - daily call cap: 429 past the cap, admins exempt, yesterday's
//     calls do not count (Denver-day window);
//   - kill switches: service_paused blocks API/MCP but not admin or
//     /health; signups_enabled=false refuses new accounts at verify
//     but existing users still sign in;
//   - the daily job rolls yesterday into core_usage_daily (idempotent,
//     unauthenticated rows excluded) and prunes rows older than 90 days,
//     plus retention pruning for sessions, magic links, the test outbox,
//     and dead invites (issue #52);
//   - /admin page: session-gated, admin only, 404 for everyone else.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { sessionCookie, setup, testEnv, RITZ } from "./helpers.js";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createApp, registry } from "../src/index.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { all, first, run } from "../src/core/db.js";
import { addDays, denverDate, denverDayRangeUtc, denverDayStartUtc } from "../src/core/time.js";
import {
  countUserCallsToday, getSettings, logRequest, parseSettings,
  runDailyMaintenance, setSetting, SETTINGS_CACHE_TTL_MS,
} from "../src/core/observability.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

// An admin account made directly in the DB (the ADMIN_EMAIL promotion
// path has its own test below).
async function makeAdmin(db, email = "admin@example.com") {
  const user = await createUser(db, { name: "Admin", email });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  const token = await issueToken(db, user.id, "test");
  // Admin endpoints are session-only (issue #39); the tb_ token stays
  // for the data plane (e.g. the daily-cap exemption) and to prove it
  // is refused on admin routes.
  return { user: { ...user, is_admin: 1 }, token, session: await sessionCookie(db, user.id) };
}

async function logRows(db, where = "", ...args) {
  return all(db, `SELECT * FROM core_request_log ${where} ORDER BY id`, ...args);
}

async function seedLog(db, { userId = 1, surface = "rest", name = "GET /api/v1/tools", module = null, status = 200, errorCode = null, errorMessage = null, ts }) {
  await run(
    db,
    `INSERT INTO core_request_log (request_id, ts, user_id, surface, name, module, status, duration_ms, error_code, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    crypto.randomUUID(), ts, userId, surface, name, module, status, 5, errorCode, errorMessage,
  );
}

// A timestamp inside the given Denver date, offset by `offset`. For a
// past date that is noon UTC plus `offset` minutes (noon UTC is always
// the same Denver calendar date). For TODAY it is the start of the Denver
// day plus `offset` milliseconds: the overview counts today's rows only
// up to "now", and noon UTC is still in the future for the first five
// hours of the Denver day (00:00 to 05:00), which made the aggregation
// tests fail in that window.
function denverTs(dateStr, offset = 0) {
  if (dateStr === denverDate()) return new Date(Date.parse(denverDayStartUtc(dateStr)) + offset).toISOString();
  return new Date(new Date(`${dateStr}T12:00:00.000Z`).getTime() + offset * 60000).toISOString();
}

test("request log: REST and MCP calls are logged; error responses carry request_id", async () => {
  const { db, client, tokens, users } = await setup();

  const ok = await client.req("GET", "/api/v1/tools", { token: tokens.a });
  assert.equal(ok.status, 200);
  const mcp = await client.mcpCall(tokens.a, "get_today", {});
  assert.ok(mcp && typeof mcp === "object");

  // A failing REST call: tasks is not enabled for A.
  const err = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.equal(err.status, 404);
  assert.equal(err.json.error.code, "tool_not_enabled");
  const requestId = err.json.error.request_id;
  assert.ok(requestId, "error response carries request_id");

  const rows = await logRows(db, "WHERE user_id = ?", users.a.id);
  const byName = new Map(rows.map((r) => [r.name, r]));
  assert.equal(byName.get("GET /api/v1/tools").status, 200);
  assert.equal(byName.get("GET /api/v1/tools").surface, "rest");
  assert.equal(byName.get("get_today").surface, "mcp");
  assert.equal(byName.get("get_today").module, "calories");
  const errRow = rows.find((r) => r.request_id === requestId);
  assert.ok(errRow, "log row findable by the quoted request_id");
  assert.equal(errRow.status, 404);
  assert.equal(errRow.error_code, "tool_not_enabled");
});

test("request log: bodies and token material never reach the log", async () => {
  const { db, client, tokens } = await setup();
  const secretDesc = "ZZSECRETZX tuna melt deluxe";
  const created = await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...RITZ, description: secretDesc },
  });
  assert.equal(created.status, 201);
  const rows = await logRows(db);
  assert.ok(rows.length >= 1);
  const everything = JSON.stringify(rows);
  assert.ok(!everything.includes("ZZSECRETZX"), "request body content is not logged");
  assert.ok(!everything.includes(tokens.a), "bearer tokens are not logged");
  assert.ok(!everything.includes("Ritz"), "response body content is not logged");
});

test("request log: failed-auth attempts are logged with a null user", async () => {
  const { db, app } = await setup();
  const res = await app.handle(new Request("http://test/api/v1/tools", {
    headers: { authorization: "Bearer tb_deadbeef" },
  }));
  assert.equal(res.status, 401);
  const body = JSON.parse(await res.text());
  assert.ok(body.error.request_id, "401 carries request_id");
  const rows = await logRows(db, "WHERE user_id IS NULL");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 401);
  assert.equal(rows[0].error_code, "unauthorized");
  assert.equal(rows[0].request_id, body.error.request_id);
});

test("admin endpoints: admin reads all five; non-admin 404; anonymous 401", async () => {
  const { db, client, tokens } = await setup();
  const { token: adminBearer, session: adminToken } = await makeAdmin(db);
  const userSession = await sessionCookie(db, 1);

  for (const path of ["/api/v1/admin/overview", "/api/v1/admin/errors", "/api/v1/admin/usage", "/api/v1/admin/users", "/api/v1/admin/settings"]) {
    const asAdmin = await client.req("GET", path, { session: adminToken });
    assert.equal(asAdmin.status, 200, `admin GET ${path}`);
    const asUser = await client.req("GET", path, { session: userSession });
    assert.equal(asUser.status, 404, `non-admin GET ${path} is 404`);
    const asBearer = await client.req("GET", path, { token: adminBearer });
    assert.equal(asBearer.status, 401, `admin's own bearer token GET ${path} is refused`);
    const anon = await client.req("GET", path, {});
    assert.equal(anon.status, 401, `anonymous GET ${path} is 401`);
  }

  const patched = await client.req("PATCH", "/api/v1/admin/settings", {
    session: adminToken, body: { daily_call_cap: 1234 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.settings.daily_call_cap, 1234);
  const badPatch = await client.req("PATCH", "/api/v1/admin/settings", {
    session: adminToken, body: { nope: true },
  });
  assert.equal(badPatch.status, 400);
});

test("signups fail closed on a fresh database (#47)", async () => {
  // No setup() opt-in: migrations only, exactly what a new deployment
  // gets. The setting must read false and a brand-new account must be
  // refused at verify with signups_disabled.
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  assert.equal(parseSettings(await getSettings(db)).signups_enabled, false);

  const sent = [];
  const env = testEnv({ EMAIL: { async send(msg) { sent.push(msg); } } });
  const app = createApp({ db, env, foodProviders: [] });
  const raw = async (method, path, body) => app.handle(new Request(`http://test${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));

  await raw("POST", "/auth/magic-link", { email: "newcomer@example.com" });
  const token = /token=(ml_[0-9a-f]+)/.exec(sent[0].text)[1];
  // GET only shows the confirmation page (#44); the POST redeems.
  const verify = await raw("POST", "/auth/verify", { token });
  assert.equal(verify.status, 403);
  assert.equal(JSON.parse(await verify.text()).error.code, "signups_disabled");
});

test("migration 0013 flips only the untouched 0007 seed row (#47)", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = new URL("../migrations", import.meta.url).pathname;
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const preFix = files.filter((f) => f !== "0013_signups_default_closed.sql");
  const fix = await readFile(`${dir}/0013_signups_default_closed.sql`, "utf8");
  // The exact pre-0013 state of an existing deployment: every earlier
  // migration applied, 0013 not yet run.
  async function preFixDb() {
    const db = createLocalDb(":memory:");
    for (const f of preFix) db.exec(await readFile(`${dir}/${f}`, "utf8"));
    return db;
  }

  // Fresh database: the 0007 seed says 'true'; 0013 must close it.
  const fresh = await preFixDb();
  fresh.exec(fix);
  assert.equal(parseSettings(await getSettings(fresh)).signups_enabled, false);

  // Owner-set database: a value written through setSetting (real
  // timestamp) must survive 0013 untouched, in either direction.
  const owned = await preFixDb();
  await setSetting(owned, "signups_enabled", "true");
  owned.exec(fix);
  assert.equal(parseSettings(await getSettings(owned)).signups_enabled, true);
});

test("admin promotion: the ADMIN_EMAIL account becomes admin at sign-in", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  // #47: fresh databases fail closed; this test signs in a brand-new
  // account, so it enables signups explicitly.
  await setSetting(db, "signups_enabled", "true");
  const sent = [];
  const env = testEnv({
    EMAIL: { async send(msg) { sent.push(msg); } },
    ADMIN_EMAIL: "owner@example.com",
  });
  const app = createApp({ db, env, foodProviders: [] });
  const raw = async (method, path, body) => app.handle(new Request(`http://test${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));

  await raw("POST", "/auth/magic-link", { email: "owner@example.com" });
  const token = /token=(ml_[0-9a-f]+)/.exec(sent[0].text)[1];
  const verify = await raw("POST", "/auth/verify", { token });
  assert.equal(verify.status, 200);
  const { token: apiToken } = JSON.parse(await verify.text());
  const adminCookie = verify.headers.get("set-cookie").split(";")[0];
  const user = await first(db, "SELECT * FROM core_users WHERE email = ?", "owner@example.com");
  assert.equal(user.is_admin, 1);
  const overview = await raw("GET", "/api/v1/admin/overview");
  assert.equal(overview.status, 401, "no token, no admin");
  const withToken = await app.handle(new Request("http://test/api/v1/admin/overview", {
    headers: { authorization: `Bearer ${apiToken}` },
  }));
  assert.equal(withToken.status, 401, "a bearer token is not an admin credential");
  const withSession = await app.handle(new Request("http://test/api/v1/admin/overview", {
    headers: { cookie: adminCookie },
  }));
  assert.equal(withSession.status, 200);

  // A different email on the same deployment is NOT promoted.
  await raw("POST", "/auth/magic-link", { email: "someone@example.com" });
  const token2 = /token=(ml_[0-9a-f]+)/.exec(sent[1].text)[1];
  await raw("POST", "/auth/verify", { token: token2 });
  const other = await first(db, "SELECT * FROM core_users WHERE email = ?", "someone@example.com");
  assert.equal(other.is_admin, 0);
});

test("overview aggregation math on seeded rows", async () => {
  const { db, client, users } = await setup();
  const { session: adminSession } = await makeAdmin(db);
  const today = denverDate();
  const yesterday = addDays(today, -1);
  // Today: A 3 calls (1 error), B 2 calls. Yesterday: A 5 calls (2 errors).
  for (let i = 0; i < 3; i++) {
    await seedLog(db, { userId: users.a.id, ts: denverTs(today, i), status: i === 0 ? 500 : 200, errorCode: i === 0 ? "internal_error" : null });
  }
  for (let i = 0; i < 2; i++) await seedLog(db, { userId: users.b.id, ts: denverTs(today, 10 + i) });
  for (let i = 0; i < 5; i++) {
    await seedLog(db, {
      userId: users.a.id, ts: denverTs(yesterday, i),
      name: "POST /api/v1/entries", module: "calories",
      status: i < 2 ? 400 : 201, errorCode: i < 2 ? "validation_error" : null,
    });
  }

  const r = await client.req("GET", "/api/v1/admin/overview", { session: adminSession });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.today, { calls: 5, errors: 1, active_users: 2 });
  assert.deepEqual(r.json.last_7d, { calls: 10, errors: 3, active_users: 2 });
  assert.deepEqual(r.json.last_30d, { calls: 10, errors: 3, active_users: 2 });
  const topErr = r.json.top_errors.find((e) => e.error_code === "validation_error");
  assert.equal(topErr.count, 2);
  assert.equal(topErr.name, "POST /api/v1/entries");
  const topUser = r.json.top_users[0];
  assert.equal(topUser.user_id, users.a.id);
  assert.equal(topUser.calls, 8);
});

test("usage aggregation: rollup rows plus today's live rows", async () => {
  const { db, client, users } = await setup();
  const { session: adminSession } = await makeAdmin(db);
  const today = denverDate();
  const yesterday = addDays(today, -1);
  await run(
    db,
    `INSERT INTO core_usage_daily (date, user_id, surface, name, module, calls, errors)
     VALUES (?, ?, 'rest', 'GET /api/v1/tasks', 'tasks', 10, 1), (?, ?, 'mcp', 'get_today', 'calories', 4, 0)`,
    yesterday, users.a.id, yesterday, users.a.id,
  );
  await seedLog(db, { userId: users.a.id, ts: denverTs(today), name: "GET /api/v1/tasks", module: "tasks" });

  const r = await client.req("GET", "/api/v1/admin/usage?days=30", { session: adminSession });
  assert.equal(r.status, 200);
  assert.equal(r.json.per_day.length, 30);
  const y = r.json.per_day.find((d) => d.date === yesterday);
  assert.deepEqual({ calls: y.calls, errors: y.errors }, { calls: 14, errors: 1 });
  const t = r.json.per_day.find((d) => d.date === today);
  assert.equal(t.calls, 1);
  const tasks = r.json.per_module.find((m) => m.module === "tasks");
  assert.equal(tasks.calls, 11);
  const tool = r.json.per_tool.find((x) => x.name === "get_today");
  assert.equal(tool.calls, 4);
  assert.equal(tool.surface, "mcp");
});

test("admin users view: enablement, 30d calls, last active", async () => {
  const { db, client, users } = await setup();
  const { session: adminSession } = await makeAdmin(db);
  const today = denverDate();
  await seedLog(db, { userId: users.a.id, ts: denverTs(today, 3) });
  await seedLog(db, { userId: users.a.id, ts: denverTs(today, 9) });

  const r = await client.req("GET", "/api/v1/admin/users", { session: adminSession });
  assert.equal(r.status, 200);
  const a = r.json.users.find((u) => u.id === users.a.id);
  assert.deepEqual(a.modules_enabled, ["calories"]);
  assert.equal(a.calls_last_30d, 2);
  assert.equal(a.last_active_at, denverTs(today, 9));
  assert.equal(a.is_admin, false);
  const admin = r.json.users.find((u) => u.email === "admin@example.com");
  assert.equal(admin.is_admin, true);
});

test("daily cap: 429 past the cap, admin exempt, yesterday does not count", async () => {
  const { db, client, tokens, users } = await setup();
  const { token: adminToken, session: adminSession } = await makeAdmin(db);
  const set = await client.req("PATCH", "/api/v1/admin/settings", {
    session: adminSession, body: { daily_call_cap: 2 },
  });
  assert.equal(set.status, 200);

  // Yesterday's calls (Denver) never count toward today's cap.
  const yesterday = addDays(denverDate(), -1);
  for (let i = 0; i < 5; i++) await seedLog(db, { userId: users.a.id, ts: denverTs(yesterday, i) });

  assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200);
  assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200);
  const third = await client.req("GET", "/api/v1/tools", { token: tokens.a });
  assert.equal(third.status, 429);
  assert.equal(third.json.error.code, "daily_cap_exceeded");
  assert.ok(third.json.error.request_id, "cap refusal carries request_id");

  // The admin is exempt from the cap.
  for (let i = 0; i < 4; i++) {
    assert.equal((await client.req("GET", "/api/v1/tools", { token: adminToken })).status, 200);
  }
});

test("kill switch: service_paused blocks API and MCP, not admin or health", async () => {
  const { db, client, tokens } = await setup();
  const { session: adminSession } = await makeAdmin(db);
  await client.req("PATCH", "/api/v1/admin/settings", { session: adminSession, body: { service_paused: true } });

  const api = await client.req("GET", "/api/v1/tools", { token: tokens.a });
  assert.equal(api.status, 503);
  assert.equal(api.json.error.code, "service_paused");
  assert.ok(api.json.error.request_id);
  const mcp = await client.mcp(tokens.a, "tools/list");
  assert.equal(mcp.status, 503);
  assert.equal(mcp.json.error.code, "service_paused");

  const admin = await client.req("GET", "/api/v1/admin/overview", { session: adminSession });
  assert.equal(admin.status, 200, "admin endpoints stay up while paused");
  const health = await client.req("GET", "/health", {});
  assert.equal(health.status, 200);

  // And the owner can unpause through the same exempt surface.
  const un = await client.req("PATCH", "/api/v1/admin/settings", { session: adminSession, body: { service_paused: false } });
  assert.equal(un.status, 200);
  assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200);
});

test("kill switch: signups disabled refuses new accounts, existing users still sign in", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  // #47: fresh databases fail closed now; phase one of this test
  // needs signups open, so it enables them explicitly.
  await setSetting(db, "signups_enabled", "true");
  const sent = [];
  const env = testEnv({ EMAIL: { async send(msg) { sent.push(msg); } } });
  const app = createApp({ db, env, foodProviders: [] });
  const raw = async (method, path, { body, headers = {} } = {}) => app.handle(new Request(`http://test${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  async function signIn(email) {
    const before = sent.length;
    await raw("POST", "/auth/magic-link", { body: { email } });
    assert.equal(sent.length, before + 1);
    const token = /token=(ml_[0-9a-f]+)/.exec(sent[sent.length - 1].text)[1];
    return raw("POST", "/auth/verify", { body: { token }, headers: { accept: "application/json" } });
  }

  // Existing user created while signups are open.
  assert.equal((await signIn("existing@example.com")).status, 200);
  const { user: adminUser, session: adminSession } = await makeAdmin(db);
  assert.ok(adminUser);
  const off = await raw("PATCH", "/api/v1/admin/settings", {
    body: { signups_enabled: false },
    headers: { cookie: adminSession, "x-toolbox-page": "1" },
  });
  assert.equal(off.status, 200);

  const refused = await signIn("newcomer@example.com");
  assert.equal(refused.status, 403);
  assert.equal(JSON.parse(await refused.text()).error.code, "signups_disabled");
  assert.equal(await first(db, "SELECT id FROM core_users WHERE email = ?", "newcomer@example.com"), null);

  const again = await signIn("existing@example.com");
  assert.equal(again.status, 200, "existing users still sign in");
});

test("daily job: rollup is idempotent, excludes unauthenticated, prunes >90d", async () => {
  const { db, users } = await setup();
  const today = denverDate();
  const yesterday = addDays(today, -1);
  const ancient = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();

  await seedLog(db, { userId: users.a.id, ts: denverTs(yesterday, 1), name: "GET /api/v1/tasks", module: "tasks" });
  await seedLog(db, { userId: users.a.id, ts: denverTs(yesterday, 2), name: "GET /api/v1/tasks", module: "tasks", status: 500, errorCode: "internal_error" });
  await seedLog(db, { userId: users.a.id, ts: denverTs(yesterday, 3), name: "get_today", surface: "mcp", module: "calories" });
  await seedLog(db, { userId: null, ts: denverTs(yesterday, 4), status: 401, errorCode: "unauthorized" });
  await seedLog(db, { userId: users.a.id, ts: ancient, name: "GET /api/v1/old" });
  await seedLog(db, { userId: users.a.id, ts: denverTs(today, 1), name: "GET /api/v1/tools" });

  const result = await runDailyMaintenance(db, new Date());
  assert.equal(result.rolled_up_date, yesterday);
  const rollup = await all(db, "SELECT * FROM core_usage_daily ORDER BY name");
  assert.equal(rollup.length, 2, "unauthenticated rows are not rolled up");
  const tasksRow = rollup.find((r) => r.name === "GET /api/v1/tasks");
  assert.equal(tasksRow.date, yesterday);
  assert.equal(tasksRow.calls, 2);
  assert.equal(tasksRow.errors, 1);

  // Re-running replaces rather than accumulates.
  await runDailyMaintenance(db, new Date());
  const again = await all(db, "SELECT * FROM core_usage_daily WHERE name = 'GET /api/v1/tasks'");
  assert.equal(again.length, 1);
  assert.equal(again[0].calls, 2);

  const remaining = await logRows(db);
  assert.ok(!remaining.some((r) => r.name === "GET /api/v1/old"), "rows older than 90 days are pruned");
  assert.ok(remaining.some((r) => r.name === "GET /api/v1/tools"), "recent rows survive the prune");
});

test("daily job: retention pruning for sessions, magic links, outbox, invites (fixed now)", async () => {
  const { db, users } = await setup();
  const NOW = new Date("2026-06-15T12:00:00.000Z");
  const ago = (days) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const ahead = (days) => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

  // core_sessions: 30-day grace after expiry or revocation.
  const seedSession = (id, { created, expires, revoked = null }) =>
    run(db, "INSERT INTO core_sessions (id, user_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)",
      id, users.a.id, `hash-${id}`, created, expires, revoked);
  await seedSession("s-live", { created: ago(1), expires: ahead(29) });
  await seedSession("s-expired-recent", { created: ago(40), expires: ago(10) });
  await seedSession("s-expired-old", { created: ago(70), expires: ago(40) });
  await seedSession("s-revoked-recent", { created: ago(20), expires: ahead(10), revoked: ago(5) });
  await seedSession("s-revoked-old", { created: ago(40), expires: ahead(10), revoked: ago(31) });

  // core_magic_links: deleted 7 days after creation.
  const seedLink = (id, created) =>
    run(db, "INSERT INTO core_magic_links (id, email, token_hash, created_at, expires_at, request_ip) VALUES (?, ?, ?, ?, ?, ?)",
      id, "someone@example.com", `hash-${id}`, created, created, "203.0.113.7");
  await seedLink("m-fresh", ago(1));
  await seedLink("m-inside", ago(6));
  await seedLink("m-old", ago(8));

  // core_test_outbox: deleted 1 day after creation.
  const seedOutbox = (id, created) =>
    run(db, "INSERT INTO core_test_outbox (id, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?)",
      id, "smoke@example.com", "Sign in", "link", created);
  await seedOutbox("o-fresh", ago(0.5));
  await seedOutbox("o-old", ago(2));

  // core_invites: 90 days after revocation, or 90 days after expiry when
  // never accepted. Accepted invites are kept (account provenance).
  const seedInvite = (id, { created, expires, accepted = null, revoked = null }) =>
    run(db, `INSERT INTO core_invites (id, email, token_hash, created_by, created_at, expires_at, accepted_at, accepted_user_id, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, "invitee@example.com", `hash-${id}`, users.a.id, created, expires, accepted, accepted ? users.b.id : null, revoked);
  await seedInvite("i-pending", { created: ago(5), expires: ahead(25) });
  await seedInvite("i-expired-recent", { created: ago(40), expires: ago(10) });
  await seedInvite("i-expired-old", { created: ago(130), expires: ago(100) });
  await seedInvite("i-revoked-recent", { created: ago(20), expires: ahead(10), revoked: ago(10) });
  await seedInvite("i-revoked-old", { created: ago(120), expires: ago(90), revoked: ago(95) });
  await seedInvite("i-accepted-old", { created: ago(130), expires: ago(100), accepted: ago(120) });

  const ids = async (table) => (await all(db, `SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);

  const result = await runDailyMaintenance(db, NOW);
  assert.equal(result.pruned_sessions, 2);
  assert.equal(result.pruned_magic_links, 1);
  assert.equal(result.pruned_test_outbox, 1);
  assert.equal(result.pruned_invites, 2);

  assert.deepEqual(await ids("core_sessions"), ["s-expired-recent", "s-live", "s-revoked-recent"]);
  assert.deepEqual(await ids("core_magic_links"), ["m-fresh", "m-inside"]);
  assert.deepEqual(await ids("core_test_outbox"), ["o-fresh"]);
  assert.deepEqual(await ids("core_invites"), ["i-accepted-old", "i-expired-recent", "i-pending", "i-revoked-recent"]);

  // Idempotent: a second run at the same `now` deletes nothing more.
  const again = await runDailyMaintenance(db, NOW);
  assert.equal(again.pruned_sessions, 0);
  assert.equal(again.pruned_magic_links, 0);
  assert.equal(again.pruned_test_outbox, 0);
  assert.equal(again.pruned_invites, 0);
  assert.deepEqual(await ids("core_sessions"), ["s-expired-recent", "s-live", "s-revoked-recent"]);
  assert.deepEqual(await ids("core_magic_links"), ["m-fresh", "m-inside"]);
  assert.deepEqual(await ids("core_test_outbox"), ["o-fresh"]);
  assert.deepEqual(await ids("core_invites"), ["i-accepted-old", "i-expired-recent", "i-pending", "i-revoked-recent"]);
});

test("/admin page: admin session renders; non-admin and anonymous get 404", async () => {
  const { db, app, users } = await setup();
  const { user: adminUser } = await makeAdmin(db);
  const get = (cookie) => app.handle(new Request("http://test/admin", {
    headers: cookie ? { cookie } : {},
  }));

  assert.equal((await get(null)).status, 404);
  const userSession = await createSession(db, users.a.id);
  assert.equal((await get(`__Host-tb_session=${userSession.token}`)).status, 404);

  const adminSession = await createSession(db, adminUser.id);
  const page = await get(`__Host-tb_session=${adminSession.token}`);
  assert.equal(page.status, 200);
  const text = await page.text();
  assert.ok(text.includes("Toolbox admin"));
  assert.ok(text.includes("Daily call cap per user"));
  assert.ok(text.includes("admin@example.com"));
});

test("admin overview reports whether email delivery is configured (issue #79)", async () => {
  const send = async () => {};
  for (const [env, configured] of [[{}, false], [{ EMAIL: { send } }, true]]) {
    const { db, app, client } = await setup({ env });
    const { user: adminUser } = await makeAdmin(db);
    // The admin API is session-only (#39).
    const session = await createSession(db, adminUser.id);
    const r = await client.req("GET", "/api/v1/admin/overview", { session: `tb_session=${session.token}` });
    assert.equal(r.status, 200);
    assert.equal(r.json.email_delivery_configured, configured);

    const page = await app.handle(new Request("http://test/admin", {
      headers: { cookie: `tb_session=${session.token}` },
    }));
    const text = await page.text();
    assert.equal(text.includes("Email delivery not configured"), !configured);
  }
});

test("denver day range: DST boundaries land on local midnights", async () => {
  // 2026-03-08 is the spring-forward day in America/Denver (MDT begins).
  const { start, end } = denverDayRangeUtc("2026-03-08");
  assert.equal(start, "2026-03-08T07:00:00.000Z"); // midnight MST
  assert.equal(end, "2026-03-09T06:00:00.000Z"); // midnight MDT (23h day)
  const fall = denverDayRangeUtc("2026-11-01"); // fall-back day
  assert.equal(fall.start, "2026-11-01T06:00:00.000Z"); // midnight MDT
  assert.equal(fall.end, "2026-11-02T07:00:00.000Z"); // midnight MST (25h day)
});

test("A6 (#59): a settings patch is atomic — an injected mid-batch failure applies nothing", async () => {
  const { db } = await setup();
  const { updateSettings, parseSettings, getSettings } = await import("../src/core/observability.js");
  const { badRequest } = await import("../src/core/errors.js");
  const before = parseSettings(await getSettings(db));
  const failingDb = {
    prepare: (sql) => db.prepare(sql),
    batch: (statements) => db.batch([
      ...statements,
      db.prepare("UPDATE table_that_does_not_exist SET value = 'x'").bind(),
    ]),
  };
  await assert.rejects(() =>
    updateSettings(failingDb, { signups_enabled: false, daily_call_cap: 42 }, badRequest));
  assert.deepEqual(parseSettings(await getSettings(db)), before, "no setting changed");
  // And a valid patch still applies whole.
  const after = await updateSettings(db, { signups_enabled: false, daily_call_cap: 42 }, badRequest);
  assert.equal(after.signups_enabled, false);
  assert.equal(after.daily_call_cap, 42);
});

// ---------- issue #51 (M8): per-request D1 overhead ----------

test("settings cache: same-isolate writes invalidate at once; outside writes lag at most the TTL, then the cache expires", async () => {
  const { db } = await setup();
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    // Prime the cache.
    assert.equal(parseSettings(await getSettings(db)).service_paused, false);

    // A write that bypasses this isolate's write paths (another
    // isolate, direct SQL) is NOT visible within the TTL — the
    // documented kill-switch lag.
    await run(db, "UPDATE core_settings SET value = 'true' WHERE key = 'service_paused'");
    assert.equal(parseSettings(await getSettings(db)).service_paused, false,
      "cached value is served within the TTL");

    // After the TTL the cache expires and the new value is read.
    mock.timers.tick(SETTINGS_CACHE_TTL_MS + 1);
    assert.equal(parseSettings(await getSettings(db)).service_paused, true,
      "expired cache re-reads the settings");

    // A write through setSetting (the admin path) invalidates
    // immediately: no TTL wait for the owner's own change.
    await setSetting(db, "service_paused", "false");
    assert.equal(parseSettings(await getSettings(db)).service_paused, false,
      "setSetting invalidates the cache in the same isolate");
  } finally {
    mock.timers.reset();
  }
});

test("kill switch lag is bounded by the settings TTL end to end", async () => {
  const { db, client, tokens } = await setup();
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200);
    // Pause behind the app's back (as another isolate's admin write
    // would appear here): still served from the cache within the TTL.
    await run(db, "UPDATE core_settings SET value = 'true' WHERE key = 'service_paused'");
    assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200,
      "pause not yet visible within the TTL");
    mock.timers.tick(SETTINGS_CACHE_TTL_MS + 1);
    const blocked = await client.req("GET", "/api/v1/tools", { token: tokens.a });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.json.error.code, "service_paused");
  } finally {
    mock.timers.reset();
  }
});

test("daily cap counter: maintained with the log, exact against it", async () => {
  const { db, client, tokens, users } = await setup();
  const today = denverDate();
  for (let i = 0; i < 3; i++) {
    assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200);
  }
  const counter = await first(db,
    "SELECT calls FROM core_usage_counter WHERE user_id = ? AND date = ?", users.a.id, today);
  assert.equal(counter.calls, 3, "counter row tracks the logged calls");
  const { start, end } = denverDayRangeUtc(today);
  const logged = await first(db,
    "SELECT COUNT(*) AS n FROM core_request_log WHERE user_id = ? AND ts >= ? AND ts < ?",
    users.a.id, start, end);
  assert.equal(counter.calls, logged.n, "counter equals the exact log count");
  assert.equal(await countUserCallsToday(db, users.a.id), 3);
});

test("daily cap counter: rows logged before the counter existed still count exactly", async () => {
  const { db, client, tokens, users } = await setup();
  const today = denverDate();
  // Pre-counter state: log rows with no counter row (the deploy-day
  // shape). The first cap read must count them in full and seed the
  // counter from the log.
  for (let i = 0; i < 4; i++) {
    await seedLog(db, { userId: users.a.id, ts: denverTs(today, i) });
  }
  assert.equal(await countUserCallsToday(db, users.a.id), 4, "seeded from the exact log count");
  const counter = await first(db,
    "SELECT calls FROM core_usage_counter WHERE user_id = ? AND date = ?", users.a.id, today);
  assert.equal(counter.calls, 4, "counter seeded");

  // Enforcement is exact against the seeded value: cap 5 leaves room
  // for exactly one more call.
  await setSetting(db, "daily_call_cap", "5");
  assert.equal((await client.req("GET", "/api/v1/tools", { token: tokens.a })).status, 200);
  const over = await client.req("GET", "/api/v1/tools", { token: tokens.a });
  assert.equal(over.status, 429);
  assert.equal(over.json.error.code, "daily_cap_exceeded");

  // Unauthenticated log rows never touch the counter.
  await logRequest(db, {
    request_id: crypto.randomUUID(), ts: new Date().toISOString(), user_id: null,
    surface: "rest", name: "GET /nope", module: null, status: 401,
    duration_ms: 1, error_code: "unauthorized", error_message: null,
  });
  const after = await first(db,
    "SELECT calls FROM core_usage_counter WHERE user_id = ? AND date = ?", users.a.id, today);
  assert.equal(after.calls, 6, "only the two app-logged calls were added (4 seeded + 2)");
});

// A db wrapper that records the SQL of every prepared statement, for
// the statement-budget test below.
function countingDb(raw, seen) {
  return {
    prepare(sql) { seen.push(sql.replace(/\s+/g, " ").trim()); return raw.prepare(sql); },
    batch: (stmts) => raw.batch(stmts),
    exec: (sql) => raw.exec(sql),
    close: () => raw.close(),
    _raw: raw._raw,
  };
}

test("statement budget: a warm tools/call runs no settings/flag-definition SELECT and no cap COUNT", async () => {
  const raw = createLocalDb(":memory:");
  await applyMigrations(raw, MIGRATIONS);
  const seen = [];
  const db = countingDb(raw, seen);
  await setSetting(db, "signups_enabled", "true");
  const user = await createUser(db, { id: 1, name: "Tyler" });
  await registry.setEnabled(db, user.id, "calories", true);
  const token = await issueToken(db, user.id, "test");
  const app = createApp({ db, foodProviders: [], env: testEnv() });
  const call = () => app.handle(new Request("http://test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_today", arguments: {} } }),
  }));

  assert.equal((await call()).status, 200); // warm-up: fills both caches, seeds the counter
  seen.length = 0;
  assert.equal((await call()).status, 200);

  const isSettings = (s) => /FROM core_settings/i.test(s);
  const isFlagDefs = (s) => /FROM core_flags/i.test(s);
  const isCapCount = (s) => /COUNT\(\*\).*FROM core_request_log/i.test(s);
  assert.equal(seen.filter(isSettings).length, 0, "settings served from the isolate cache");
  assert.equal(seen.filter(isFlagDefs).length, 0, "flag definitions served from the isolate cache");
  assert.equal(seen.filter(isCapCount).length, 0, "cap reads the counter, never a log COUNT");
  assert.equal(seen.filter((s) => /FROM core_usage_counter/i.test(s)).length, 1,
    "cap check is one primary-key counter read");
  // The pipeline overhead (everything except auth and the handler's
  // own queries): counter read + enablement read + the atomic
  // log/counter write pair — exactly 4 statements. Before #51 this
  // was 5, including a settings SELECT, a flag-definitions SELECT,
  // and a COUNT over the day's log rows.
  const overhead = seen.filter((s) =>
    /core_settings|core_request_log|core_usage_counter|core_user_tools|core_flags/i.test(s));
  const kinds = overhead.map((s) => {
    if (/INSERT INTO core_request_log/i.test(s)) return "log insert";
    if (/INSERT INTO core_usage_counter/i.test(s)) return "counter upsert";
    if (/FROM core_usage_counter/i.test(s)) return "counter read";
    if (/FROM core_user_tools/i.test(s)) return "enablement read";
    return `other: ${s}`;
  }).sort();
  assert.deepEqual(kinds, ["counter read", "counter upsert", "enablement read", "log insert"]);
});
