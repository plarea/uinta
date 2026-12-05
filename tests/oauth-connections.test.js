// OAuth connections (M9, issue #76): list and revoke a user's OAuth
// grants from the account API, and sign out everywhere disconnecting
// them. Driven through the real @cloudflare/workers-oauth-provider
// (in-memory KV), so revocation is proven against the provider's own
// token checks:
//   - the list shows each connection with display fields only (no token
//     material, no grant metadata or props), paginated;
//   - DELETE revokes the grant: its access token gets 401 on /mcp and on
//     REST, and its refresh token cannot mint a new one;
//   - tenant isolation: user B cannot list or revoke user A's grant, and
//     a foreign id answers exactly like a missing one (404);
//   - the routes are session-only: tb_ and OAuth bearers get 401, a
//     cookie DELETE without X-Toolbox-Page gets 403;
//   - a grant left under a reused user id is invisible to the new holder
//     of the id, but sign out everywhere still sweeps it;
//   - sign out everywhere revokes every session AND every grant, leaves
//     tb_ tokens alone, and reports a partial KV failure as one.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { setSetting } from "../src/core/observability.js";
import { deleteUserAccount } from "../src/core/account.js";
import { grantBelongsTo } from "../src/core/connections.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { createApp, registry } from "../src/index.js";
import { setup, testEnv } from "./helpers.js";

const { getOAuthApi } = await import("@cloudflare/workers-oauth-provider");
const { createOAuthProvider, oauthProviderOptions } = await import("../src/oauth.js");

globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const BASE = "https://toolbox.txe.app";
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const REDIRECT_URI = "https://client.example.com/callback";

async function harness() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  await setSetting(db, "signups_enabled", "true");
  // APP_BASE_URL is required config (#80); testEnv supplies the test origin.
  const env = testEnv({ DB: db, OAUTH_KV: createMemoryKv() });
  const provider = createOAuthProvider(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  return { db, env, call: (request) => provider.fetch(request, env, ctx) };
}

async function makeUser(h, email) {
  const user = await createUser(h.db, { name: "User", email });
  await registry.setEnabled(h.db, user.id, "calories", true);
  const { token } = await createSession(h.db, user.id);
  return { user, cookie: `__Host-tb_session=${token}` };
}

