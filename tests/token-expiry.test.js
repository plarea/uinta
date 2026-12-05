// Token sprawl + expiry (issue #45):
//   - magic-link verify mints a tb_ token ONLY when it is displayed
//     (the JSON response and the no-`next` token page); the `next`
//     redirect path mints nothing
//   - no token ever appears in a URL (the old /tools#token= fragment)
//   - core_api_tokens.expires_at (nullable) is enforced: expired tokens
//     get 401 on REST (authenticate) and on /mcp through the OAuth
//     provider (resolveExternalToken)
//   - POST /api/v1/tokens accepts an optional expiry

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createUser, issueToken, mintToken, parseTokenExpiry } from "../src/core/auth.js";
import { MAGIC_LINK_TOKEN_TTL_DAYS } from "../src/core/magic-links.js";
import { createSession } from "../src/core/sessions.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { all, run } from "../src/core/db.js";
import { setSetting } from "../src/core/observability.js";
import { createApp, registry } from "../src/index.js";

const { createOAuthProvider } = await import("../src/oauth.js");
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const BASE = "https://toolbox.txe.app";
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const PAST = () => new Date(Date.now() - 60 * 1000).toISOString();
const FUTURE = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

async function harness() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  // Signups are closed by default (#47); these tests create accounts.
  await setSetting(db, "signups_enabled", "true");
  const sent = [];
  const env = {
    DB: db,
    OAUTH_KV: createMemoryKv(),
    EMAIL: { async send(message) { sent.push(message); } },
    APP_BASE_URL: BASE,
  };
  const provider = createOAuthProvider(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = (request) => provider.fetch(request, env, ctx);
  const app = createApp({ db, env, foodProviders: [] });
  return { db, env, sent, call, app };
}

async function signInAndRedeem(h, email, { next, json = false } = {}) {
  const before = h.sent.length;
  const post = await h.app.handle(new Request("http://test/auth/magic-link", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, ...(next ? { next } : {}) }),
  }));
  assert.equal(post.status, 200);
  assert.equal(h.sent.length, before + 1);
  const token = /token=(ml_[0-9a-f]+)/.exec(h.sent[h.sent.length - 1].text)[1];
  return h.app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json", ...(json ? { accept: "application/json" } : {}) },
    body: JSON.stringify({ token }),
  }));
}

const tokenCount = async (db) => (await all(db, "SELECT COUNT(*) AS n FROM core_api_tokens"))[0].n;

test("verify with `next` mints NO tb_ token (it would never be shown)", async () => {
  const h = await harness();
  const res = await signInAndRedeem(h, "redirect@example.com", { next: "/tools" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/tools");
  assert.match(res.headers.get("set-cookie"), /^__Host-tb_session=/, "the session is still created");
  assert.equal(await tokenCount(h.db), 0, "no api token was minted on the redirect path");
  const body = await res.text();
  assert.ok(!body.includes("tb_"), "and nothing shows one");
});

test("verify mints a token exactly when it is displayed: token page and JSON", async () => {
  const h = await harness();
  const page = await signInAndRedeem(h, "page@example.com");
  assert.equal(page.status, 200);
  const html = await page.text();
  const shown = /(tb_[0-9a-f]{64})/.exec(html)[1];
  assert.equal(await tokenCount(h.db), 1, "one token, and it is the one on the page");

  const json = await signInAndRedeem(h, "json@example.com", { json: true });
  const body = await json.json();
  assert.match(body.token, /^tb_[0-9a-f]{64}$/);
  assert.equal(await tokenCount(h.db), 2);
  assert.notEqual(body.token, shown);

  // Both carry the default expiry: MAGIC_LINK_TOKEN_TTL_DAYS from now.
  const rows = await all(h.db, "SELECT expires_at, created_at FROM core_api_tokens WHERE label = 'magic-link'");
  assert.equal(rows.length, 2);
  for (const r of rows) {
    const days = (Date.parse(r.expires_at) - Date.parse(r.created_at)) / 86400000;
    assert.ok(Math.abs(days - MAGIC_LINK_TOKEN_TTL_DAYS) < 0.01, `expires in ~${MAGIC_LINK_TOKEN_TTL_DAYS} days`);
  }
  assert.ok(rows.some((r) => r.expires_at === body.expires_at), "JSON response reports the stored expiry");
  assert.ok(html.includes("It expires on"), "the page tells the user when it expires");
});

test("no token appears in any URL: no #token= fragment on the verify page", async () => {
  const h = await harness();
  const res = await signInAndRedeem(h, "nofrag@example.com");
  const html = await res.text();
  assert.ok(!/#token=/.test(html), "no fragment hand-off");
  assert.ok(/<a href="\/tools">/.test(html), "links to plain /tools (the session cookie signs the page in)");
  for (const href of html.matchAll(/(?:href|action)="([^"]*)"/g)) {
    assert.ok(!/tb_/.test(href[1]), `no token in ${href[1]}`);
  }

  const tools = await h.app.handle(new Request("http://test/tools"));
  const toolsHtml = await tools.text();
  assert.ok(!toolsHtml.includes("location.hash"), "/tools no longer reads a token from the fragment");
});

test("expired tokens get 401 on REST; unexpired and null-expiry tokens work", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "E", email: "e@example.com" });
  await registry.setEnabled(h.db, user.id, "calories", true);
  const get = (token) => h.app.handle(new Request("http://test/api/v1/modules", {
    headers: { authorization: `Bearer ${token}` },
  }));

  const forever = await issueToken(h.db, user.id, "forever");
  const future = (await mintToken(h.db, user.id, "future", { expiresAt: FUTURE() })).token;
  const expired = (await mintToken(h.db, user.id, "expired", { expiresAt: PAST() })).token;
  assert.equal((await get(forever)).status, 200, "NULL expires_at never expires");
  assert.equal((await get(future)).status, 200);
  const dead = await get(expired);
  assert.equal(dead.status, 401);
  assert.equal((await dead.json()).error.code, "unauthorized");

  // A token that expires between calls stops working at that moment.
  await run(h.db, "UPDATE core_api_tokens SET expires_at = ? WHERE label = 'future'", PAST());
  assert.equal((await get(future)).status, 401);
});

