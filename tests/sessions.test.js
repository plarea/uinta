// Browser sessions (Part 1 + 2 of the OAuth/sessions build):
//   - magic-link verify also sets the __Host-tb_session cookie, with the
//     required attributes, and honors a valid `next` continuation
//     (redirect) while ignoring invalid/external ones.
//   - POST /auth/magic-link accepts `next` without changing its
//     generic, enumeration-proof response.
//   - The account endpoints (/api/v1/modules, /api/v1/tokens) accept
//     the session cookie; cookie writes require X-Toolbox-Page: 1.
//   - Token list/mint/revoke semantics incl. tenant scoping.
//   - POST /auth/logout revokes the session.
//   - Session helpers: expired/revoked sessions do not resolve.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createApp } from "../src/index.js";
import { testEnv } from "./helpers.js";
import { createUser, issueToken, sha256Hex } from "../src/core/auth.js";
import {
  SESSION_COOKIE, createSession, listUserSessions, resolveSession, sessionCookieHeader, validateNextPath,
} from "../src/core/sessions.js";
import { setSetting } from "../src/core/observability.js";
import { first, run } from "../src/core/db.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

async function harness() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  // #47: fresh databases fail closed; this harness signs up new users
  // through the magic-link flow, so it enables signups explicitly.
  await setSetting(db, "signups_enabled", "true");
  const sent = [];
  const env = testEnv({ EMAIL: { async send(message) { sent.push(message); } } });
  return { db, env, sent, app: createApp({ db, env }) };
}

async function req(app, method, path, { body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return app.handle(new Request(`http://test${path}`, init));
}

function sessionCookiePair(res) {
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /__Host-tb_session=[^;]+/.exec(setCookie);
  return match ? match[0] : null;
}

// Full magic-link round trip; returns the verify response.
async function signIn(h, email, { next, acceptJson = false } = {}) {
  const before = h.sent.length;
  const post = await req(h.app, "POST", "/auth/magic-link", { body: { email, ...(next ? { next } : {}) } });
  assert.equal(post.status, 200);
  assert.equal(h.sent.length, before + 1, "a sign-in email was sent");
  const mail = h.sent[h.sent.length - 1];
  const token = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];
  const headers = acceptJson ? { accept: "application/json" } : {};
  return req(h.app, "POST", "/auth/verify", { body: { token }, headers });
}

test("validateNextPath: only allowlisted same-origin paths survive", () => {
  assert.equal(validateNextPath("/tools"), "/tools");
  assert.equal(validateNextPath("/connect"), "/connect");
  assert.equal(validateNextPath("/connect?next=%2Ftools"), "/connect?next=%2Ftools");
  assert.equal(
    validateNextPath("/oauth/authorize?response_type=code&client_id=x"),
    "/oauth/authorize?response_type=code&client_id=x",
  );
  // A fragment is never carried into the redirect target: it is
  // dropped, leaving the (allowlisted) path.
  assert.equal(validateNextPath("/tools#frag"), "/tools");
  for (const bad of [
    null, undefined, "", "tools", "https://evil.example/tools", "//evil.example/tools",
    "/\\evil.example", "/admin", "/tools/extra", "/oauth", "/TOOLS",
  ]) {
    assert.equal(validateNextPath(bad), null, `rejects ${JSON.stringify(bad)}`);
  }
});

test("verify sets the session cookie with the required attributes (HTML and JSON)", async () => {
  const h = await harness();
  const res = await signIn(h, "cookie@example.com");
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie");
  assert.match(setCookie, /^__Host-tb_session=ts_[0-9a-f]{64};/);
  for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=2592000"]) {
    assert.ok(setCookie.includes(attr), `cookie has ${attr}`);
  }
  // The token page is unchanged for a plain sign-in.
  assert.ok((await res.text()).includes("You are signed in"));

  const h2 = await harness();
  const json = await signIn(h2, "cookie2@example.com", { acceptJson: true });
  assert.equal(json.status, 200);
  assert.match((await json.json()).token, /^tb_/);
  assert.match(json.headers.get("set-cookie"), /^__Host-tb_session=ts_[0-9a-f]{64};/);
});