async function registerClient(h, name = "Test Client") {
  const res = await h.call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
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

// The real consent flow for a user: returns { access_token, refresh_token }.
async function connect(h, client, user) {
  const { token } = await createSession(h.db, user.id);
  const sessionCookie = `__Host-tb_session=${token}`;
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

async function restStatus(h, accessToken) {
  const res = await h.call(new Request(`${BASE}/api/v1/modules`, {
    headers: { authorization: `Bearer ${accessToken}` },
  }));
  return res.status;
}

async function api(h, method, path, headers = {}) {
  const res = await h.call(new Request(`${BASE}${path}`, { method, headers }));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

const list = (h, cookie, query = "") => api(h, "GET", `/api/v1/account/connections${query}`, { cookie });
const disconnect = (h, cookie, id) => api(h, "DELETE", `/api/v1/account/connections/${encodeURIComponent(id)}`,
  { cookie, "x-toolbox-page": "1" });
const signOutEverywhere = (h, cookie) => api(h, "POST", "/api/v1/account/sessions/revoke-all",
  { cookie, "x-toolbox-page": "1" });

// An error body without its per-request id, for byte-for-byte comparison.
function errorShape(r) {
  const rest = { ...r.json.error };
  delete rest.request_id;
  return { status: r.status, error: rest };
}

// ---------- list ----------

test("list: each connection with display fields only; no token material, metadata or props", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  const client = await registerClient(h, "Test Client");
  const tokens = await connect(h, client, a.user);

  const r = await list(h, a.cookie);
  assert.equal(r.status, 200);
  assert.equal(r.json.next_cursor, null);
  assert.equal(r.json.connections.length, 1);
  const c = r.json.connections[0];
  assert.deepEqual(Object.keys(c).sort(), ["client_id", "client_name", "created_at", "expires_at", "id", "scopes"]);
  assert.equal(c.client_id, client.client_id);
  assert.equal(c.client_name, "Test Client");
  assert.deepEqual(c.scopes.sort(), ["offline_access", "toolbox"]);
  assert.match(c.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(c.id, /^[A-Za-z0-9_-]+$/);
  for (const secret of [tokens.access_token, tokens.refresh_token, a.user.uid, "a@example.com"]) {
    assert.ok(!r.text.includes(secret), "the list never carries token material, the uid or the grant-time email");
  }
  assert.ok(!/metadata|props|encrypted/i.test(r.text));
});

test("list: paginated with the KV cursor; bad limit and cursor are 400", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  // Re-authorizing one DCR client replaces its earlier grant, so three
  // connections need three clients.
  for (const name of ["One", "Two", "Three"]) await connect(h, await registerClient(h, name), a.user);

  const first = await list(h, a.cookie, "?limit=2");
  assert.equal(first.status, 200);
  assert.equal(first.json.connections.length, 2);
  assert.ok(first.json.next_cursor, "more to come");
  const second = await list(h, a.cookie, `?limit=2&cursor=${encodeURIComponent(first.json.next_cursor)}`);
  assert.equal(second.status, 200);
  assert.equal(second.json.connections.length, 1);
  assert.equal(second.json.next_cursor, null);
  const names = [...first.json.connections, ...second.json.connections].map((c) => c.client_name).sort();
  assert.deepEqual(names, ["One", "Three", "Two"]);

  assert.equal((await list(h, a.cookie, "?limit=0")).status, 400);
  assert.equal((await list(h, a.cookie, `?cursor=${"x".repeat(3000)}`)).status, 400);
  // Over the max is clamped, like every list.
  assert.equal((await list(h, a.cookie, "?limit=5000")).json.connections.length, 3);
});

// ---------- revoke one ----------

test("revoke: the grant's access token gets 401 on /mcp and REST, and its refresh token is dead", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  const client = await registerClient(h);
  const tokens = await connect(h, client, a.user);
  assert.equal(await mcpStatus(h, tokens.access_token), 200, "precondition: the connection works");
  assert.equal(await restStatus(h, tokens.access_token), 200);

  const [conn] = (await list(h, a.cookie)).json.connections;
  const res = await disconnect(h, a.cookie, conn.id);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });

  assert.equal(await mcpStatus(h, tokens.access_token), 401, "access token revoked on /mcp");
  assert.equal(await restStatus(h, tokens.access_token), 401, "access token revoked on REST");
  const refreshed = await tokenRequest(h, {
    grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id,
  });
  assert.equal(refreshed.status, 400);
  assert.equal(refreshed.json.error, "invalid_grant", "the refresh token cannot mint a new access token");
  assert.deepEqual((await list(h, a.cookie)).json.connections, []);
  const left = await h.env.OAUTH_KV.list({ prefix: `token:${a.user.id}:` });
  assert.equal(left.keys.length, 0, "every token under the grant is gone");

  // Revoking again is a 404, like any missing id.
  assert.equal((await disconnect(h, a.cookie, conn.id)).status, 404);
});

test("tenant isolation: B cannot list or revoke A's grant; foreign, missing and malformed ids are the same 404", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  const b = await makeUser(h, "b@example.com");
  const client = await registerClient(h);
  const tokens = await connect(h, client, a.user);
  const [conn] = (await list(h, a.cookie)).json.connections;

  assert.deepEqual((await list(h, b.cookie)).json.connections, [], "B sees none of A's connections");

  const foreign = await disconnect(h, b.cookie, conn.id);
  const missing = await disconnect(h, b.cookie, "AAAAAAAAAAAAAAAA");
  const malformed = await disconnect(h, b.cookie, `${conn.id}:x`);
  assert.equal(foreign.status, 404);
  assert.equal(foreign.json.error.code, "connection_not_found");
  assert.deepEqual(errorShape(foreign), errorShape(missing), "a foreign id reads exactly like a missing one");
  assert.deepEqual(errorShape(foreign), errorShape(malformed));

  assert.equal(await mcpStatus(h, tokens.access_token), 200, "A's connection survived B's attempt");
  assert.equal((await list(h, a.cookie)).json.connections.length, 1);
});

// ---------- auth class ----------

test("session-only: tb_ and OAuth bearers get 401; a cookie DELETE without X-Toolbox-Page gets 403", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  const tokens = await connect(h, await registerClient(h), a.user);
  const tb = await issueToken(h.db, a.user.id, "agent");
  const [conn] = (await list(h, a.cookie)).json.connections;

  for (const bearer of [tb, tokens.access_token]) {
    const auth = { authorization: `Bearer ${bearer}`, "x-toolbox-page": "1" };
    const get = await api(h, "GET", "/api/v1/account/connections", auth);
    assert.equal(get.status, 401);
    const del = await api(h, "DELETE", `/api/v1/account/connections/${conn.id}`, auth);
    assert.equal(del.status, 401);
    const all = await api(h, "POST", "/api/v1/account/sessions/revoke-all", auth);
    assert.equal(all.status, 401, "a connected assistant cannot disconnect everything either");
  }
  assert.equal((await api(h, "GET", "/api/v1/account/connections")).status, 401, "anonymous");

  const csrf = await api(h, "DELETE", `/api/v1/account/connections/${conn.id}`, { cookie: a.cookie });
  assert.equal(csrf.status, 403);
  assert.equal(csrf.json.error.code, "csrf_check_failed");
  assert.equal(await mcpStatus(h, tokens.access_token), 200, "nothing above revoked the grant");
});

