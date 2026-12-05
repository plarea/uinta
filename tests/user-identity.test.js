// User identity (#41 H3, #48 M5):
//   - core_users.email is unique (case-insensitive) at the DB level,
//     and find-or-create by email is race-safe in both paths (magic-
//     link verify, invite accept).
//   - Every user has an immutable random uid (migration 0015 backfills
//     existing rows). OAuth grants carry it, and a grant whose id now
//     belongs to a different account is rejected on /mcp (loadUser),
//     on REST (userFromOAuthToken) and at refresh.
//   - Legacy grants (no uid in props) follow acceptLegacyGrant.
//
// The OAuth provider imports `cloudflare:workers`; stub it first (see
// cloudflare-workers-hook.mjs), then import the provider dynamically.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { makeClient, setup } from "./helpers.js";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import {
  acceptLegacyGrant, createUser, findOrCreateUserByEmail, issueToken, userForGrantProps,
} from "../src/core/auth.js";
import { deleteUserAccount } from "../src/core/account.js";
import { createSession } from "../src/core/sessions.js";
import { setSetting } from "../src/core/observability.js";
import { all, first, run } from "../src/core/db.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { createApp, registry } from "../src/index.js";

const { getOAuthApi } = await import("@cloudflare/workers-oauth-provider");
const { createOAuthProvider, oauthProviderOptions } = await import("../src/oauth.js");

globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const BASE = "https://toolbox.txe.app";
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const REDIRECT_URI = "https://client.example.com/callback";

// ---------- schema: unique email, uid ----------

test("duplicate email insert fails at the DB level, case-insensitively; NULL emails are exempt", async () => {
  const { db } = await setup();
  await createUser(db, { name: "Dup", email: "dup@example.com" });
  await assert.rejects(
    () => run(db, "INSERT INTO core_users (uid, name, email, created_at) VALUES ('u-x', 'x', 'dup@example.com', 'now')"),
    /UNIQUE/,
  );
  await assert.rejects(
    () => run(db, "INSERT INTO core_users (uid, name, email, created_at) VALUES ('u-y', 'y', 'DUP@example.com', 'now')"),
    /UNIQUE/,
  );
  // The shared fixture already has three email-less users; more are fine.
  await createUser(db, { name: "No email 1" });
  await createUser(db, { name: "No email 2" });
  const nulls = await first(db, "SELECT COUNT(*) AS n FROM core_users WHERE email IS NULL");
  assert.equal(nulls.n, 5);
});

test("createUser assigns a distinct uid; uid is unique at the DB level", async () => {
  const { db, users } = await setup();
  const rows = await all(db, "SELECT id, uid, uid_backfilled FROM core_users ORDER BY id");
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.match(r.uid, /^[0-9a-f]{32}$/);
    assert.equal(r.uid_backfilled, 0, "accounts created after 0015 are not marked as backfilled");
  }
  assert.equal(new Set(rows.map((r) => r.uid)).size, 3);
  assert.equal(users.a.uid, rows[0].uid, "createUser returns the stored uid");
  await assert.rejects(
    () => run(db, "UPDATE core_users SET uid = ? WHERE id = ?", rows[0].uid, rows[1].id),
    /UNIQUE/,
  );
});

// Apply every migration before 0015, add rows, then apply 0015.
async function dbBefore0015() {
  const db = createLocalDb(":memory:");
  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();
  const later = [];
  for (const f of files) {
    if (f < "0015_") db.exec(await readFile(`${MIGRATIONS}/${f}`, "utf8"));
    else later.push(f);
  }
  return { db, later };
}

