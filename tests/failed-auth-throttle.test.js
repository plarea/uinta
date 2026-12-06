// Bounded failed-auth logging and per-client throttling (issue #89, L15).

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { all } from "../src/core/db.js";
import {
  FAILED_AUTH_LIMIT, FAILED_AUTH_LOG_GLOBAL, FAILED_AUTH_LOG_PER_CLIENT, PUBLIC_LIMIT,
  WINDOW_MS, WindowCounter, clientKey, resetThrottleState, setThrottleClock, setThrottleMaxKeys,
} from "../src/core/throttle.js";

// The counters are isolate-wide module state; each case starts clean, at
// a pinned instant 30s into a minute, so a minute boundary can never
// fall inside a loop below.
const T0 = Date.UTC(2026, 11, 5, 12, 0, 30);
let now = T0;
beforeEach(() => {
  resetThrottleState();
  now = T0;
  setThrottleClock(() => now);
});
afterEach(() => { setThrottleClock(null); setThrottleMaxKeys(null); });

const bad = (app, ip, path = "/api/v1/modules") => app.handle(new Request(`http://test${path}`, {
  headers: { authorization: "Bearer tb_not_a_real_token", ...(ip ? { "cf-connecting-ip": ip } : {}) },
}));

const logRows = (db) => all(db, "SELECT name, status, error_code FROM core_request_log WHERE user_id IS NULL");

test("1,000 failed-auth requests from one client write a bounded number of log rows", async () => {
  const { app, db } = await setup();
  const statuses = new Map();
  for (let i = 0; i < 1000; i++) {
    const res = await bad(app, "203.0.113.7");
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
    if (res.status === 429) assert.equal(res.headers.get("retry-after"), "60");
  }
  assert.equal(statuses.get(401), FAILED_AUTH_LIMIT, "the first FAILED_AUTH_LIMIT failures are ordinary 401s");
  assert.equal(statuses.get(429), 1000 - FAILED_AUTH_LIMIT, "then 429");

  const rows = await logRows(db);
  // PER_CLIENT ordinary rows + the "suppressed" summary + the "throttled" summary.
  assert.equal(rows.length, FAILED_AUTH_LOG_PER_CLIENT + 2);
  assert.equal(rows.filter((r) => r.error_code === "auth_suppressed").length, 1);
  assert.equal(rows.filter((r) => r.error_code === "auth_throttled").length, 1);
  assert.ok(rows.length < 20, `bounded: ${rows.length} rows for 1,000 requests`);
});

test("a throttled client does not affect another client, and a valid token is never throttled", async () => {
  const { app, tokens } = await setup();
  for (let i = 0; i < FAILED_AUTH_LIMIT + 5; i++) await bad(app, "203.0.113.20");
  assert.equal((await bad(app, "203.0.113.20")).status, 429, "the noisy client is throttled");
  assert.equal((await bad(app, "203.0.113.21")).status, 401, "another client still gets 401");
  const ok = await app.handle(new Request("http://test/api/v1/modules", {
    headers: { authorization: `Bearer ${tokens.a}`, "cf-connecting-ip": "203.0.113.20" },
  }));
  assert.equal(ok.status, 200, "a request that authenticates is never throttled, even from the noisy client");
});

test("only failed credentials (401) count toward the throttle; a 403 keeps its status", async () => {
  const { app, users } = await setup();
  // An OAuth-authenticated caller (handleAuthed) on a session-only route is a 403, every time.
  const wrongPlane = () => app.handleAuthed(new Request("http://test/api/v1/modules", {
    method: "PATCH",
    headers: { "cf-connecting-ip": "203.0.113.25", "content-type": "application/json" },
    body: JSON.stringify({ key: "tasks", enabled: true }),
  }), users.a);
  for (let i = 0; i < FAILED_AUTH_LIMIT * 2; i++) assert.equal((await wrongPlane()).status, 403, `attempt ${i + 1}`);
  assert.equal((await bad(app, "203.0.113.25")).status, 401, "and the client's failed-credential budget is untouched");
});

