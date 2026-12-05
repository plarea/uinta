// Same-origin defense in depth (issue #87, L13): a request that claims
// another origin is refused on cookie-authenticated writes, logout,
// invite accept and the OAuth consent decision.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { isCrossOrigin } from "../src/core/origin.js";
import { first } from "../src/core/db.js";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { createSession } from "../src/core/sessions.js";
import { createUser } from "../src/core/auth.js";
import { setSetting } from "../src/core/observability.js";
import { registry } from "../src/index.js";

const SITE = "http://test"; // the origin the test requests are made to
const EVIL = "https://evil.example";

const req = (headers, url = `${SITE}/x`) => new Request(url, { headers });

test("isCrossOrigin: Origin, then Referer; absent is allowed; junk is refused", () => {
  const env = { APP_BASE_URL: "https://toolbox.txe.app" };
  assert.equal(isCrossOrigin(req({}), env), false, "no signal");
  assert.equal(isCrossOrigin(req({ origin: SITE }), env), false, "same as the request URL");
  assert.equal(isCrossOrigin(req({ origin: "https://toolbox.txe.app" }), env), false, "configured origin");
  assert.equal(isCrossOrigin(req({ origin: EVIL }), env), true);
  assert.equal(isCrossOrigin(req({ origin: "" }), env), true);
  assert.equal(isCrossOrigin(req({ origin: "not a url" }), env), true);
  // Origin wins over Referer when both are present.
  assert.equal(isCrossOrigin(req({ origin: EVIL, referer: `${SITE}/page` }), env), true);
  assert.equal(isCrossOrigin(req({ origin: SITE, referer: `${EVIL}/page` }), env), false);
  // Referer is the fallback when Origin is absent.
  assert.equal(isCrossOrigin(req({ referer: `${SITE}/account` }), env), false);
  assert.equal(isCrossOrigin(req({ referer: `${EVIL}/page` }), env), true);
  // A lookalike host is not the deployment.
  assert.equal(isCrossOrigin(req({ origin: "https://toolbox.txe.app.evil.example" }), env), true);
});

test("isCrossOrigin: Sec-Fetch-Site decides when present (the no-referrer policy sends Origin: null)", () => {
  const env = { APP_BASE_URL: "https://toolbox.txe.app" };
  // What a browser really sends for a same-origin POST under Referrer-Policy: no-referrer.
  assert.equal(isCrossOrigin(req({ origin: "null", "sec-fetch-site": "same-origin" }), env), false);
  assert.equal(isCrossOrigin(req({ "sec-fetch-site": "none" }), env), false, "user-initiated");
  assert.equal(isCrossOrigin(req({ origin: "null", "sec-fetch-site": "cross-site" }), env), true);
  assert.equal(isCrossOrigin(req({ origin: SITE, "sec-fetch-site": "cross-site" }), env), true, "the header wins");
  assert.equal(isCrossOrigin(req({ origin: SITE, "sec-fetch-site": "same-site" }), env), true, "sibling subdomain");
  assert.equal(isCrossOrigin(req({ origin: EVIL, "sec-fetch-site": "same-origin" }), env), false, "browser-set header is trusted over Origin");
  assert.equal(isCrossOrigin(req({ "sec-fetch-site": "bogus" }), env), true);
  // Without the header (old browsers, other clients) Origin: null is what a
  // same-origin POST carries under no-referrer, so it is not refused by
  // itself: the Referer decides, and no Referer means allowed.
  // Accepted residual risk (see origin.js): this is also what a cross-site page
  // with its own no-referrer policy sends on a browser without Sec-Fetch-Site.
  assert.equal(isCrossOrigin(req({ origin: "null" }), env), false, "old browser, own POST");
  assert.equal(isCrossOrigin(req({ origin: "null", referer: `${SITE}/account` }), env), false);
  assert.equal(isCrossOrigin(req({ origin: "null", referer: `${EVIL}/p` }), env), true);
});

