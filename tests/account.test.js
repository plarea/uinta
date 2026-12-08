// Limited UX (issue #26):
//   - GET /api/v1/account: auth matrix (bearer / session / anonymous)
//     and response shape.
//   - Account sessions API: list (current marked, no token material),
//     revoke (own / cross-tenant 404), revoke-all, CSRF guard.
//   - DELETE /api/v1/account: full cascade across core + module tables
//     and OAuth KV grants, tenant isolation, post-delete 401.
//   - Root page states: anonymous form, signed-in links, admin link
//     only for admins; /account redirects anonymous visitors to /.
//   - Restyled pages carry the shared stylesheet marker.
//   - Token last_used_at is stamped by authenticate().

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { createUser, sha256Hex } from "../src/core/auth.js";
import { createSession, validateNextPath } from "../src/core/sessions.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { all, first, run } from "../src/core/db.js";
import { TOOLBOX_CSS } from "../src/core/page-style.js";
import { PAGE_ASSETS } from "../src/core/page-assets-content.js";
import { deleteUserAccount, CORE_USER_DATA_TABLES, USER_DATA_TABLES_ALLOWLIST } from "../src/core/account.js";
import { registry } from "../src/index.js";

// A5 (#58): the full deletion set is the modules' declared tables
// (via the registry) plus core's own list.
const ALL_USER_TABLES = [...registry.userTables(), ...CORE_USER_DATA_TABLES];

async function raw(app, method, path, { headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await app.handle(new Request(`http://test${path}`, init));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML page */ }
  return { status: res.status, headers: res.headers, text, json };
}

const cookieOf = (token) => ({ cookie: `__Host-tb_session=${token}` });
const pageOf = (token) => ({ cookie: `__Host-tb_session=${token}`, "x-toolbox-page": "1" });
const bearerOf = (token) => ({ authorization: `Bearer ${token}` });

test("GET /api/v1/account: session works, bearer and anonymous are 401, shape is exact", async () => {
  const { db, app, users, tokens } = await setup();
  // Give A an email + known created_at by updating the seeded row.
  await run(db, "UPDATE core_users SET email = ? WHERE id = ?", "a@example.com", users.a.id);

  // The account API is session-only (issue #39): a VALID tb_ token is
  // refused, with the standard error shape.
  const viaBearer = await raw(app, "GET", "/api/v1/account", { headers: bearerOf(tokens.a) });
  assert.equal(viaBearer.status, 401);
  assert.equal(viaBearer.json.error.code, "unauthorized");

  const session = await createSession(db, users.a.id);
  const viaCookie = await raw(app, "GET", "/api/v1/account", { headers: cookieOf(session.token) });
  assert.equal(viaCookie.status, 200);
  assert.deepEqual(Object.keys(viaCookie.json).sort(), ["created_at", "email", "id", "is_admin"]);
  assert.equal(viaCookie.json.id, users.a.id);
  assert.equal(viaCookie.json.email, "a@example.com");
  assert.equal(viaCookie.json.is_admin, false);
  assert.match(viaCookie.json.created_at, /^\d{4}-\d{2}-\d{2}T/);

  assert.equal((await raw(app, "GET", "/api/v1/account")).status, 401);
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: bearerOf("tb_nope") })).status, 401);

  // B sees only B's account.
  const bSess = await createSession(db, users.b.id);
  const bView = await raw(app, "GET", "/api/v1/account", { headers: cookieOf(bSess.token) });
  assert.equal(bView.json.id, users.b.id);
});