test("a full counter table fails open: a new client is never 429-ed, a counted one still is", async () => {
  setThrottleMaxKeys(3);
  const { app } = await setup();
  const verify = (ip) => app.handle(new Request("http://test/auth/verify?token=x", {
    headers: { "cf-connecting-ip": ip, accept: "application/json" },
  }));
  // Three clients fill both the failed-credential and public tables.
  for (const ip of ["203.0.113.101", "203.0.113.102", "203.0.113.103"]) {
    await bad(app, ip);
    await verify(ip);
  }
  // A new client is not admitted to the tables, so it is never throttled...
  for (let i = 0; i < FAILED_AUTH_LIMIT + 5; i++) {
    assert.equal((await bad(app, "203.0.113.104")).status, 401, `failed credential ${i + 1}`);
  }
  for (let i = 0; i < PUBLIC_LIMIT + 5; i++) {
    assert.notEqual((await verify("203.0.113.104")).status, 429, `public request ${i + 1}`);
  }
  // ...while a client already in the table is still counted and throttled.
  for (let i = 0; i < FAILED_AUTH_LIMIT; i++) await bad(app, "203.0.113.101");
  assert.equal((await bad(app, "203.0.113.101")).status, 429);
});

test("a bearer sent to a session-only or admin route is refused without a lookup and is not counted", async () => {
  const { app, tokens } = await setup();
  const ip = "203.0.113.26";
  const call = (path, bearer) => app.handle(new Request(`http://test${path}`, {
    headers: { authorization: `Bearer ${bearer}`, "cf-connecting-ip": ip },
  }));
  // A VALID token on routes that take no data credential: always 401, never 429.
  for (const path of ["/api/v1/tokens", "/api/v1/account/sessions", "/api/v1/admin/users"]) {
    for (let i = 0; i < FAILED_AUTH_LIMIT + 1; i++) {
      assert.equal((await call(path, tokens.a)).status, 401, `${path} attempt ${i + 1}`);
    }
  }
  // The same IP's real failed-credential budget is untouched.
  assert.equal((await bad(app, ip)).status, 401, "a later bad tb_ token from that IP is still a plain 401");
  // And bad tokens on a data route still count, as before.
  for (let i = 0; i < FAILED_AUTH_LIMIT; i++) await bad(app, "203.0.113.27");
  assert.equal((await bad(app, "203.0.113.27")).status, 429);
});

test("an OAuth-shaped bearer's 401 is not counted, so its client can still refresh", async () => {
  const { app } = await setup();
  const oauthShaped = () => app.handle(new Request("http://test/api/v1/modules", {
    headers: { authorization: "Bearer 1:grantid:expiredsecret", "cf-connecting-ip": "203.0.113.26" },
  }));
  for (let i = 0; i < FAILED_AUTH_LIMIT * 2; i++) assert.equal((await oauthShaped()).status, 401, `attempt ${i + 1}`);
  assert.equal((await bad(app, "203.0.113.26")).status, 401, "and a tb_ failure from that client is still a plain 401");
});

test("an arbitrary non-tb_ bearer cannot opt out of the throttle", async () => {
  const { app } = await setup();
  const garbage = () => app.handle(new Request("http://test/api/v1/modules", {
    headers: { authorization: "Bearer x", "cf-connecting-ip": "203.0.113.28" },
  }));
  for (let i = 0; i < FAILED_AUTH_LIMIT; i++) assert.equal((await garbage()).status, 401, `attempt ${i + 1}`);
  const over = await garbage();
  assert.equal(over.status, 429);
  assert.equal((await over.json()).error.code, "rate_limited");
});

test("requests with no Authorization header are never throttled, only log-bounded", async () => {
  const { app, db } = await setup();
  const anon = () => app.handle(new Request("http://test/api/v1/modules", { headers: { "cf-connecting-ip": "203.0.113.29" } }));
  for (let i = 0; i < FAILED_AUTH_LIMIT * 3; i++) assert.equal((await anon()).status, 401, `attempt ${i + 1}`);
  assert.ok((await logRows(db)).length <= FAILED_AUTH_LOG_PER_CLIENT + 2, "log rows stay bounded");
});