test("verify redirects to a valid next and still sets the cookie", async () => {
  const h = await harness();
  const res = await signIn(h, "next@example.com", { next: "/tools" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/tools");
  assert.ok(sessionCookiePair(res), "session cookie set on the redirect");

  const h2 = await harness();
  const authNext = "/oauth/authorize?response_type=code&client_id=abc&state=s1";
  const res2 = await signIn(h2, "next2@example.com", { next: authNext });
  assert.equal(res2.status, 302);
  assert.equal(res2.headers.get("location"), authNext, "authorize continuation keeps its query");
});

test("verify ignores invalid or external next values", async () => {
  for (const next of ["https://evil.example/phish", "//evil.example", "/admin", "/tools/../admin"]) {
    const h = await harness();
    const res = await signIn(h, "safe@example.com", { next });
    assert.equal(res.status, 200, `next=${next} falls back to the token page`);
    assert.ok((await res.text()).includes("You are signed in"));
    assert.ok(sessionCookiePair(res), "cookie is still set");
  }
});

test("magic-link response is identical with and without next", async () => {
  const bodies = [];
  for (const body of [{ email: "same@example.com" }, { email: "same@example.com", next: "/tools" }, { email: "same@example.com", next: "https://evil.example" }]) {
    const h = await harness();
    const res = await req(h.app, "POST", "/auth/magic-link", { body });
    bodies.push({ status: res.status, text: await res.text() });
  }
  assert.deepEqual(bodies[1], bodies[0]);
  assert.deepEqual(bodies[2], bodies[0]);
});

test("cookie auth: modules GET works with a session, 401 without one", async () => {
  const h = await harness();
  const res = await signIn(h, "pages@example.com");
  const cookie = sessionCookiePair(res);
  const ok = await req(h.app, "GET", "/api/v1/modules", { headers: { cookie } });
  assert.equal(ok.status, 200);
  const mods = (await ok.json()).modules;
  assert.equal(mods.find((m) => m.key === "calories").enabled, true, "new accounts get calories");

  const anon = await req(h.app, "GET", "/api/v1/modules");
  assert.equal(anon.status, 401);
  const bogus = await req(h.app, "GET", "/api/v1/modules", { headers: { cookie: "__Host-tb_session=ts_nope" } });
  assert.equal(bogus.status, 401);
});

test("cookie auth: PATCH requires the X-Toolbox-Page header (CSRF guard)", async () => {
  const h = await harness();
  const cookie = sessionCookiePair(await signIn(h, "csrf@example.com"));

  const noHeader = await req(h.app, "PATCH", "/api/v1/modules", {
    headers: { cookie }, body: { key: "tasks", enabled: true },
  });
  assert.equal(noHeader.status, 403);
  assert.equal((await noHeader.json()).error.code, "csrf_check_failed");

  const withHeader = await req(h.app, "PATCH", "/api/v1/modules", {
    headers: { cookie, "x-toolbox-page": "1" }, body: { key: "tasks", enabled: true },
  });
  assert.equal(withHeader.status, 200);
  assert.equal((await withHeader.json()).module.enabled, true);

  const after = await req(h.app, "GET", "/api/v1/modules", { headers: { cookie } });
  assert.equal((await after.json()).modules.find((m) => m.key === "tasks").enabled, true, "change persisted");
});

test("bearer tokens read modules but cannot change them (PATCH is session-only, issue #39)", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Bearer", email: "bearer@example.com" });
  const token = await issueToken(h.db, user.id, "test");
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await req(h.app, "GET", "/api/v1/modules", { headers })).status, 200);
  const patch = await req(h.app, "PATCH", "/api/v1/modules", { headers, body: { key: "tasks", enabled: true } });
  assert.equal(patch.status, 401);
  assert.equal((await patch.json()).error.code, "unauthorized");
});