test("migration 0015 backfills a distinct uid for every existing user and marks them", async () => {
  const { db, later } = await dbBefore0015();
  for (const [name, email] of [["One", "one@example.com"], ["Two", "two@example.com"], ["Three", null]]) {
    await run(db, "INSERT INTO core_users (name, email, created_at) VALUES (?, ?, ?)", name, email, new Date().toISOString());
  }
  for (const f of later) db.exec(await readFile(`${MIGRATIONS}/${f}`, "utf8"));
  const rows = await all(db, "SELECT uid, uid_backfilled FROM core_users");
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.match(r.uid, /^[0-9a-f]{32}$/);
    assert.equal(r.uid_backfilled, 1);
  }
  assert.equal(new Set(rows.map((r) => r.uid)).size, 3);
  const fresh = await createUser(db, { name: "Fresh", email: "fresh@example.com" });
  const freshRow = await first(db, "SELECT uid_backfilled FROM core_users WHERE id = ?", fresh.id);
  assert.equal(freshRow.uid_backfilled, 0);
});

test("migration 0015 refuses to apply over duplicate emails (the owner pre-check matters)", async () => {
  const { db, later } = await dbBefore0015();
  await run(db, "INSERT INTO core_users (name, email, created_at) VALUES ('a', 'twice@example.com', 'now')");
  await run(db, "INSERT INTO core_users (name, email, created_at) VALUES ('b', 'Twice@example.com', 'now')");
  const sql = await readFile(`${MIGRATIONS}/${later.find((f) => f.startsWith("0015_"))}`, "utf8");
  assert.throws(() => db.exec(sql), /UNIQUE/);
});

// ---------- race-safe find-or-create ----------

function emailStub() {
  const sent = [];
  return { sent, EMAIL: { send: async (msg) => { sent.push(msg); return { messageId: "test" }; } } };
}