test("a failed token on a path outside the API surface is counted and throttled, but writes no log row", async () => {
  const { app, db } = await setup();
  const ip = "203.0.113.34";
  for (const path of ["/nope", "/api/v1"]) {
    resetThrottleState();
    const guess = () => bad(app, ip, path);
    for (let i = 0; i < FAILED_AUTH_LIMIT; i++) assert.equal((await guess()).status, 401, `${path} attempt ${i + 1}`);
    assert.equal((await guess()).status, 429, path);
  }
  assert.equal((await logRows(db)).length, 0, "nothing is logged for non-API paths");
  // A throttle that tripped on a non-API path must not use up the one
  // `auth_throttled` summary slot: a later flood on the API surface from
  // the same client still gets its row.
  resetThrottleState();
  for (let i = 0; i < FAILED_AUTH_LIMIT + 1; i++) await bad(app, ip, "/nope");
  assert.equal((await bad(app, ip)).status, 429);
  const rows = await logRows(db);
  assert.deepEqual(rows.map((r) => r.error_code), ["auth_throttled"]);
  // The count is shared with the API surface.
  resetThrottleState();
  for (let i = 0; i < FAILED_AUTH_LIMIT; i++) await bad(app, ip, "/nope");
  assert.equal((await bad(app, ip)).status, 429);
});

test("logout is not budgeted: a signed-in user can always sign out from a busy address", async () => {
  const { app, sessions } = await setup({ withSessions: true });
  const ip = "203.0.113.27";
  for (let i = 0; i < PUBLIC_LIMIT; i++) {
    assert.equal((await app.handle(new Request("http://test/auth/verify?token=x", { headers: { "cf-connecting-ip": ip } }))).status, 400);
  }
  assert.equal((await app.handle(new Request("http://test/auth/verify?token=x", { headers: { "cf-connecting-ip": ip } }))).status, 429);
  const out = await app.handle(new Request("http://test/auth/logout", {
    method: "POST", headers: { cookie: sessions.a, "cf-connecting-ip": ip },
  }));
  assert.equal(out.status, 200);
  assert.ok(out.headers.get("set-cookie"), "the cookie is cleared");
  // The session is gone.
  const after = await app.handle(new Request("http://test/api/v1/account", { headers: { cookie: sessions.a } }));
  assert.equal(after.status, 401);
});

test("many distinct clients are bounded by the global log budget", async () => {
  const { app, db } = await setup();
  for (let i = 0; i < FAILED_AUTH_LOG_GLOBAL + 200; i++) {
    const res = await bad(app, `198.18.${Math.floor(i / 250)}.${i % 250}`);
    assert.equal(res.status, 401);
  }
  assert.equal((await logRows(db)).length, FAILED_AUTH_LOG_GLOBAL);
});

test("no client IP (local dev, tests): never throttled and every failure is logged", async () => {
  const { app, db } = await setup();
  for (let i = 0; i < 50; i++) assert.equal((await bad(app, null)).status, 401);
  assert.equal((await logRows(db)).length, 50);
});

test("a new minute starts a new budget (window rollover on the request path)", async () => {
  const { app, db } = await setup();
  for (let i = 0; i < FAILED_AUTH_LIMIT + 3; i++) await bad(app, "203.0.113.50");
  assert.equal((await bad(app, "203.0.113.50")).status, 429);
  now += WINDOW_MS;
  assert.equal((await bad(app, "203.0.113.50")).status, 401, "the client is answered normally again");
  assert.ok((await logRows(db)).length > FAILED_AUTH_LOG_PER_CLIENT + 2, "and is logged again in the new window");
});