test("isCrossOrigin refuseOpaqueOrigin: Origin null is refused without Sec-Fetch-Site; nothing else changes", () => {
  const env = { APP_BASE_URL: "https://toolbox.txe.app" };
  const strict = (headers) => isCrossOrigin(req(headers), env, { refuseOpaqueOrigin: true });
  assert.equal(strict({ origin: "null" }), true, "a no-referrer cross-site page on an old browser");
  assert.equal(strict({ origin: "null", referer: `${SITE}/auth/verify` }), true, "even with a same-origin Referer");
  assert.equal(strict({ origin: SITE }), false, "a real same-origin Origin (the page serves same-origin referrer policy)");
  assert.equal(strict({ origin: EVIL }), true);
  assert.equal(strict({}), false, "a non-browser client sends no Origin");
  assert.equal(strict({ origin: "null", "sec-fetch-site": "same-origin" }), false, "modern browsers: Sec-Fetch-Site decides");
  assert.equal(strict({ origin: "null", "sec-fetch-site": "cross-site" }), true);
});

// The headers a real browser sends for a same-origin POST to this app:
// the app serves no-referrer, so Origin is the string "null".
const BROWSER_SAME_ORIGIN = { origin: "null", "sec-fetch-site": "same-origin" };
const BROWSER_CROSS_SITE = { origin: EVIL, "sec-fetch-site": "cross-site" };

async function sessionWrite(app, cookie, headers) {
  return app.handle(new Request(`${SITE}/api/v1/modules`, {
    method: "PATCH",
    headers: { cookie, "x-toolbox-page": "1", "content-type": "application/json", ...headers },
    body: JSON.stringify({ key: "tasks", enabled: true }),
  }));
}

test("cookie-authenticated writes: cross-origin is 403 csrf_check_failed and changes nothing", async () => {
  const { app, db, users, sessions } = await setup({ withSessions: true });
  for (const headers of [{ origin: EVIL }, { origin: "null", referer: `${EVIL}/p` }, { referer: `${EVIL}/p` }]) {
    const res = await sessionWrite(app, sessions.a, headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.equal((await res.json()).error.code, "csrf_check_failed");
  }
  const none = await first(db, "SELECT enabled FROM core_user_tools WHERE user_id = ? AND tool_key = 'tasks'", users.a.id);
  assert.ok(!none || none.enabled === 0, "no module was enabled by the refused writes");

  // Same-origin, a real browser's same-origin headers, and no Origin at all, still work.
  assert.equal((await sessionWrite(app, sessions.a, { origin: SITE })).status, 200);
  assert.equal((await sessionWrite(app, sessions.a, BROWSER_SAME_ORIGIN)).status, 200);
  assert.equal((await sessionWrite(app, sessions.a, BROWSER_CROSS_SITE)).status, 403);
  assert.equal((await sessionWrite(app, sessions.a, {})).status, 200);
});

test("logout: a cross-origin POST is refused and the session survives", async () => {
  const { app, sessions } = await setup({ withSessions: true });
  const logout = (headers) => app.handle(new Request(`${SITE}/auth/logout`, {
    method: "POST", headers: { cookie: sessions.a, ...headers },
  }));
  const refused = await logout({ origin: EVIL });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error.code, "csrf_check_failed");
  assert.equal(refused.headers.get("set-cookie"), null, "no cookie is cleared");
  // The session still authenticates.
  assert.equal((await sessionWrite(app, sessions.a, {})).status, 200);
  // Same-origin logout works, including with a real browser's headers.
  assert.equal((await logout(BROWSER_CROSS_SITE)).status, 403);
  assert.equal((await logout(BROWSER_SAME_ORIGIN)).status, 200);
  assert.equal((await sessionWrite(app, sessions.a, {})).status, 401);
});