test("sessions API: list marks the current session and exposes no token material", async () => {
  const { db, app, users, tokens } = await setup();
  const s1 = await createSession(db, users.a.id);
  const s2 = await createSession(db, users.a.id);
  const rows = await all(db, "SELECT id FROM core_sessions WHERE user_id = ? ORDER BY created_at, id", users.a.id);
  assert.equal(rows.length, 2);

  const viaCookie = await raw(app, "GET", "/api/v1/account/sessions", { headers: cookieOf(s1.token) });
  assert.equal(viaCookie.status, 200);
  assert.equal(viaCookie.json.sessions.length, 2);
  const current = viaCookie.json.sessions.filter((s) => s.current);
  assert.equal(current.length, 1, "exactly one current session");
  const serialized = JSON.stringify(viaCookie.json);
  assert.ok(!serialized.includes("token_hash"), "no hash field");
  assert.ok(!serialized.includes(s1.token) && !serialized.includes(s2.token), "no session tokens");
  assert.ok(!serialized.includes(await sha256Hex(s1.token)), "no session hash value");
  for (const s of viaCookie.json.sessions) {
    assert.deepEqual(Object.keys(s).sort(), ["created_at", "current", "expires_at", "id"]);
  }

  // Bearer auth is not accepted here at all (session-only, issue #39).
  const viaBearer = await raw(app, "GET", "/api/v1/account/sessions", { headers: bearerOf(tokens.a) });
  assert.equal(viaBearer.status, 401);

  // Another user's sessions are not listed.
  const bSession = await createSession(db, users.b.id);
  const bList = await raw(app, "GET", "/api/v1/account/sessions", { headers: cookieOf(bSession.token) });
  assert.equal(bList.json.sessions.length, 1);
});

test("sessions API: revoke own, cross-tenant 404, CSRF guard on cookie writes", async () => {
  const { db, app, users } = await setup();
  const s1 = await createSession(db, users.a.id);
  const s2 = await createSession(db, users.a.id);
  // Identify s2's row id via the list endpoint (the non-current one).
  const list = await raw(app, "GET", "/api/v1/account/sessions", { headers: cookieOf(s1.token) });
  const other = list.json.sessions.find((s) => !s.current);
  assert.ok(other, "a second session exists");

  // Cookie write without the page header is refused (CSRF guard).
  const noHeader = await raw(app, "DELETE", `/api/v1/account/sessions/${other.id}`, { headers: cookieOf(s1.token) });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.json.error.code, "csrf_check_failed");

  // B cannot revoke A's session: reads as not found.
  const bSession = await createSession(db, users.b.id);
  const steal = await raw(app, "DELETE", `/api/v1/account/sessions/${other.id}`, { headers: pageOf(bSession.token) });
  assert.equal(steal.status, 404);
  assert.equal(steal.json.error.code, "session_not_found");

  // A revokes the other session; s2's cookie dies, s1's keeps working.
  const ok = await raw(app, "DELETE", `/api/v1/account/sessions/${other.id}`, { headers: pageOf(s1.token) });
  assert.equal(ok.status, 200);
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: cookieOf(s2.token) })).status, 401);
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: cookieOf(s1.token) })).status, 200);

  // Revoking a nonexistent session is also a 404.
  const missing = await raw(app, "DELETE", `/api/v1/account/sessions/${crypto.randomUUID()}`, { headers: pageOf(s1.token) });
  assert.equal(missing.status, 404);
});

test("sessions API: revoke-all signs out everywhere, including the caller", async () => {
  const { db, app, users } = await setup();
  const s1 = await createSession(db, users.a.id);
  const s2 = await createSession(db, users.a.id);
  const res = await raw(app, "POST", "/api/v1/account/sessions/revoke-all", { headers: pageOf(s1.token), body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.json.revoked, 2);
  assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/, "cookie cleared");
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: cookieOf(s1.token) })).status, 401);
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: cookieOf(s2.token) })).status, 401);
});

test("validateNextPath: /account is an allowed sign-in continuation", () => {
  assert.equal(validateNextPath("/account"), "/account");
});