test("public /auth and /invite pages: a per-client request budget, then 429", async () => {
  const { app } = await setup();
  const hit = (ip, path) => app.handle(new Request(`http://test${path}`, { headers: { "cf-connecting-ip": ip } }));
  for (let i = 0; i < PUBLIC_LIMIT; i++) {
    assert.equal((await hit("203.0.113.30", "/auth/verify?token=ml_nope")).status, 400);
  }
  const over = await hit("203.0.113.30", "/invite/inv_nope");
  assert.equal(over.status, 429, "the budget is shared by /auth/* and /invite/*");
  assert.equal(over.headers.get("retry-after"), "60");
  assert.equal((await hit("203.0.113.31", "/auth/verify?token=ml_nope")).status, 400, "another client is unaffected");
  // Browser-facing pages answer with a page, not a raw JSON error.
  const page = await hit("203.0.113.30", "/auth/verify?token=ml_nope");
  assert.equal(page.status, 429);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.equal(page.headers.get("retry-after"), "60");
  assert.match(await page.text(), /Too many requests/);
  const invitePage = await hit("203.0.113.30", "/invite/inv_nope");
  assert.match(invitePage.headers.get("content-type"), /text\/html/);
  const jsonVerify = await app.handle(new Request("http://test/auth/verify?token=x", {
    headers: { "cf-connecting-ip": "203.0.113.30", accept: "application/json" },
  }));
  assert.equal(jsonVerify.status, 429);
  assert.equal((await jsonVerify.json()).error.code, "rate_limited", "a JSON client keeps the JSON error");
  assert.equal((await hit("203.0.113.30", "/docs")).status, 200, "other public pages are not counted");
});

test("/auth/magic-link shares the public budget with /auth/verify and /invite/*", async () => {
  const { app } = await setup();
  const ip = "203.0.113.32";
  const link = (i) => app.handle(new Request("http://test/auth/magic-link", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ email: `budget${i}@example.com` }),
  }));
  const verify = () => app.handle(new Request("http://test/auth/verify?token=ml_nope", { headers: { "cf-connecting-ip": ip } }));
  for (let i = 0; i < PUBLIC_LIMIT - 5; i++) assert.notEqual((await link(i)).status, 429, `magic-link ${i + 1}`);
  for (let i = 0; i < 5; i++) assert.equal((await verify()).status, 400, `verify ${i + 1}`);
  const over = await link(999);
  assert.equal(over.status, 429, "the mixed paths used up one shared budget");
  assert.equal((await over.json()).error.code, "rate_limited");
});

test("the Workers Rate Limiting binding also tightens the public budget (pub:<client>)", async () => {
  const calls = [];
  const env = { AUTH_RATE_LIMIT: { async limit({ key }) { calls.push(key); return { success: false }; } } };
  const { app } = await setup({ env });
  const res = await app.handle(new Request("http://test/invite/x", {
    headers: { "cf-connecting-ip": "203.0.113.33", accept: "application/json" },
  }));
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error.code, "rate_limited");
  assert.deepEqual(calls, ["pub:203.0.113.33"]);
  const docs = await app.handle(new Request("http://test/docs", { headers: { "cf-connecting-ip": "203.0.113.33" } }));
  assert.equal(docs.status, 200, "an unbudgeted public page never consults the binding");
  assert.equal(calls.length, 1);
});

test("the Workers Rate Limiting binding decides when bound", async () => {
  const calls = [];
  let allow = false;
  const env = { AUTH_RATE_LIMIT: { async limit({ key }) { calls.push(key); return { success: allow }; } } };
  const { app, db } = await setup({ env });
  const denied = await bad(app, "203.0.113.40");
  assert.equal(denied.status, 429, "binding says no -> 429 on the first failure");
  assert.deepEqual(calls, ["fail:203.0.113.40"]);
  allow = true;
  assert.equal((await bad(app, "203.0.113.41")).status, 401, "binding says yes -> ordinary 401");
  const rows = await logRows(db);
  assert.deepEqual(rows.map((r) => r.error_code).sort(), ["auth_throttled", "unauthorized"],
    "the allowed failure, plus one summary row recording that the first client was throttled");

  // Whichever trips first (the bound limiter here, from its 10th call; the in-isolate
  // count at 31 later), a client gets exactly one throttled summary row per window.
  resetThrottleState();
  let n = 0;
  const early = await setup({ env: { AUTH_RATE_LIMIT: { async limit() { n += 1; return { success: n < 10 }; } } } });
  for (let i = 0; i < 100; i++) await bad(early.app, "203.0.113.43");
  const earlyRows = await logRows(early.db);
  assert.equal(earlyRows.filter((r) => r.error_code === "auth_throttled").length, 1);

  // A binding that throws fails open.
  const broken = await setup({ env: { AUTH_RATE_LIMIT: { async limit() { throw new Error("down"); } } } });
  assert.equal((await bad(broken.app, "203.0.113.42")).status, 401);
});