test("tokens API: list shows no material, mint shows the token exactly once, revoke is idempotent", async () => {
  const h = await harness();
  const cookie = sessionCookiePair(await signIn(h, "tokens@example.com"));
  const page = { cookie, "x-toolbox-page": "1" };

  const list1 = await (await req(h.app, "GET", "/api/v1/tokens", { headers: { cookie } })).json();
  assert.equal(list1.tokens.length, 1, "the magic-link token from sign-in is listed");
  for (const t of list1.tokens) {
    assert.deepEqual(Object.keys(t).sort(), ["created_at", "expires_at", "id", "label", "last_used_at", "revoked_at"]);
    assert.equal(t.label, "magic-link");
    assert.equal(t.revoked_at, null);
  }
  assert.ok(!JSON.stringify(list1).includes("tb_"), "no token material in the list");

  const mint = await req(h.app, "POST", "/api/v1/tokens", { headers: page, body: { label: "laptop" } });
  assert.equal(mint.status, 201);
  const minted = await mint.json();
  assert.match(minted.token, /^tb_[0-9a-f]{64}$/);
  assert.equal(minted.label, "laptop");

  // The minted token authenticates (proving the shown plaintext is real).
  const asBearer = await req(h.app, "GET", "/api/v1/modules", { headers: { authorization: `Bearer ${minted.token}` } });
  assert.equal(asBearer.status, 200);

  // …but it never appears again.
  const list2 = await (await req(h.app, "GET", "/api/v1/tokens", { headers: { cookie } })).json();
  assert.equal(list2.tokens.length, 2);
  assert.ok(!JSON.stringify(list2).includes(minted.token), "minted plaintext is not re-shown");

  const revoke = await req(h.app, "DELETE", `/api/v1/tokens/${minted.id}`, { headers: page });
  assert.equal(revoke.status, 200);
  const dead = await req(h.app, "GET", "/api/v1/modules", { headers: { authorization: `Bearer ${minted.token}` } });
  assert.equal(dead.status, 401, "revoked token no longer authenticates");

  const again = await req(h.app, "DELETE", `/api/v1/tokens/${minted.id}`, { headers: page });
  assert.equal(again.status, 200, "revoking twice is fine");

  const missing = await req(h.app, "DELETE", `/api/v1/tokens/${crypto.randomUUID()}`, { headers: page });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "token_not_found");

  const badLabel = await req(h.app, "POST", "/api/v1/tokens", { headers: page, body: { label: "x".repeat(81) } });
  assert.equal(badLabel.status, 400);
});

test("tokens API is tenant-scoped: another user's token is invisible and unrevocable", async () => {
  const h = await harness();
  const cookieA = sessionCookiePair(await signIn(h, "owner@example.com"));
  const pageA = { cookie: cookieA, "x-toolbox-page": "1" };
  const minted = await (await req(h.app, "POST", "/api/v1/tokens", { headers: pageA, body: { label: "mine" } })).json();

  const other = await createUser(h.db, { name: "Other", email: "other@example.com" });
  const { token: otherSession } = await createSession(h.db, other.id);
  const pageB = { cookie: `__Host-tb_session=${otherSession}`, "x-toolbox-page": "1" };

  const listB = await (await req(h.app, "GET", "/api/v1/tokens", { headers: pageB })).json();
  assert.ok(!listB.tokens.some((t) => t.id === minted.id), "B's list excludes A's token");

  const steal = await req(h.app, "DELETE", `/api/v1/tokens/${minted.id}`, { headers: pageB });
  assert.equal(steal.status, 404, "revoking another user's token reads as not found");

  const stillGood = await req(h.app, "GET", "/api/v1/modules", { headers: { authorization: `Bearer ${minted.token}` } });
  assert.equal(stillGood.status, 200, "A's token survived B's revoke attempt");
});

test("logout revokes the session and clears the cookie", async () => {
  const h = await harness();
  const cookie = sessionCookiePair(await signIn(h, "bye@example.com"));
  assert.equal((await req(h.app, "GET", "/api/v1/modules", { headers: { cookie } })).status, 200);

  const out = await req(h.app, "POST", "/auth/logout", { headers: { cookie } });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);

  const after = await req(h.app, "GET", "/api/v1/modules", { headers: { cookie } });
  assert.equal(after.status, 401, "the old cookie no longer authenticates");
});

test("session helpers: expired and revoked sessions do not resolve", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Exp", email: "exp@example.com" });
  const reqWith = (token) => new Request("http://test/", { headers: { cookie: `__Host-tb_session=${token}` } });

  const live = await createSession(h.db, user.id);
  assert.equal((await resolveSession(h.db, reqWith(live.token))).user.id, user.id);

  const stale = await createSession(h.db, user.id);
  await run(h.db, "UPDATE core_sessions SET expires_at = ? WHERE token_hash = ?",
    new Date(Date.now() - 1000).toISOString(), await sha256Hex(stale.token));
  assert.equal(await resolveSession(h.db, reqWith(stale.token)), null, "expired session resolves to null");
});

// ---------- cookie hardening: __Host- prefix, legacy name, idle timeout (#67) ----------

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

async function seenAt(db, token) {
  return (await first(db, "SELECT last_seen_at FROM core_sessions WHERE token_hash = ?", await sha256Hex(token))).last_seen_at;
}
async function setSeenAt(db, token, iso) {
  await run(db, "UPDATE core_sessions SET last_seen_at = ? WHERE token_hash = ?", iso, await sha256Hex(token));
}
const withCookie = (cookie) => new Request("http://test/", { headers: { cookie } });