test("DELETE /api/v1/account: cascade removes everything of A's and nothing of B's", async () => {
  const kv = createMemoryKv();
  const { db, app, users, tokens } = await setup({ env: { OAUTH_KV: kv } });
  const A = users.a.id;
  const B = users.b.id;
  await run(db, "UPDATE core_users SET email = ? WHERE id = ?", "a@example.com", A);
  await run(db, "UPDATE core_users SET email = ? WHERE id = ?", "b@example.com", B);
  const now = new Date().toISOString();
  const seedModuleData = async (userId, tag) => {
    await run(db, `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description,
      quantity, serving_label, kcal, protein_g, carbs_g, fat_g, source, created_at)
      VALUES (?, ?, '2026-12-01', ?, 'snack', ?, 1, '1 item', 100, 1, 1, 1, 'manual', ?)`,
      crypto.randomUUID(), userId, now, tag, now);
    await run(db, `INSERT INTO task_lists (id, user_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)`, crypto.randomUUID(), userId, tag, now, now);
    await run(db, `INSERT INTO maint_assets (id, user_id, name, type, created_at, updated_at)
      VALUES (?, ?, ?, 'home', ?, ?)`, crypto.randomUUID(), userId, tag, now, now);
  };
  await seedModuleData(A, "a-data");
  await seedModuleData(B, "b-data");
  await run(db, `INSERT INTO core_magic_links (id, email, token_hash, created_at, expires_at, request_ip)
    VALUES (?, 'a@example.com', ?, ?, ?, NULL)`, crypto.randomUUID(), "hash-a", now, now);
  await run(db, `INSERT INTO core_magic_links (id, email, token_hash, created_at, expires_at, request_ip)
    VALUES (?, 'b@example.com', ?, ?, ?, NULL)`, crypto.randomUUID(), "hash-b", now, now);
  const aSession = await createSession(db, A);
  const bSession = await createSession(db, B);
  // OAuth KV: grants + tokens for both users, plus an unrelated client key.
  await kv.put(`grant:${A}:g1`, "{}");
  await kv.put(`token:${A}:g1:t1`, "{}");
  await kv.put(`grant:${B}:g2`, "{}");
  await kv.put("client:some-client", "{}");

  const countFor = async (table, userId) =>
    (await all(db, `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, userId))[0].n;

  const res = await raw(app, "DELETE", "/api/v1/account", { headers: pageOf(aSession.token) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/, "cookie cleared");

  // The user row and every user-keyed table are empty for A.
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_users WHERE id = ?", A))[0].n, 0);
  for (const table of ["cal_entries", "task_lists", "maint_assets", "core_api_tokens",
    "core_sessions", "core_user_tools", "core_usage_daily"]) {
    assert.equal(await countFor(table, A), 0, `${table} has no rows for A`);
  }
  // The request log is written after dispatch, so the deletion request
  // itself leaves exactly one metadata row (name + status only) — the
  // observability record that the deletion happened. Everything logged
  // before it is gone.
  const logRows = await all(db, "SELECT name FROM core_request_log WHERE user_id = ?", A);
  assert.deepEqual(logRows.map((r) => r.name), ["DELETE /api/v1/account"]);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_magic_links WHERE email = 'a@example.com'"))[0].n, 0);

  // A's credentials are dead.
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: bearerOf(tokens.a) })).status, 401);
  assert.equal((await raw(app, "GET", "/api/v1/modules", { headers: bearerOf(tokens.a) })).status, 401);
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: cookieOf(aSession.token) })).status, 401);

  // A's OAuth grants/tokens are gone from KV; B's and the client key remain.
  assert.deepEqual((await kv.list({ prefix: "" })).keys.map((k) => k.name).sort(),
    ["client:some-client", `grant:${B}:g2`]);

  // B is untouched: data rows remain and B's token still works.
  assert.equal(await countFor("cal_entries", B), 1);
  assert.equal(await countFor("task_lists", B), 1);
  assert.equal(await countFor("maint_assets", B), 1);
  assert.equal((await raw(app, "GET", "/api/v1/account", { headers: cookieOf(bSession.token) })).status, 200);
  assert.equal((await raw(app, "GET", "/api/v1/today", { headers: bearerOf(tokens.b) })).status, 200);
});

test("DELETE /api/v1/account: cookie write without the page header is refused and deletes nothing", async () => {
  const { db, app, users } = await setup();
  const s = await createSession(db, users.a.id);
  const res = await raw(app, "DELETE", "/api/v1/account", { headers: cookieOf(s.token) });
  assert.equal(res.status, 403);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_users WHERE id = ?", users.a.id))[0].n, 1);
});

test("root page: anonymous form, signed-in links, admin link only for admins", async () => {
  const { db, app, users } = await setup();

  const anon = await raw(app, "GET", "/");
  assert.equal(anon.status, 200);
  assert.ok(anon.text.includes("Email me a sign-in link"), "sign-in form present");
  assert.ok(anon.text.includes('id="email"'), "email field present");
  assert.ok(!anon.text.includes("Signed in as"), "no signed-in state");

  const s = await createSession(db, users.a.id);
  const signed = await raw(app, "GET", "/", { headers: cookieOf(s.token) });
  assert.equal(signed.status, 200);
  assert.ok(signed.text.includes('href="/account"'), "account link");
  assert.ok(signed.text.includes('href="/tools"'), "tools link");
  assert.ok(!signed.text.includes('href="/admin"'), "no admin link for a non-admin");

  const admin = await createUser(db, { name: "Admin", email: "admin@example.com" });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", admin.id);
  const as = await createSession(db, admin.id);
  const adminPage = await raw(app, "GET", "/", { headers: cookieOf(as.token) });
  assert.ok(adminPage.text.includes('href="/admin"'), "admin link for an admin");
  assert.ok(adminPage.text.includes("admin@example.com"), "admin email shown");
});

test("/account: anonymous redirects to /, signed-in renders the tabs", async () => {
  const { db, app, users } = await setup();
  const anon = await raw(app, "GET", "/account");
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get("location"), "/");

  const s = await createSession(db, users.a.id);
  const page = await raw(app, "GET", "/account", { headers: cookieOf(s.token) });
  assert.equal(page.status, 200);
  for (const marker of ["Profile", "Sessions", "Billing", "Delete account",
    "Free — invite beta", "Type DELETE to confirm"]) {
    assert.ok(page.text.includes(marker), `account page includes ${marker}`);
  }
  // The page's behavior lives in its script asset (issue #74); the
  // sessions wiring is asserted against the asset the page loads.
  assert.ok(page.text.includes('src="/assets/account.js?v='), "account page loads its script asset");
  assert.ok(PAGE_ASSETS["account.js"].includes("/api/v1/account/sessions"),
    "account script calls the sessions API");
});

test("restyled pages share the design-system stylesheet", async () => {
  const { db, app, users } = await setup();
  const s = await createSession(db, users.a.id);
  for (const [path, headers] of [
    ["/", {}],
    ["/tools", {}],
    ["/connect", {}],
    ["/account", cookieOf(s.token)],
  ]) {
    const page = await raw(app, "GET", path, { headers });
    assert.equal(page.status, 200, `${path} renders`);
    // The shared stylesheet is an external asset since issue #74; the
    // page links it and the design tokens live in TOOLBOX_CSS (served
    // as /assets/pages.css — see tests/security-headers.test.js).
    assert.ok(page.text.includes('<link rel="stylesheet" href="/assets/pages.css?v='),
      `${path} links the shared stylesheet`);
  }
  assert.ok(TOOLBOX_CSS.includes("--accent: #3d5a80"), "stylesheet carries the accent token");
  assert.ok(TOOLBOX_CSS.includes("border-radius: 3px"), "stylesheet uses the 3px radius token");
});

test("token last_used_at: stamped on use, null before", async () => {
  const { db, app, users, tokens } = await setup();
  // A fresh token that has never authenticated.
  const { mintToken } = await import("../src/core/auth.js");
  const fresh = await mintToken(db, users.a.id, "fresh");
  // Prime the calling token (used on a data route), then list via session.
  assert.equal((await raw(app, "GET", "/api/v1/modules", { headers: bearerOf(tokens.a) })).status, 200);
  const sess = await createSession(db, users.a.id);
  const before = await raw(app, "GET", "/api/v1/tokens", { headers: cookieOf(sess.token) });
  const freshRow = before.json.tokens.find((t) => t.id === fresh.id);
  // tokens.a itself was used just above, so it is stamped;
  // the fresh one has never been used.
  assert.equal(freshRow.last_used_at, null);
  const usedRow = before.json.tokens.find((t) => t.label === "test");
  assert.ok(usedRow.last_used_at, "the calling token is stamped");

  const after = await raw(app, "GET", "/api/v1/modules", { headers: bearerOf(fresh.token) });
  assert.equal(after.status, 200);
  const list = await raw(app, "GET", "/api/v1/tokens", { headers: cookieOf(sess.token) });
  assert.ok(list.json.tokens.find((t) => t.id === fresh.id).last_used_at, "fresh token stamped after use");
});

// --- H2 (#40): child-first ordering, atomic batch, schema guard ---

// Seed one row for `userId` in EVERY table that carries a user_id
// column, including child rows (task_items, maint_tasks,
// maint_records, maint_mileage_readings) whose parents are also
// seeded — the shape that used to 500 account deletion.
async function seedEveryUserTable(db, userId, tag) {
  const now = new Date().toISOString();
  const uuid = () => crypto.randomUUID();
  await run(db, `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description,
    quantity, serving_label, kcal, protein_g, carbs_g, fat_g, source, created_at)
    VALUES (?, ?, '2026-12-01', ?, 'snack', ?, 1, '1 item', 100, 1, 1, 1, 'manual', ?)`,
    uuid(), userId, now, tag, now);
  await run(db, "INSERT INTO cal_weights (user_id, date, weight_lb, created_at, updated_at) VALUES (?, '2026-12-01', 180, ?, ?)", userId, now, now);
  await run(db, "INSERT INTO cal_settings (user_id, target_kcal) VALUES (?, 2000)", userId);
  await run(db, `INSERT INTO cal_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
    VALUES (?, 'log_entry', ?, 'h', 200, '{}', ?)`, userId, `k-${tag}`, now);
  const listId = uuid();
  await run(db, "INSERT INTO task_lists (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", listId, userId, tag, now, now);
  await run(db, `INSERT INTO task_items (id, user_id, list_id, title, position, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?)`, uuid(), userId, listId, tag, now, now);
  await run(db, `INSERT INTO task_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
    VALUES (?, 'create_task', ?, 'h', 200, '{}', ?)`, userId, `k-${tag}`, now);
  const assetId = uuid();
  const maintTaskId = uuid();
  await run(db, "INSERT INTO maint_assets (id, user_id, name, type, created_at, updated_at) VALUES (?, ?, ?, 'home', ?, ?)", assetId, userId, tag, now, now);
  await run(db, `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit, next_due, created_at, updated_at)
    VALUES (?, ?, ?, ?, 6, 'month', '2027-01-01', ?, ?)`, maintTaskId, userId, assetId, tag, now, now);
  await run(db, `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '2026-12-01', ?, ?)`, uuid(), userId, assetId, maintTaskId, tag, now, now);
  await run(db, `INSERT INTO maint_mileage_readings (id, user_id, asset_id, reading, recorded_on, created_at)
    VALUES (?, ?, ?, 1000, '2026-12-01', ?)`, uuid(), userId, assetId, now);
  await run(db, `INSERT INTO maint_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
    VALUES (?, 'create_asset', ?, 'h', 200, '{}', ?)`, userId, `k-${tag}`, now);
  await run(db, `INSERT INTO recipe_recipes (id, user_id, title, ingredients, instructions, created_at, updated_at)
    VALUES (?, ?, ?, '[]', '[]', ?, ?)`, uuid(), userId, tag, now, now);
  await run(db, `INSERT INTO recipe_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
    VALUES (?, 'create_recipe', ?, 'h', 200, '{}', ?)`, userId, `k-${tag}`, now);
  await run(db, `INSERT INTO notes_notes (id, user_id, title, body, tags, created_at, updated_at)
    VALUES (?, ?, ?, NULL, '[]', ?, ?)`, uuid(), userId, tag, now, now);
  await run(db, `INSERT INTO notes_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
    VALUES (?, 'create_note', ?, 'h', 200, '{}', ?)`, userId, `k-${tag}`, now);
  const expAccountId = uuid();
  await run(db, `INSERT INTO exp_accounts (id, user_id, name, type, created_at, updated_at)
    VALUES (?, ?, ?, 'checking', ?, ?)`, expAccountId, userId, tag, now, now);
  await run(db, `INSERT INTO exp_transactions (id, user_id, account_id, date, amount_cents, description, category, source, created_at, updated_at)
    VALUES (?, ?, ?, '2026-12-01', -100, ?, 'misc', 'manual', ?, ?)`, uuid(), userId, expAccountId, tag, now, now);
  await run(db, `INSERT INTO exp_balance_snapshots (id, user_id, account_id, balance_cents, captured_at, source, created_at)
    VALUES (?, ?, ?, 1000, ?, 'manual', ?)`, uuid(), userId, expAccountId, now, now);
  await run(db, `INSERT INTO exp_recurring_streams (id, user_id, name, account_id, amount_cents, cadence, category, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, -100, 'monthly', 'misc', 'manual', ?, ?)`, uuid(), userId, tag, expAccountId, now, now);
  await run(db, `INSERT INTO exp_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
    VALUES (?, 'create_account', ?, 'h', 200, '{}', ?)`, userId, `k-${tag}`, now);
  await run(db, `INSERT INTO core_api_tokens (id, user_id, token_hash, label, created_at)
    VALUES (?, ?, ?, 'seed', ?)`, uuid(), userId, `hash-${tag}`, now);
  await run(db, `INSERT INTO core_sessions (id, user_id, token_hash, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)`, uuid(), userId, `sess-${tag}`, now, now);
  await run(db, "INSERT OR IGNORE INTO core_user_tools (user_id, tool_key, enabled) VALUES (?, 'tasks', 1)", userId);
  await run(db, `INSERT INTO core_request_log (request_id, ts, user_id, surface, name, status, duration_ms)
    VALUES (?, ?, ?, 'rest', 'GET /seed', 200, 1)`, uuid(), now, userId);
  await run(db, `INSERT INTO core_usage_daily (date, user_id, surface, name, calls, errors)
    VALUES ('2026-12-01', ?, 'rest', 'GET /seed', 1, 0)`, userId);
  await run(db, `INSERT INTO core_usage_counter (user_id, date, calls)
    VALUES (?, '2026-12-01', 1)`, userId);
  // Shared flag + group; per-user membership and user target.
  await run(db, "INSERT OR IGNORE INTO core_flags (id, key, description, default_enabled, created_at, updated_at) VALUES (9001, 'seed-flag', NULL, 0, ?, ?)", now, now);
  await run(db, "INSERT OR IGNORE INTO core_groups (id, name, created_at) VALUES (9001, 'seed-group', ?)", now);
  await run(db, "INSERT OR IGNORE INTO core_group_members (group_id, user_id) VALUES (9001, ?)", userId);
  await run(db, `INSERT INTO core_flag_targets (flag_id, target_type, user_id, enabled, created_at)
    VALUES (9001, 'user', ?, 1, ?)`, userId, now);
  await run(db, `INSERT INTO core_feedback (user_id, category, summary, created_at)
    VALUES (?, 'other', ?, ?)`, userId, tag, now);
}

const countUserRows = async (db, table, userId) =>
  (await all(db, `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, userId))[0].n;