test("expired tokens get 401 on /mcp through the OAuth provider; live ones work", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "M", email: "m@example.com" });
  await registry.setEnabled(h.db, user.id, "calories", true);
  const mcp = (token) => h.call(new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));

  const live = (await mintToken(h.db, user.id, "live", { expiresAt: FUTURE() })).token;
  const never = await issueToken(h.db, user.id, "never");
  const expired = (await mintToken(h.db, user.id, "expired", { expiresAt: PAST() })).token;
  assert.equal((await mcp(live)).status, 200);
  assert.equal((await mcp(never)).status, 200);
  assert.equal((await mcp(expired)).status, 401, "expired tb_ token refused on /mcp");

  const rest = await h.call(new Request(`${BASE}/api/v1/modules`, {
    headers: { authorization: `Bearer ${expired}` },
  }));
  assert.equal(rest.status, 401, "and on REST through the provider");
});

test("POST /api/v1/tokens: optional expiry (expires_in_days or expires_at)", async () => {
  const h = await harness();
  const { token } = await createSession(h.db, (await createUser(h.db, { name: "T", email: "t@example.com" })).id);
  const page = { cookie: `tb_session=${token}`, "x-toolbox-page": "1" };
  const mint = (body) => h.app.handle(new Request("http://test/api/v1/tokens", {
    method: "POST",
    headers: { ...page, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

  const none = await (await mint({ label: "plain" })).json();
  assert.equal(none.expires_at, null, "no expiry unless asked");

  const days = await mint({ label: "30d", expires_in_days: 30 });
  assert.equal(days.status, 201);
  const dj = await days.json();
  const delta = (Date.parse(dj.expires_at) - Date.now()) / 86400000;
  assert.ok(Math.abs(delta - 30) < 0.01);

  const at = FUTURE();
  const abs = await (await mint({ label: "at", expires_at: at })).json();
  assert.equal(abs.expires_at, at);

  // The list shows the expiry (never token material).
  const list = await (await h.app.handle(new Request("http://test/api/v1/tokens", { headers: page }))).json();
  assert.equal(list.tokens.find((t) => t.id === dj.id).expires_at, dj.expires_at);

  for (const bad of [
    { expires_in_days: 0 }, { expires_in_days: -1 }, { expires_in_days: 1.5 },
    { expires_in_days: "30" }, { expires_in_days: 100000 },
    { expires_at: "not a date" }, { expires_at: PAST() }, { expires_at: 12345 },
    { expires_at: new Date(Date.now() + 4000 * 86400000).toISOString() },
    { expires_in_days: 5, expires_at: FUTURE() },
  ]) {
    const res = await mint({ label: "bad", ...bad });
    assert.equal(res.status, 400, `rejects ${JSON.stringify(bad)}`);
    assert.equal((await res.json()).error.code, "validation_error");
  }
});

test("parseTokenExpiry: null when absent", () => {
  assert.equal(parseTokenExpiry({}), null);
  assert.equal(parseTokenExpiry(undefined), null);
  assert.equal(parseTokenExpiry({ expires_in_days: null, expires_at: null }), null);
});

test("migration 0016 adds a nullable expires_at; pre-existing rows stay NULL", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  const cols = await all(db, "PRAGMA table_info(core_api_tokens)");
  const col = cols.find((c) => c.name === "expires_at");
  assert.ok(col, "expires_at column exists");
  assert.equal(col.notnull, 0, "nullable");
  const user = await createUser(db, { name: "Old", email: "old@example.com" });
  const t = await mintToken(db, user.id, "legacy");
  assert.equal(t.expiresAt, null);
  assert.equal((await all(db, "SELECT expires_at FROM core_api_tokens"))[0].expires_at, null);
});