async function raw(app, method, path, { body, headers = {} } = {}) {
  const res = await app.handle(new Request(`http://test${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function requestMagicLink(app, stub, email) {
  const r = await raw(app, "POST", "/auth/magic-link", { body: { email } });
  assert.equal(r.status, 200);
  const msg = stub.sent[stub.sent.length - 1];
  return /token=(ml_[0-9a-f]+)/.exec(msg.text)[1];
}

// GET only shows the confirmation page (#44); POST redeems.
function verify(app, token) {
  return raw(app, "POST", "/auth/verify", { headers: { accept: "application/json" }, body: { token } });
}

async function tokenUserId(db, apiToken) {
  const { sha256Hex } = await import("../src/core/auth.js");
  const row = await first(db, "SELECT user_id FROM core_api_tokens WHERE token_hash = ?", await sha256Hex(apiToken));
  return row.user_id;
}

// The local adapter runs every query synchronously, so two "concurrent"
// requests would otherwise run back to back and never race. This
// wrapper yields to the event loop before every statement, so
// concurrent requests interleave query by query, as they can on D1.
function interleavingDb(db) {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return {
    ...db,
    prepare(sql) {
      const st = db.prepare(sql);
      const wrapped = {
        get sql() { return st.sql; },
        get args() { return st.args; },
        bind(...args) { st.bind(...args); return wrapped; },
        async run() { await tick(); return st.run(); },
        async first() { await tick(); return st.first(); },
        async all() { await tick(); return st.all(); },
      };
      return wrapped;
    },
  };
}

// The shared fixture, with the app running over an interleaving DB.
async function racingSetup(env) {
  const base = await setup({ env });
  const db = interleavingDb(base.db);
  const app = createApp({ db, env });
  return { ...base, db, app, client: makeClient(app) };
}

test("findOrCreateUserByEmail: concurrent calls create one account, and only one caller sees created", async () => {
  const { db } = await racingSetup({});
  const results = await Promise.all([
    findOrCreateUserByEmail(db, { name: "race", email: "race@example.com" }),
    findOrCreateUserByEmail(db, { name: "race", email: "race@example.com" }),
    findOrCreateUserByEmail(db, { name: "race", email: "race@example.com" }),
  ]);
  assert.equal(new Set(results.map((r) => r.user.id)).size, 1);
  assert.equal(results.filter((r) => r.created).length, 1);
  const n = await first(db, "SELECT COUNT(*) AS n FROM core_users WHERE email = ?", "race@example.com");
  assert.equal(n.n, 1);
});

test("concurrent magic-link verifies for one new email yield exactly one user", async () => {
  const stub = emailStub();
  const { app, db } = await racingSetup(stub);
  await setSetting(db, "signups_enabled", "true");
  const t1 = await requestMagicLink(app, stub, "twolinks@example.com");
  const t2 = await requestMagicLink(app, stub, "twolinks@example.com");

  const [r1, r2] = await Promise.all([verify(app, t1), verify(app, t2)]);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r2.status, 200, r2.text);
  const id1 = await tokenUserId(db, JSON.parse(r1.text).token);
  const id2 = await tokenUserId(db, JSON.parse(r2.text).token);
  assert.equal(id1, id2, "both sign-ins resolved to the same account");

  const users = await all(db, "SELECT id FROM core_users WHERE email = ?", "twolinks@example.com");
  assert.equal(users.length, 1);
  const cal = await all(db, "SELECT * FROM core_user_tools WHERE user_id = ? AND tool_key = 'calories'", id1);
  assert.equal(cal.length, 1);
  assert.equal(cal[0].enabled, 1, "new-account defaults applied once");
});

test("concurrent magic-link verify and invite accept for one email yield exactly one user", async () => {
  const stub = emailStub();
  const { app, db, client } = await racingSetup(stub);
  await setSetting(db, "signups_enabled", "true");
  const admin = await createUser(db, { name: "Admin", email: "admin@example.com" });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", admin.id);
  // The admin API is session-only (#39).
  const { token: adminSession } = await createSession(db, admin.id);
  const inv = await client.req("POST", "/api/v1/admin/invites", {
    session: `tb_session=${adminSession}`, body: { emails: ["both@example.com"] },
  });
  assert.equal(inv.status, 200);
  const inviteMsg = stub.sent.find((m) => m.subject === "You're invited to Toolbox");
  const inviteToken = /\/invite\/(inv_[0-9a-f]+)/.exec(inviteMsg.text)[1];
  const linkToken = await requestMagicLink(app, stub, "both@example.com");

  const [v, a] = await Promise.all([
    verify(app, linkToken),
    raw(app, "POST", `/invite/${inviteToken}/accept`),
  ]);
  assert.equal(v.status, 200, v.text);
  assert.equal(a.status, 302, a.text);

  const users = await all(db, "SELECT id FROM core_users WHERE email = ?", "both@example.com");
  assert.equal(users.length, 1);
  assert.equal(await tokenUserId(db, JSON.parse(v.text).token), users[0].id);
  const invite = await first(db, "SELECT accepted_user_id FROM core_invites WHERE email = ?", "both@example.com");
  assert.equal(invite.accepted_user_id, users[0].id, "the invite names the same account");
});

// ---------- grant resolution ----------

test("userForGrantProps: uid must match; legacy (uid-less) props follow acceptLegacyGrant", async () => {
  const { db, users } = await setup();
  const a = users.a;
  assert.equal((await userForGrantProps(db, { userId: String(a.id), uid: a.uid }))?.id, a.id);
  assert.equal(await userForGrantProps(db, { userId: String(a.id), uid: users.b.uid }), null);
  assert.equal(await userForGrantProps(db, { userId: String(a.id), uid: "0".repeat(32) }), null);
  assert.equal(await userForGrantProps(db, { userId: "999", uid: a.uid }), null);

  // Legacy props, account created after 0015: rejected.
  assert.equal(await userForGrantProps(db, { userId: String(a.id) }), null);
  // Legacy props, account that predates 0015: decided by the policy.
  await run(db, "UPDATE core_users SET uid_backfilled = 1 WHERE id = ?", a.id);
  const row = await first(db, "SELECT * FROM core_users WHERE id = ?", a.id);
  const legacy = await userForGrantProps(db, { userId: String(a.id) });
  assert.equal(legacy?.id ?? null, acceptLegacyGrant(row) ? a.id : null);
  // The resolved user has the authenticate() shape, nothing more.
  if (legacy) assert.deepEqual(Object.keys(legacy).sort(), ["email", "id", "is_admin", "name"]);
});

// ---------- OAuth: id reuse after deletion ----------

async function harness() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  await setSetting(db, "signups_enabled", "true");
  const env = { DB: db, OAUTH_KV: createMemoryKv() };
  const provider = createOAuthProvider(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  return { db, env, call: (request) => provider.fetch(request, env, ctx) };
}

async function registerClient(h) {
  const res = await h.call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  }));
  assert.equal(res.status, 201);
  return res.json();
}

function pkce() {
  const verifier = `test-verifier-${"v".repeat(40)}`;
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeUrl(clientId, challenge) {
  const url = new URL(`${BASE}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("scope", "toolbox offline_access");
  url.searchParams.set("state", "s");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url;
}

function cookiesFrom(res) {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

async function tokenRequest(h, params) {
  const res = await h.call(new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  }));
  return { status: res.status, json: await res.json() };
}

// The real consent flow for `user`: returns { access_token, refresh_token }.
async function connect(h, client, user) {
  const { token } = await createSession(h.db, user.id);
  const sessionCookie = `tb_session=${token}`;
  const { verifier, challenge } = pkce();
  const show = await h.call(new Request(authorizeUrl(client.client_id, challenge), { headers: { cookie: sessionCookie } }));
  assert.equal(show.status, 200);
  const handle = /name="handle" value="([^"]+)"/.exec(await show.text())[1];
  const form = new URLSearchParams({ handle, decision: "approve" });
  form.append("scope", "toolbox");
  form.append("scope", "offline_access");
  const decision = await h.call(new Request(`${BASE}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${sessionCookie}; ${cookiesFrom(show)}` },
    body: form.toString(),
  }));
  assert.equal(decision.status, 302);
  const code = new URL(decision.headers.get("location")).searchParams.get("code");
  const tokens = await tokenRequest(h, {
    grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, code_verifier: verifier,
  });
  assert.equal(tokens.status, 200);
  return tokens.json;
}