test("H2: deletion succeeds with child rows in every user table and removes only that user", async () => {
  const { db, users } = await setup();
  const A = users.a.id;
  const B = users.b.id;
  await run(db, "UPDATE core_users SET email = 'a@example.com' WHERE id = ?", A);
  await run(db, "UPDATE core_users SET email = 'b@example.com' WHERE id = ?", B);
  await seedEveryUserTable(db, A, "a-full");
  await seedEveryUserTable(db, B, "b-full");
  const now = new Date().toISOString();
  await run(db, `INSERT INTO core_magic_links (id, email, token_hash, created_at, expires_at, request_ip)
    VALUES (?, 'a@example.com', 'ml-a', ?, ?, NULL)`, crypto.randomUUID(), now, now);

  const bCountsBefore = {};
  for (const table of ALL_USER_TABLES) bCountsBefore[table] = await countUserRows(db, table, B);
  for (const table of ALL_USER_TABLES) {
    assert.ok(bCountsBefore[table] >= 1, `seed covers ${table}`);
  }

  const userRow = await first(db, "SELECT id, email FROM core_users WHERE id = ?", A);
  const result = await deleteUserAccount(db, {}, userRow, registry);
  assert.equal(result.oauthKeysDeleted, 0);

  for (const table of ALL_USER_TABLES) {
    assert.equal(await countUserRows(db, table, A), 0, `${table} empty for A`);
    assert.equal(await countUserRows(db, table, B), bCountsBefore[table], `${table} untouched for B`);
  }
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_users WHERE id = ?", A))[0].n, 0);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_magic_links WHERE email = 'a@example.com'"))[0].n, 0);
  // The shared flag and group themselves survive; only A's links went.
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_groups WHERE id = 9001"))[0].n, 1);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_flags WHERE id = 9001"))[0].n, 1);
});