// ---------- reused ids ----------

test("reused id: a leftover grant is invisible to the new holder of the id, and sign out everywhere sweeps it", async () => {
  const h = await harness();
  const old = await createUser(h.db, { name: "Old", email: "old@example.com" });
  const client = await registerClient(h);
  await connect(h, client, old);
  // Delete the account WITHOUT the KV cleanup: the grant survives.
  await deleteUserAccount(h.db, {}, old, registry);
  const next = await makeUser(h, "new@example.com");
  assert.equal(next.user.id, old.id, "precondition: SQLite reused the deleted id");
  const [leftover] = (await getOAuthApi(oauthProviderOptions(h.env), h.env).listUserGrants(String(old.id))).items;
  assert.ok(leftover, "precondition: the old grant is still in KV");

  assert.deepEqual((await list(h, next.cookie)).json.connections, [], "not shown to the new account");
  assert.equal((await disconnect(h, next.cookie, leftover.id)).status, 404, "nor confirmed to exist");

  const out = await signOutEverywhere(h, next.cookie);
  assert.equal(out.status, 200);
  assert.equal(out.json.connections_revoked, 1, "the sweep revokes every grant under the id");
  assert.equal((await h.env.OAUTH_KV.list({ prefix: `grant:${old.id}:` })).keys.length, 0);
});

test("grants issued before the uid was in the metadata are matched by email", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  const client = await registerClient(h, "Earlier");
  const oauth = getOAuthApi(oauthProviderOptions(h.env), h.env);
  const { challenge } = pkce();
  const authRequest = await oauth.parseAuthRequest(new Request(authorizeUrl(client.client_id, challenge)));
  await oauth.completeAuthorization({
    request: authRequest,
    userId: String(a.user.id),
    metadata: { email: "A@example.com" },
    scope: ["toolbox"],
    props: { userId: String(a.user.id), uid: a.user.uid, email: a.user.email },
  });
  const r = await list(h, a.cookie);
  assert.equal(r.json.connections.length, 1);
  assert.equal(r.json.connections[0].client_name, "Earlier");
  assert.equal((await disconnect(h, a.cookie, r.json.connections[0].id)).status, 200);
});

test("grantBelongsTo: uid wins when present; email only for uid-less metadata; fails closed", () => {
  const owner = { uid: "u1", email: "a@example.com" };
  assert.equal(grantBelongsTo({ metadata: { uid: "u1", email: "x@example.com" } }, owner), true);
  assert.equal(grantBelongsTo({ metadata: { uid: "u2", email: "a@example.com" } }, owner), false, "a uid mismatch is never rescued by the email");
  assert.equal(grantBelongsTo({ metadata: { email: "A@EXAMPLE.COM" } }, owner), true);
  assert.equal(grantBelongsTo({ metadata: { email: "b@example.com" } }, owner), false);
  assert.equal(grantBelongsTo({ metadata: {} }, owner), false);
  assert.equal(grantBelongsTo({ metadata: { email: null } }, { uid: "u1", email: null }), false);
  assert.equal(grantBelongsTo({ metadata: null }, owner), false);
  assert.equal(grantBelongsTo({ metadata: { uid: "u1" } }, { uid: null, email: null }), false);
});

// ---------- sign out everywhere ----------

test("sign out everywhere: every session and every connection is revoked; tb_ tokens keep working", async () => {
  const h = await harness();
  const a = await makeUser(h, "a@example.com");
  const b = await makeUser(h, "b@example.com");
  const c1 = await registerClient(h, "One");
  const c2 = await registerClient(h, "Two");
  const t1 = await connect(h, c1, a.user);
  const t2 = await connect(h, c2, a.user);
  const bTokens = await connect(h, c1, b.user);
  const tb = await issueToken(h.db, a.user.id, "agent");
  const second = await createSession(h.db, a.user.id);

  const out = await signOutEverywhere(h, a.cookie);
  assert.equal(out.status, 200);
  assert.equal(out.json.ok, true);
  assert.equal(out.json.connections_revoked, 2);
  assert.ok(out.json.revoked >= 2, "sessions revoked too");
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);

  for (const [t, c] of [[t1, c1], [t2, c2]]) {
    assert.equal(await mcpStatus(h, t.access_token), 401);
    const refreshed = await tokenRequest(h, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: c.client_id });
    assert.equal(refreshed.status, 400);
    assert.equal(refreshed.json.error, "invalid_grant");
  }
  assert.equal((await list(h, a.cookie)).status, 401, "the caller's session is gone");
  assert.equal((await list(h, `__Host-tb_session=${second.token}`)).status, 401, "and every other session");

  assert.equal(await mcpStatus(h, tb), 200, "tb_ tokens are managed on /tools and are not touched");
  assert.equal(await mcpStatus(h, bTokens.access_token), 200, "another user's connection is untouched");
});