test("invite accept: a cross-origin POST is a 403 page and the invite stays pending", async () => {
  const sent = [];
  const env = { EMAIL: { send: async (m) => { sent.push(m); return {}; } } };
  const { app, db, client } = await setup({ env, withSessions: true });
  // An admin session issues the invite.
  const admin = await createUser(db, { name: "Admin", email: "admin@example.com" });
  await db.prepare("UPDATE core_users SET is_admin = 1 WHERE id = ?").bind(admin.id).run();
  const { token } = await createSession(db, admin.id);
  const inv = await client.req("POST", "/api/v1/admin/invites", { session: `tb_session=${token}`, body: { emails: ["new@example.com"] } });
  assert.equal(inv.status, 200);
  const inviteToken = /\/invite\/(inv_[0-9a-f]+)/.exec(sent.at(-1).text)[1];

  const accept = (headers) => app.handle(new Request(`${SITE}/invite/${inviteToken}/accept`, { method: "POST", headers }));
  const refused = await accept({ origin: EVIL });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get("set-cookie"), null);
  assert.equal(await first(db, "SELECT id FROM core_users WHERE email = ?", "new@example.com"), null, "no account created");
  const row = await first(db, "SELECT accepted_at FROM core_invites WHERE email = ?", "new@example.com");
  assert.equal(row.accepted_at, null);

  assert.equal((await accept(BROWSER_CROSS_SITE)).status, 403);
  // A browser without Sec-Fetch-Site: a cross-site page with its own
  // no-referrer policy sends Origin "null" (login CSRF) and is refused;
  // the accept form (served with same-origin referrer policy) sends a real Origin.
  const nullOrigin = await accept({ origin: "null" });
  assert.equal(nullOrigin.status, 403);
  assert.equal(nullOrigin.headers.get("set-cookie"), null);
  assert.equal(await first(db, "SELECT id FROM core_users WHERE email = ?", "new@example.com"), null, "still no account");
  assert.equal((await accept({ origin: "null", referer: `${SITE}/invite/x` })).status, 403);
  const landing = await app.handle(new Request(`${SITE}/invite/${inviteToken}`));
  assert.equal(landing.status, 200);
  assert.equal(landing.headers.get("referrer-policy"), "same-origin", "the landing page opts in");
  assert.notEqual((await app.handle(new Request(`${SITE}/invite/inv_nope`))).headers.get("referrer-policy"), "same-origin", "the error page does not opt in");
  assert.equal((await accept(BROWSER_SAME_ORIGIN)).status, 302, "a real browser's same-origin accept works");
});

test("magic-link redeem: a cross-origin POST is a 403 and the link stays usable", async () => {
  const sent = [];
  const env = { EMAIL: { send: async (m) => { sent.push(m); return {}; } } };
  const { app, db, users } = await setup({ env, withSessions: true });
  const sendLink = await app.handle(new Request(`${SITE}/auth/magic-link`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "a@example.com" }),
  }));
  assert.equal(sendLink.status, 200);
  const token = /token=([0-9a-zA-Z_-]+)/.exec(sent.at(-1).text)[1];
  const redeem = (headers, json = false) => app.handle(new Request(`${SITE}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(json ? { accept: "application/json" } : {}), ...headers },
    body: JSON.stringify({ token }),
  }));
  const refused = await redeem(BROWSER_CROSS_SITE);
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get("set-cookie"), null, "no session issued");
  const refusedJson = await redeem({ origin: EVIL }, true);
  assert.equal(refusedJson.status, 403);
  assert.equal((await refusedJson.json()).error.code, "csrf_check_failed");
  const link = await first(db, "SELECT used_at FROM core_magic_links WHERE email = ?", "a@example.com");
  assert.equal(link.used_at, null, "the link was not spent");
  assert.ok(users.a, "fixture sanity");

  // A browser without Sec-Fetch-Site: Origin "null" (a cross-site page with
  // its own no-referrer policy) is refused; the confirm page's form (served
  // with same-origin referrer policy) sends a real Origin.
  const nullOrigin = await redeem({ origin: "null" });
  assert.equal(nullOrigin.status, 403);
  assert.equal(nullOrigin.headers.get("set-cookie"), null);
  assert.equal((await redeem({ origin: "null" }, true)).status, 403);
  assert.equal((await first(db, "SELECT used_at FROM core_magic_links WHERE email = ?", "a@example.com")).used_at, null);
  const confirm = await app.handle(new Request(`${SITE}/auth/verify?token=${token}`));
  assert.equal(confirm.status, 200);
  assert.equal(confirm.headers.get("referrer-policy"), "same-origin", "the confirm page opts in");
  const bad = await app.handle(new Request(`${SITE}/auth/verify?token=ml_nope`));
  assert.equal(bad.headers.get("referrer-policy"), "no-referrer", "the error page does not");

  const ok = await redeem(BROWSER_SAME_ORIGIN);
  assert.ok([200, 302].includes(ok.status), `same-origin redeem works (${ok.status})`);
  assert.ok(ok.headers.get("set-cookie"));
});

// ---- OAuth consent decision (through the real provider) ----
const BASE = "https://toolbox.txe.app";

test("consent decision: a cross-origin POST is a 403 and the transaction is not consumed", async () => {
  const { createOAuthProvider } = await import("../src/oauth.js");
  globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
  const db = createLocalDb(":memory:");
  await applyMigrations(db, new URL("../migrations", import.meta.url).pathname);
  await setSetting(db, "signups_enabled", "true");
  const user = await createUser(db, { name: "T", email: "t@example.com" });
  await registry.setEnabled(db, user.id, "calories", true);
  const { token } = await createSession(db, user.id);
  const cookie = `__Host-tb_session=${token}`;
  const env = { DB: db, OAUTH_KV: createMemoryKv(), APP_BASE_URL: BASE, EMAIL: { async send() {} } };
  const provider = createOAuthProvider(env);
  const call = (r) => provider.fetch(r, env, { waitUntil() {}, passThroughOnException() {} });

  const reg = await call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Origin Test", redirect_uris: ["https://client.example.com/callback"],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  const authorize = new URL(`${BASE}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: "https://client.example.com/callback",
    scope: "toolbox", state: "s", code_challenge: "x".repeat(43), code_challenge_method: "S256",
    resource: BASE,
  }).toString();
  const page = await call(new Request(authorize, { headers: { cookie } }));
  assert.equal(page.status, 200);
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())[1];
  const consentCookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  const decide = (headers) => call(new Request(`${BASE}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${cookie}; ${consentCookie}`, ...headers },
    body: new URLSearchParams({ handle, decision: "deny" }).toString(),
  }));
  const refused = await decide({ origin: EVIL });
  assert.equal(refused.status, 403);
  // The same handle still works from the real origin: it was not consumed.
  assert.equal((await decide(BROWSER_CROSS_SITE)).status, 403);
  const denied = await decide(BROWSER_SAME_ORIGIN);
  assert.equal(denied.status, 302);
  assert.equal(new URL(denied.headers.get("location")).searchParams.get("error"), "access_denied");
});