test("H2: deletion is atomic — a failing statement mid-batch deletes nothing", async () => {
  const { db, users } = await setup();
  const A = users.a.id;
  await run(db, "UPDATE core_users SET email = 'a@example.com' WHERE id = ?", A);
  await seedEveryUserTable(db, A, "a-atomic");

  const failingDb = {
    prepare: (sql) => db.prepare(sql),
    batch: (statements) => db.batch([
      ...statements,
      db.prepare("DELETE FROM table_that_does_not_exist WHERE user_id = ?").bind(A),
    ]),
  };
  const userRow = await first(db, "SELECT id, email FROM core_users WHERE id = ?", A);
  await assert.rejects(() => deleteUserAccount(failingDb, {}, userRow, registry));

  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_users WHERE id = ?", A))[0].n, 1);
  for (const table of ["cal_entries", "task_items", "task_lists", "maint_records", "maint_assets", "core_flag_targets"]) {
    assert.ok(await countUserRows(db, table, A) >= 1, `${table} survived the rolled-back deletion`);
  }
});

test("H2: schema guard — every table with a user_id column is deleted or allowlisted", async () => {
  const { db } = await setup();
  const raw = db._raw;
  const tables = raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all().map((r) => r.name);
  const withUserId = tables.filter((name) =>
    raw.prepare(`PRAGMA table_info(${name})`).all().some((c) => c.name === "user_id"));
  assert.ok(withUserId.length > 0, "guard found user_id tables");
  const covered = new Set([...ALL_USER_TABLES, ...USER_DATA_TABLES_ALLOWLIST]);
  for (const name of withUserId) {
    assert.ok(covered.has(name), `${name} has a user_id column but is declared by no module, missing from CORE_USER_DATA_TABLES, and not allowlisted`);
  }
  // And the delete lists name only real tables.
  for (const name of ALL_USER_TABLES) {
    assert.ok(tables.includes(name), `deletion set names missing table ${name}`);
  }
});