test("session cookie is __Host-tb_session with exactly the required attributes", async () => {
  assert.equal(SESSION_COOKIE, "__Host-tb_session");
  const header = sessionCookieHeader("ts_abc");
  const [pair, ...attrs] = header.split(";").map((p) => p.trim());
  assert.equal(pair, "__Host-tb_session=ts_abc");
  assert.deepEqual(attrs.sort(), ["HttpOnly", "Max-Age=2592000", "Path=/", "SameSite=Lax", "Secure"]);
  // __Host- requires Secure, Path=/ and NO Domain attribute.
  assert.ok(!/domain/i.test(header), "no Domain attribute");

  // The same header comes out of the real verify flow.
  const h = await harness();
  const res = await signIn(h, "attrs@example.com");
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie.startsWith("__Host-tb_session="));
  assert.ok(!/domain/i.test(setCookie), "verify sets no Domain attribute");
  assert.ok(!/(^|,\s*)tb_session=/.test(setCookie), "the legacy name is never issued");
});

test("legacy tb_session cookie is still accepted for reads", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Old", email: "legacy@example.com" });
  const { token } = await createSession(h.db, user.id);

  const direct = await resolveSession(h.db, withCookie(`tb_session=${token}`));
  assert.equal(direct.user.id, user.id);

  const api = await req(h.app, "GET", "/api/v1/modules", { headers: { cookie: `tb_session=${token}` } });
  assert.equal(api.status, 200, "an account endpoint accepts the legacy cookie");
  const page = await h.app.handle(new Request("http://test/connect", { headers: { cookie: `tb_session=${token}` } }));
  assert.ok((await page.text()).includes("legacy@example.com"));
});

test("when both cookie names are sent the current one wins; a dead one falls through", async () => {
  const h = await harness();
  const a = await createUser(h.db, { name: "A", email: "a-both@example.com" });
  const b = await createUser(h.db, { name: "B", email: "b-both@example.com" });
  const sa = await createSession(h.db, a.id);
  const sb = await createSession(h.db, b.id);

  const both = await resolveSession(h.db, withCookie(`tb_session=${sa.token}; __Host-tb_session=${sb.token}`));
  assert.equal(both.user.id, b.id, "__Host- cookie is preferred over the legacy one");

  const deadNew = await resolveSession(h.db, withCookie(`__Host-tb_session=ts_nope; tb_session=${sa.token}`));
  assert.equal(deadNew.user.id, a.id, "an unknown current cookie falls back to a valid legacy one");

  assert.equal(await resolveSession(h.db, withCookie("tb_sessionx=1; other=2")), null);
});

test("logout clears both cookie names and revokes the sessions behind both", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Out", email: "out@example.com" });
  const current = await createSession(h.db, user.id);
  const legacy = await createSession(h.db, user.id);
  const cookie = `__Host-tb_session=${current.token}; tb_session=${legacy.token}`;

  const out = await req(h.app, "POST", "/auth/logout", { headers: { cookie } });
  assert.equal(out.status, 200);
  const cleared = out.headers.getSetCookie();
  assert.equal(cleared.length, 2, "one Set-Cookie per cookie name");
  for (const name of ["__Host-tb_session", "tb_session"]) {
    const line = cleared.find((c) => c.startsWith(`${name}=;`));
    assert.ok(line, `${name} is cleared`);
    for (const attr of ["Max-Age=0", "Path=/", "Secure", "HttpOnly"]) assert.ok(line.includes(attr), `${name}: ${attr}`);
    assert.ok(!/domain/i.test(line));
  }
  assert.equal(await resolveSession(h.db, withCookie(`__Host-tb_session=${current.token}`)), null);
  assert.equal(await resolveSession(h.db, withCookie(`tb_session=${legacy.token}`)), null);

  // Logout with no cookie is still a clean, idempotent 200 that clears both.
  const bare = await req(h.app, "POST", "/auth/logout");
  assert.equal(bare.status, 200);
  assert.equal(bare.headers.getSetCookie().length, 2);
});

test("createSession records last_seen_at", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Seen", email: "seen@example.com" });
  const before = Date.now();
  const { token } = await createSession(h.db, user.id);
  const seen = Date.parse(await seenAt(h.db, token));
  assert.ok(seen >= before - 1000 && seen <= Date.now() + 1000);
});

