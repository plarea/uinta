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
import { all, run } from "../src/core/db.js";
import { TOOLBOX_CSS } from "../src/core/page-style.js";
import { PAGE_ASSETS } from "../src/core/page-assets-content.js";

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

const cookieOf = (token) => ({ cookie: `tb_session=${token}` });
const pageOf = (token) => ({ cookie: `tb_session=${token}`, "x-toolbox-page": "1" });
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