test("L4 (#53): deletion removes the user's invites and anonymizes invites they sent", async () => {
  const { db, users } = await setup();
  const A = users.a.id;
  const B = users.b.id;
  await run(db, "UPDATE core_users SET email = 'a@example.com' WHERE id = ?", A);
  await run(db, "UPDATE core_users SET email = 'b@example.com' WHERE id = ?", B);
  const now = new Date().toISOString();
  const invite = async (id, email, createdBy, acceptedUserId) => {
    await run(db, `INSERT INTO core_invites
      (id, email, token_hash, note, created_by, created_at, expires_at, accepted_at, accepted_user_id, revoked_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)`,
      id, email, `th-${id}`, createdBy, now, now, acceptedUserId ? now : null, acceptedUserId);
  };
  await invite("inv-a-pending", "a@example.com", B, null);        // A as invitee (pending)
  await invite("inv-a-accepted", "a@example.com", B, A);          // A as invitee (accepted)
  await invite("inv-a-sent", "third@example.com", A, null);       // A as sender, third party
  await invite("inv-a-sent-accepted", "b@example.com", A, B);     // A as sender, B accepted
  await invite("inv-b-sent", "third@example.com", B, null);       // B as sender (untouched)

  const userRow = await first(db, "SELECT id, email FROM core_users WHERE id = ?", A);
  await deleteUserAccount(db, {}, userRow, registry);

  const rows = await all(db, "SELECT id, email, created_by, accepted_user_id FROM core_invites ORDER BY id");
  // No row anywhere contains A's email or id in any of the three columns.
  for (const r of rows) {
    assert.notEqual(r.email, "a@example.com");
    assert.notEqual(r.accepted_user_id, A);
    assert.notEqual(r.created_by, A);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId["inv-a-pending"], undefined, "invitee row deleted");
  assert.equal(byId["inv-a-accepted"], undefined, "accepted invitee row deleted");
  // Invites A sent survive for their recipients, anonymized.
  assert.equal(byId["inv-a-sent"].email, "third@example.com");
  assert.equal(byId["inv-a-sent"].created_by, null);
  assert.equal(byId["inv-a-sent-accepted"].email, "b@example.com");
  assert.equal(byId["inv-a-sent-accepted"].created_by, null);
  assert.equal(byId["inv-a-sent-accepted"].accepted_user_id, B, "the recipient's acceptance is untouched");
  // B's own sent invite is fully untouched.
  assert.equal(byId["inv-b-sent"].created_by, B);
});