// ---------- without the provider, and failure paths ----------

test("app-only entry (no OAuth provider): empty list, DELETE 404, sign out everywhere still works", async () => {
  const { app, sessions } = await setup({ withSessions: true });
  const get = await app.handle(new Request("http://test/api/v1/account/connections", { headers: { cookie: sessions.a } }));
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), { connections: [], next_cursor: null });
  const del = await app.handle(new Request("http://test/api/v1/account/connections/AAAAAAAAAAAAAAAA", {
    method: "DELETE", headers: { cookie: sessions.a, "x-toolbox-page": "1" },
  }));
  assert.equal(del.status, 404);
  const out = await app.handle(new Request("http://test/api/v1/account/sessions/revoke-all", {
    method: "POST", headers: { cookie: sessions.a, "x-toolbox-page": "1" },
  }));
  assert.equal(out.status, 200);
  assert.equal((await out.json()).connections_revoked, 0);
});

// A stub of the provider helpers, for the failure paths the real
// provider does not produce on demand.
function stubProvider(userId, uid, overrides = {}) {
  const grants = [
    { id: "grantAAAAAAAAAAA", clientId: "https://cimd.example.com/client.json", userId: String(userId), scope: ["toolbox"], metadata: { uid }, createdAt: 1764000000 },
    { id: "grantBBBBBBBBBBB", clientId: "dcr-client", userId: String(userId), scope: "not-a-list", metadata: { uid } },
  ];
  return {
    async listUserGrants() { return { items: grants }; },
    async lookupClient(clientId) {
      if (clientId.startsWith("https://")) throw new Error("metadata document unavailable");
      return { clientId, clientName: "" };
    },
    async revokeGrant() {},
    ...overrides,
  };
}

test("list: an unresolvable client name, odd scopes and a missing timestamp degrade to null/[]", async () => {
  const probe = await setup({ withSessions: true });
  const app = createApp({ db: probe.db, foodProviders: [], env: testEnv({ OAUTH_PROVIDER: stubProvider(probe.users.a.id, probe.users.a.uid) }) });
  const res = await app.handle(new Request("http://test/api/v1/account/connections", { headers: { cookie: probe.sessions.a } }));
  assert.equal(res.status, 200);
  const { connections } = await res.json();
  assert.equal(connections.length, 2);
  const cimd = connections.find((c) => c.id === "grantAAAAAAAAAAA");
  assert.equal(cimd.client_name, null, "a failed metadata fetch does not fail the list");
  assert.equal(cimd.created_at, "2025-11-24T16:00:00.000Z");
  assert.equal(cimd.expires_at, null);
  const dcr = connections.find((c) => c.id === "grantBBBBBBBBBBB");
  assert.equal(dcr.client_name, null);
  assert.deepEqual(dcr.scopes, []);
  assert.equal(dcr.created_at, null);
  assert.equal(connections[0].id, "grantAAAAAAAAAAA", "newest first; undated last");
});

test("sign out everywhere: a KV failure part way is reported, and the sessions are revoked anyway", async () => {
  const probe = await setup({ withSessions: true });
  let calls = 0;
  const provider = stubProvider(probe.users.a.id, probe.users.a.uid, {
    async revokeGrant() {
      calls += 1;
      if (calls === 2) throw new Error("kv unavailable");
    },
  });
  const app = createApp({ db: probe.db, foodProviders: [], env: testEnv({ OAUTH_PROVIDER: provider }) });
  const errors = [];
  const original = console.error;
  console.error = (msg) => errors.push(String(msg));
  let res;
  try {
    res = await app.handle(new Request("http://test/api/v1/account/sessions/revoke-all", {
      method: "POST", headers: { cookie: probe.sessions.a, "x-toolbox-page": "1" },
    }));
  } finally {
    console.error = original;
  }
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error.code, "connections_revoke_incomplete");
  assert.ok(body.error.request_id, "the failure carries its request id");
  assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.ok(errors.some((e) => e.includes("oauth_revoke_all_failed") && e.includes("revoked=1")));
  assert.ok(!errors.some((e) => e.includes("grantBBBBBBBBBBB")), "grant ids are never logged");
  const after = await app.handle(new Request("http://test/api/v1/account", { headers: { cookie: probe.sessions.a } }));
  assert.equal(after.status, 401, "the session was revoked before the KV sweep");
});