// The deployed entry serves Referrer-Policy: no-referrer. That is WHY a
// browser's same-origin POST carries Origin: null, so this pins the
// pair: if the policy ever changes, revisit isCrossOrigin's rule 1.
test("deployed entry: no-referrer is served, and a browser same-origin write passes through it", async () => {
  globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
  const worker = (await import("../src/worker.js")).default;
  const db = createLocalDb(":memory:");
  await applyMigrations(db, new URL("../migrations", import.meta.url).pathname);
  await setSetting(db, "signups_enabled", "true");
  const user = await createUser(db, { name: "T", email: "t@example.com" });
  const { token } = await createSession(db, user.id);
  const env = { DB: db, OAUTH_KV: createMemoryKv(), APP_BASE_URL: BASE, EMAIL: { async send() {} } };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const write = (headers) => worker.fetch(new Request(`${BASE}/api/v1/modules`, {
    method: "PATCH",
    headers: { cookie: `__Host-tb_session=${token}`, "x-toolbox-page": "1", "content-type": "application/json", ...headers },
    body: JSON.stringify({ key: "tasks", enabled: true }),
  }), env, ctx);
  const ok = await write(BROWSER_SAME_ORIGIN);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await write(BROWSER_CROSS_SITE)).status, 403);
  assert.equal((await write({ origin: "null", "sec-fetch-site": "cross-site" })).status, 403);
  // Only the two token landing pages may opt in to same-origin; the wrapper
  // refuses it anywhere else, and for non-200 and non-GET responses.
  const { withSecurityHeaders } = await import("../src/core/security-headers.js");
  const optIn = () => new Response("x", { status: 200, headers: { "referrer-policy": "same-origin" } });
  const policy = (url, init, res = optIn()) =>
    withSecurityHeaders(new Request(`${BASE}${url}`, init), res).headers.get("referrer-policy");
  assert.equal(policy("/auth/verify?token=ml_x"), "same-origin");
  assert.equal(policy("/invite/inv_x"), "same-origin");
  assert.equal(policy("/invite/inv_x/accept"), "no-referrer", "not the accept endpoint");
  assert.equal(policy("/account"), "no-referrer", "not any other page");
  assert.equal(policy("/auth/verify", { method: "POST" }), "no-referrer", "not a POST response");
  assert.equal(policy("/auth/verify", undefined, new Response("x", { status: 400, headers: { "referrer-policy": "same-origin" } })), "no-referrer", "not an error page");
  assert.equal(policy("/auth/verify", undefined, new Response("x")), "no-referrer", "pages must opt in themselves");
});