test("WindowCounter: fixed windows reset, and a full table stops admitting new keys", () => {
  const c = new WindowCounter({ windowMs: 1000, maxKeys: 2 });
  assert.equal(c.hit("a", 0), 1);
  assert.equal(c.hit("a", 999), 2);
  assert.equal(c.hit("b", 999), 1);
  assert.equal(c.hit("c", 999), null, "table full: a new key is not admitted");
  assert.equal(c.hit("a", 999), 3, "an existing key still counts");
  assert.equal(c.hit("c", 1000), 1, "a new window starts empty");
});

test("clientKey: IPv4 as is, IPv6 reduced to its /64, none -> null", () => {
  const key = (ip) => clientKey(new Request("http://test/", { headers: ip ? { "cf-connecting-ip": ip } : {} }), {});
  assert.equal(key(null), null);
  assert.equal(key("203.0.113.5"), "203.0.113.5");
  assert.equal(key("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), key("2001:0db8:0001:0002::1"), "same /64, same client");
  assert.notEqual(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"), "different /64");
  assert.equal(key("::1"), "0:0:0:0::/64");
  // An IPv4-mapped address is the same client as the plain IPv4 form.
  assert.equal(key("::ffff:203.0.113.7"), key("203.0.113.7"));
  assert.equal(key("::FFFF:203.0.113.7"), "203.0.113.7");
  assert.equal(key("0:0:0:0:0:ffff:203.0.113.7"), "203.0.113.7", "expanded form");
  assert.equal(key("::ffff:cb00:7107"), "203.0.113.7", "hex form (cb00:7107 = 203.0.113.7)");
  assert.notEqual(key("::ffff:cb00:7107"), key("::1"), "and not the zero /64 shared with ::1");
  // An address ipv6Prefix64 cannot parse keeps its raw text (deliberate).
  assert.equal(key("not:an:address"), "not:an:address");
});

test("clientKey uses readClientIp: behind a trusted local proxy a rotating cf-connecting-ip cannot dodge the throttle", async () => {
  const env = { TRUST_X_FORWARDED_FOR: "1", APP_BASE_URL: "http://localhost:8787" };
  const req = (cf, xff) => new Request("http://test/", { headers: { ...(cf ? { "cf-connecting-ip": cf } : {}), ...(xff ? { "x-forwarded-for": xff } : {}) } });
  assert.equal(clientKey(req("203.0.113.1", "198.51.100.9"), env), "198.51.100.9", "the proxy's address, not the client-sent header");
  assert.equal(clientKey(req("203.0.113.2", "198.51.100.9"), env), "198.51.100.9", "rotating cf-connecting-ip changes nothing");
  assert.equal(clientKey(req("203.0.113.1", null), env), null, "no x-forwarded-for: no usable IP");
  assert.equal(clientKey(req("203.0.113.1", "198.51.100.9"), {}), "203.0.113.1", "deployed: cf-connecting-ip only");

  // End to end through the app: the rotation still reaches 429.
  const { app } = await setup({ env });
  const guess = (i) => app.handle(new Request("http://test/api/v1/modules", {
    headers: { authorization: "Bearer tb_not_a_real_token", "cf-connecting-ip": `203.0.113.${i % 250}`, "x-forwarded-for": "198.51.100.9" },
  }));
  const statuses = [];
  for (let i = 0; i < FAILED_AUTH_LIMIT + 3; i++) statuses.push((await guess(i)).status);
  assert.equal(statuses.filter((s) => s === 401).length, FAILED_AUTH_LIMIT);
  assert.equal(statuses.filter((s) => s === 429).length, 3);
});

// ---- the deployed entry: the OAuth provider authenticates /mcp itself ----

const BASE = "https://toolbox.txe.app";

async function deployed(extraEnv = {}) {
  globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
  const worker = (await import("../src/worker.js")).default;
  const { createLocalDb, applyMigrations } = await import("../src/local/d1-adapter.js");
  const { createMemoryKv } = await import("../src/local/kv-stub.js");
  const db = createLocalDb(":memory:");
  await applyMigrations(db, new URL("../migrations", import.meta.url).pathname);
  const env = { DB: db, OAUTH_KV: createMemoryKv(), APP_BASE_URL: BASE, EMAIL: { async send() {} }, ...extraEnv };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  return { db, call: (request) => worker.fetch(request, env, ctx) };
}

const mcpCall = (call, ip, authorization) => call(new Request(`${BASE}/mcp`, {
  method: "POST",
  headers: {
    "content-type": "application/json", "cf-connecting-ip": ip,
    ...(authorization ? { authorization } : {}),
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
}));

test("deployed entry: a provider-shaped or absent credential keeps the provider's 401 challenge (never 429) and logs nothing", async () => {
  const { call, db } = await deployed();
  for (const [label, auth] of [["provider-shaped", "Bearer 1:grantid:expiredsecret"], ["absent", null]]) {
    for (let i = 0; i < FAILED_AUTH_LIMIT * 3; i++) {
      const res = await mcpCall(call, "203.0.113.60", auth);
      assert.equal(res.status, 401, `${label} attempt ${i + 1}`);
      assert.ok(res.headers.get("www-authenticate"), "the challenge that starts a token refresh is kept");
    }
  }
  assert.equal((await logRows(db)).length, 0, "the provider's failures write no request-log rows");
});

test("deployed entry: guessing tb_ or arbitrary bearers through /mcp is throttled like REST", async () => {
  const { call } = await deployed();
  for (const auth of ["Bearer tb_guess", "Bearer x"]) {
    resetThrottleState();
    for (let i = 0; i < FAILED_AUTH_LIMIT; i++) {
      assert.equal((await mcpCall(call, "203.0.113.61", auth)).status, 401, `${auth} attempt ${i + 1}`);
    }
    const over = await mcpCall(call, "203.0.113.61", auth);
    assert.equal(over.status, 429, auth);
    assert.equal(over.headers.get("retry-after"), "60");
    assert.equal((await over.json()).error.code, "rate_limited");
    assert.equal((await mcpCall(call, "203.0.113.62", auth)).status, 401, "another client is unaffected");
  }
  // The provider treats "/mcp/" and "/mcp/anything" as the API route too, so a
  // trailing slash must not step around the budget; "/mcpx" is not that route.
  for (const path of ["/mcp/", "/mcp/sub"]) {
    resetThrottleState();
    const at = (ip) => call(new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tb_guess", "cf-connecting-ip": ip },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }));
    for (let i = 0; i < FAILED_AUTH_LIMIT; i++) assert.equal((await at("203.0.113.64")).status, 401, `${path} attempt ${i + 1}`);
    assert.equal((await at("203.0.113.64")).status, 429, path);
  }
  // The budget is shared with REST: a client that used it up there is over here.
  resetThrottleState();
  const { app } = await setup();
  for (let i = 0; i < FAILED_AUTH_LIMIT; i++) await bad(app, "203.0.113.63");
  assert.equal((await mcpCall(call, "203.0.113.63", "Bearer tb_guess")).status, 429);
});

test("deployed entry: /oauth/register gets its own per-client budget; /oauth/token does not", async () => {
  const { call } = await deployed();
  const register = (ip) => call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      client_name: "Flood", redirect_uris: ["https://client.example.com/cb"],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  for (let i = 0; i < PUBLIC_LIMIT; i++) assert.equal((await register("203.0.113.70")).status, 201);
  assert.equal((await register("203.0.113.70")).status, 429);
  assert.equal((await register("203.0.113.71")).status, 201, "another client is unaffected");
  // Token refreshes come from shared connector egress IPs: never budgeted here.
  const token = () => call(new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.70" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "nope", client_id: "nope" }).toString(),
  }));
  for (let i = 0; i < PUBLIC_LIMIT + 10; i++) assert.notEqual((await token()).status, 429);
});

test("deployed entry: a valid tb_ token is never throttled, even from an IP that is over its failed-credential budget", async () => {
  const { call, db } = await deployed();
  const { createUser, issueToken } = await import("../src/core/auth.js");
  const user = await createUser(db, { name: "Deployed" });
  const token = await issueToken(db, user.id, "test");
  const ip = "203.0.113.96";
  for (let i = 0; i < FAILED_AUTH_LIMIT + 5; i++) await mcpCall(call, ip, "Bearer tb_guess");
  assert.equal((await mcpCall(call, ip, "Bearer tb_guess")).status, 429, "the IP is over its budget");
  const ok = await mcpCall(call, ip, `Bearer ${token}`);
  assert.equal(ok.status, 200, "a valid token from the same IP still authenticates");
  assert.ok((await ok.json()).result, "and gets a real tools/list result");
});

test("deployed entry: the guard's 429s carry a request_id the client can quote", async () => {
  const { call } = await deployed();
  for (let i = 0; i < FAILED_AUTH_LIMIT; i++) await mcpCall(call, "203.0.113.90", "Bearer tb_guess");
  const res = await mcpCall(call, "203.0.113.90", "Bearer tb_guess");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  const body = await res.json();
  assert.equal(body.error.code, "rate_limited");
  assert.match(body.error.request_id, /^[0-9a-f-]{36}$/);
  const again = await (await mcpCall(call, "203.0.113.90", "Bearer tb_guess")).json();
  assert.notEqual(again.error.request_id, body.error.request_id, "a fresh id per response");
});

test("deployed entry with AUTH_RATE_LIMIT bound: /mcp uses the fail: key, /oauth/register the reg: key, and the binding decides", async () => {
  const calls = [];
  let allow = false;
  const AUTH_RATE_LIMIT = { async limit({ key }) { calls.push(key); return { success: allow }; } };
  const { call } = await deployed({ AUTH_RATE_LIMIT });
  const register = (ip) => call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      client_name: "Bound", redirect_uris: ["https://client.example.com/cb"],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  // The binding says no: the first failed /mcp credential and the first registration are 429.
  assert.equal((await mcpCall(call, "203.0.113.91", "Bearer tb_guess")).status, 429);
  assert.equal((await register("203.0.113.92")).status, 429);
  assert.deepEqual(calls, ["fail:203.0.113.91", "reg:203.0.113.92"]);
  // The binding says yes: ordinary behaviour, and a provider-shaped token never consults it.
  allow = true;
  calls.length = 0;
  assert.equal((await mcpCall(call, "203.0.113.93", "Bearer tb_guess")).status, 401);
  assert.equal((await register("203.0.113.94")).status, 201);
  assert.equal((await mcpCall(call, "203.0.113.95", "Bearer 1:2:3")).status, 401);
  assert.deepEqual(calls, ["fail:203.0.113.93", "reg:203.0.113.94"]);
});

test("deployed entry: a /oauth/register flood does not use up the sign-in budget of the same IP", async () => {
  const { call } = await deployed();
  const ip = "203.0.113.80";
  const register = () => call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      client_name: "Flood", redirect_uris: ["https://client.example.com/cb"],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  for (let i = 0; i < PUBLIC_LIMIT + 1; i++) await register();
  assert.equal((await register()).status, 429, "registration is over its own budget");
  const verify = () => call(new Request(`${BASE}/auth/verify?token=x`, { headers: { "cf-connecting-ip": ip, accept: "application/json" } }));
  assert.notEqual((await verify()).status, 429, "the same IP can still reach the sign-in pages");
  // And the other way: sign-in traffic does not eat the registration budget.
  const other = "203.0.113.81";
  for (let i = 0; i < PUBLIC_LIMIT + 1; i++) {
    await call(new Request(`${BASE}/auth/verify?token=x`, { headers: { "cf-connecting-ip": other, accept: "application/json" } }));
  }
  const reg = await call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": other },
    body: JSON.stringify({
      client_name: "Ok", redirect_uris: ["https://client.example.com/cb"],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  assert.equal(reg.status, 201);
});