async function mcpStatus(h, accessToken) {
  const res = await h.call(new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
  return res.status;
}

// A data-plane REST read (the account API is session-only since #39).
async function restStatus(h, accessToken) {
  const res = await h.call(new Request(`${BASE}/api/v1/modules`, {
    headers: { authorization: `Bearer ${accessToken}` },
  }));
  return { status: res.status, json: res.status === 200 ? await res.json() : null };
}

test("grants carry the user's uid", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Bound", email: "bound@example.com" });
  const client = await registerClient(h);
  const tokens = await connect(h, client, user);
  const summary = await getOAuthApi(oauthProviderOptions(h.env), h.env).unwrapToken(tokens.access_token);
  assert.equal(summary.grant.props.userId, String(user.id));
  assert.equal(summary.grant.props.uid, user.uid);
});

test("reused id: a grant that survived account deletion is rejected for the next user with that id", async () => {
  const h = await harness();
  const victim = await createUser(h.db, { name: "Old", email: "old@example.com" });
  await registry.setEnabled(h.db, victim.id, "calories", true);
  const client = await registerClient(h);
  const old = await connect(h, client, victim);
  assert.equal(await mcpStatus(h, old.access_token), 200, "the grant works while its account exists");
  assert.equal((await restStatus(h, old.access_token)).status, 200);

  // Delete the account WITHOUT the KV cleanup (as when it fails or KV
  // list misses a key): the grant and its tokens survive in KV.
  await deleteUserAccount(h.db, {}, victim, registry);
  assert.ok((await h.env.OAUTH_KV.list({ prefix: `grant:${victim.id}:` })).keys.length > 0, "grant survived");

  const next = await createUser(h.db, { name: "New", email: "new@example.com" });
  await registry.setEnabled(h.db, next.id, "calories", true);
  assert.equal(next.id, victim.id, "precondition: SQLite reused the deleted id");

  // loadUser (/mcp) and userFromOAuthToken (REST) both reject it.
  assert.equal(await mcpStatus(h, old.access_token), 401);
  assert.equal((await restStatus(h, old.access_token)).status, 401);

  // Refresh answers invalid_grant, and the library revokes the grant.
  const refreshed = await tokenRequest(h, {
    grant_type: "refresh_token", refresh_token: old.refresh_token, client_id: client.client_id,
  });
  assert.equal(refreshed.status, 400);
  assert.equal(refreshed.json.error, "invalid_grant");
  const left = await h.env.OAUTH_KV.list({ prefix: `grant:${victim.id}:` });
  assert.equal(left.keys.length, 0, "the stale grant was revoked at refresh");

  // The new account's own connection works and resolves to them.
  const mine = await connect(h, client, next);
  assert.equal(await mcpStatus(h, mine.access_token), 200);
  // Only the new account has tasks enabled, so this proves whose data it is.
  await registry.setEnabled(h.db, next.id, "tasks", true);
  const account = await restStatus(h, mine.access_token);
  assert.equal(account.status, 200);
  assert.equal(account.json.modules.find((m) => m.key === "tasks").enabled, true);
});