test("idle timeout: a session unused for 14 days stops resolving; use within 14 days keeps it", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Idle", email: "idle@example.com" });
  const { token } = await createSession(h.db, user.id);
  const cookie = `__Host-tb_session=${token}`;
  const t0 = Date.now();

  // 13 days idle: still live (and the timestamp is refreshed).
  await setSeenAt(h.db, token, new Date(t0 - 13 * DAY).toISOString());
  assert.ok(await resolveSession(h.db, withCookie(cookie)));
  assert.ok(Date.parse(await seenAt(h.db, token)) >= t0 - 1000, "last_seen_at refreshed on use");

  // Exactly at / past 14 days idle: expired, and an expired session is not revived by being presented.
  await setSeenAt(h.db, token, new Date(t0 - 14 * DAY - MINUTE).toISOString());
  assert.equal(await resolveSession(h.db, withCookie(cookie)), null);
  assert.equal(await seenAt(h.db, token), new Date(t0 - 14 * DAY - MINUTE).toISOString(), "not refreshed once idle-expired");
  const api = await req(h.app, "GET", "/api/v1/modules", { headers: { cookie } });
  assert.equal(api.status, 401, "the account API rejects an idle-expired session");
  assert.deepEqual(await listUserSessions(h.db, user.id), [], "idle sessions are not listed");

  // Injectable clock: the same fresh session idles out when `now` jumps 15 days ahead.
  const fresh = await createSession(h.db, user.id);
  const freshCookie = `__Host-tb_session=${fresh.token}`;
  assert.ok(await resolveSession(h.db, withCookie(freshCookie)));
  assert.equal(await resolveSession(h.db, withCookie(freshCookie), { now: new Date(t0 + 15 * DAY) }), null);
});

test("idle timeout: a NULL last_seen_at falls back to created_at; the 30-day cap still applies", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Null", email: "null@example.com" });
  const old = await createSession(h.db, user.id);
  await run(h.db, "UPDATE core_sessions SET last_seen_at = NULL, created_at = ? WHERE token_hash = ?",
    new Date(Date.now() - 20 * DAY).toISOString(), await sha256Hex(old.token));
  assert.equal(await resolveSession(h.db, withCookie(`__Host-tb_session=${old.token}`)), null);

  const recent = await createSession(h.db, user.id);
  await run(h.db, "UPDATE core_sessions SET last_seen_at = NULL WHERE token_hash = ?", await sha256Hex(recent.token));
  assert.ok(await resolveSession(h.db, withCookie(`__Host-tb_session=${recent.token}`)));

  // Active use never extends past the absolute 30-day cap.
  const capped = await createSession(h.db, user.id);
  await run(h.db, "UPDATE core_sessions SET expires_at = ? WHERE token_hash = ?",
    new Date(Date.now() - 1000).toISOString(), await sha256Hex(capped.token));
  assert.equal(await resolveSession(h.db, withCookie(`__Host-tb_session=${capped.token}`)), null);
});

test("last_seen_at refresh is throttled to once every 5 minutes", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Thr", email: "throttle@example.com" });
  const { token } = await createSession(h.db, user.id);
  const request = withCookie(`__Host-tb_session=${token}`);
  const base = Date.parse(await seenAt(h.db, token));

  await resolveSession(h.db, request, { now: new Date(base + 4 * MINUTE) });
  assert.equal(Date.parse(await seenAt(h.db, token)), base, "no write within the throttle window");

  const later = new Date(base + 6 * MINUTE);
  await resolveSession(h.db, request, { now: later });
  assert.equal(await seenAt(h.db, token), later.toISOString(), "refreshed after the window");

  await resolveSession(h.db, request, { now: new Date(later.getTime() + MINUTE) });
  assert.equal(await seenAt(h.db, token), later.toISOString(), "and throttled again");
});

test("/connect renders the sign-in form logged out and the account view logged in", async () => {
  const h = await harness();
  const anon = await h.app.handle(new Request("http://test/connect"));
  assert.equal(anon.status, 200);
  const anonHtml = await anon.text();
  assert.ok(anonHtml.includes("Email me a sign-in link"));
  assert.ok(!anonHtml.includes("Access tokens"));

  const cookie = sessionCookiePair(await signIn(h, "viewer@example.com"));
  const page = await h.app.handle(new Request("http://test/connect", { headers: { cookie } }));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("viewer@example.com"));
  assert.ok(html.includes("Your tools"));
  assert.ok(html.includes("Access tokens"));
  assert.ok(html.includes("Sign out"));
});