// ---------- OAuth: legacy grants (no uid in props) ----------

// Mint a grant the way the code before #41 did: props without a uid.
async function legacyGrantCode(h, client, user) {
  const api = getOAuthApi(oauthProviderOptions(h.env), h.env);
  const { verifier, challenge } = pkce();
  const authRequest = await api.parseAuthRequest(new Request(authorizeUrl(client.client_id, challenge)));
  const { redirectTo } = await api.completeAuthorization({
    request: authRequest,
    userId: String(user.id),
    metadata: { email: user.email },
    scope: ["toolbox", "offline_access"],
    props: { userId: String(user.id), email: user.email },
  });
  return { code: new URL(redirectTo).searchParams.get("code"), verifier };
}

test("legacy grant for an account that predates 0015 is accepted and upgraded to carry the uid", async (t) => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Early", email: "early@example.com" });
  await run(h.db, "UPDATE core_users SET uid_backfilled = 1 WHERE id = ?", user.id);
  const row = await first(h.db, "SELECT * FROM core_users WHERE id = ?", user.id);
  if (!acceptLegacyGrant(row)) {
    t.skip("legacy grants are rejected by the current policy");
    return;
  }
  const client = await registerClient(h);
  const { code, verifier } = await legacyGrantCode(h, client, user);
  const tokens = await tokenRequest(h, {
    grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, code_verifier: verifier,
  });
  assert.equal(tokens.status, 200);
  assert.equal(await mcpStatus(h, tokens.json.access_token), 200);
  const summary = await getOAuthApi(oauthProviderOptions(h.env), h.env).unwrapToken(tokens.json.access_token);
  assert.equal(summary.grant.props.uid, user.uid, "the token endpoint bound the legacy grant to the uid");

  // Once bound, the grant behaves like any other: reuse of the id is rejected.
  await deleteUserAccount(h.db, {}, user, registry);
  const next = await createUser(h.db, { name: "Later", email: "later@example.com" });
  assert.equal(next.id, user.id, "precondition: SQLite reused the deleted id");
  const refreshed = await tokenRequest(h, {
    grant_type: "refresh_token", refresh_token: tokens.json.refresh_token, client_id: client.client_id,
  });
  assert.equal(refreshed.status, 400);
  assert.equal(await mcpStatus(h, tokens.json.access_token), 401);
});

test("legacy grant for an account created after 0015 is rejected (covers ids reused after the migration)", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Late", email: "late@example.com" });
  const client = await registerClient(h);
  const { code, verifier } = await legacyGrantCode(h, client, user);
  const tokens = await tokenRequest(h, {
    grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, code_verifier: verifier,
  });
  assert.equal(tokens.status, 400);
  assert.equal(tokens.json.error, "invalid_grant");
});

test("tb_ tokens through the provider carry the uid and keep working on /mcp", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Tb", email: "tb@example.com" });
  await registry.setEnabled(h.db, user.id, "calories", true);
  const tb = await issueToken(h.db, user.id, "test");
  assert.equal(await mcpStatus(h, tb), 200);
  // An account created by the previous code version (no uid) still works:
  // a uid is assigned on first use.
  await run(h.db, "UPDATE core_users SET uid = NULL WHERE id = ?", user.id);
  assert.equal(await mcpStatus(h, tb), 200);
  const row = await first(h.db, "SELECT uid FROM core_users WHERE id = ?", user.id);
  assert.match(row.uid, /^[0-9a-f]{32}$/);
});
