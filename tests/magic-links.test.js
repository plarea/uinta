// Magic-link sign-in: generic anti-enumeration responses, single-use
// 15-minute links, find-or-create user by email, issued token works,
// rate limits skip sending without changing the response.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { createUser, sha256Hex } from "../src/core/auth.js";
import { all, run } from "../src/core/db.js";

// Stub for the Cloudflare Email Sending binding: captures every send.
function emailStub() {
  const sent = [];
  return { sent, EMAIL: { send: async (msg) => { sent.push(msg); return { messageId: "test" }; } } };
}

async function raw(app, method, path, { body, ip, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (ip) headers["cf-connecting-ip"] = ip;
  const res = await app.handle(new Request(`http://test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, text: await res.text(), headers: res.headers };
}

// GET the confirmation page (never claims) / POST to redeem (claims).
const peek = (app, token, extra) => raw(app, "GET", `/auth/verify?token=${token}`, extra);
const redeem = (app, token, extra = {}) => raw(app, "POST", "/auth/verify", { body: { token }, ...extra });

function tokenFromEmail(msg) {
  const m = /token=(ml_[0-9a-f]+)/.exec(msg.text);
  assert.ok(m, "email text contains a magic-link token");
  return m[1];
}

test("magic-link response is identical for known and unknown emails", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  await createUser(db, { name: "Known", email: "known@example.com" });

  const known = await raw(app, "POST", "/auth/magic-link", { body: { email: "known@example.com" } });
  const unknown = await raw(app, "POST", "/auth/magic-link", { body: { email: "nobody@example.com" } });
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.equal(known.text, unknown.text);
  assert.deepEqual(JSON.parse(known.text), { ok: true });
  // Both get an email (no enumeration via side channels either).
  assert.equal(stub.sent.length, 2);
  assert.equal(stub.sent[0].to, "known@example.com");
  assert.equal(stub.sent[1].to, "nobody@example.com");
  assert.equal(stub.sent[0].from.email, "auth@txe.app");
});

test("no token material in the POST response, and only the hash is stored", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  const r = await raw(app, "POST", "/auth/magic-link", { body: { email: "hash@example.com" } });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes("ml_"), "response must not contain the token");

  const token = tokenFromEmail(stub.sent[0]);
  assert.ok(stub.sent[0].text.includes(`https://toolbox.txe.app/auth/verify?token=${token}`));
  const rows = await all(db, "SELECT * FROM core_magic_links WHERE email = ?", "hash@example.com");
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, token);
  assert.equal(rows[0].token_hash, await sha256Hex(token));
  assert.equal(rows[0].used_at, null);
  assert.ok(rows[0].expires_at > rows[0].created_at);
});

test("requesting a link creates no user and no token (sign-in happens only at verify)", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  const usersBefore = (await all(db, "SELECT COUNT(*) AS n FROM core_users"))[0].n;
  const tokensBefore = (await all(db, "SELECT COUNT(*) AS n FROM core_api_tokens"))[0].n;
  const r = await raw(app, "POST", "/auth/magic-link", { body: { email: "stranger@example.com" } });
  assert.equal(r.status, 200);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_users"))[0].n, usersBefore);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_api_tokens"))[0].n, tokensBefore);
});

test("POST verify with Accept: application/json returns the token as JSON", async () => {
  const stub = emailStub();
  const { app, client } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "jsonuser@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const res = await app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ token }),
  }));
  assert.equal(res.status, 200);
  const body = JSON.parse(await res.text());
  assert.equal(body.ok, true);
  assert.equal(body.email, "jsonuser@example.com");
  assert.match(body.token, /^tb_[0-9a-f]+$/);
  const authed = await client.req("GET", "/api/v1/tools", { token: body.token });
  assert.equal(authed.status, 200, "JSON-issued token authenticates");

  // JSON errors use the standard error shape, too.
  const bad = await app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ token: "ml_bogus" }),
  }));
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(await bad.text()).error.code, "invalid_magic_link");
});

test("invalid email shape is a 400", async () => {
  const { client } = await setup({ env: emailStub() });
  const r = await client.req("POST", "/auth/magic-link", { body: { email: "not-an-email" } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "validation_error");
});

test("verify creates the user and returns a working token, shown once", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "NewPerson@Example.com" } });
  const token = tokenFromEmail(stub.sent[0]);

  const page = await redeem(app, token);
  assert.equal(page.status, 200);
  const m = /(tb_[0-9a-f]+)/.exec(page.text);
  assert.ok(m, "verify page shows an API token");
  assert.ok(page.text.includes("will not be shown again"));
  assert.ok(page.text.includes("newperson@example.com"), "email is normalized and shown escaped");

  // User was created: name = email local part.
  const users = await all(db, "SELECT * FROM core_users WHERE email = ?", "newperson@example.com");
  assert.equal(users.length, 1);
  assert.equal(users[0].name, "newperson");

  // The issued token actually authenticates.
  const authed = await client.req("GET", "/api/v1/tools", { token: m[1] });
  assert.equal(authed.status, 200);

  // The magic link row is marked used.
  const links = await all(db, "SELECT * FROM core_magic_links WHERE email = ?", "newperson@example.com");
  assert.ok(links[0].used_at !== null);
});

test("verify for an existing user issues a token for that same user", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  const existing = await createUser(db, { name: "Existing", email: "existing@example.com" });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "existing@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const page = await redeem(app, token);
  assert.equal(page.status, 200);
  const apiToken = /(tb_[0-9a-f]+)/.exec(page.text)[1];
  const rows = await all(
    db,
    "SELECT user_id FROM core_api_tokens WHERE token_hash = ? AND label = 'magic-link'",
    await sha256Hex(apiToken),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, existing.id);
  // No duplicate user was created.
  const users = await all(db, "SELECT * FROM core_users WHERE email = ?", "existing@example.com");
  assert.equal(users.length, 1);
});

test("a magic link cannot be used twice", async () => {
  const stub = emailStub();
  const { app } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "twice@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const first = await redeem(app, token);
  assert.equal(first.status, 200);
  const second = await redeem(app, token);
  assert.equal(second.status, 400);
  assert.match(second.text, /invalid or expired/);
  assert.ok(!/(tb_[0-9a-f]+)/.test(second.text), "no token on the error page");
});

test("GET /auth/verify never claims the link: any number of GETs leave it redeemable (#44)", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "scanner@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const tokensBefore = (await all(db, "SELECT COUNT(*) AS n FROM core_api_tokens"))[0].n;

  for (let i = 0; i < 3; i++) {
    const page = await peek(app, token);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes("Continue signing in as scanner@example.com"), "confirmation page names the email");
    assert.match(page.text, /<form method="post" action="\/auth\/verify">/);
    assert.ok(page.text.includes(`name="token" value="${token}"`), "form carries the token");
    assert.ok(!(page.headers.get("set-cookie") ?? "").includes("tb_session"), "GET sets no session");
    assert.ok(!/(tb_[0-9a-f]{32})/.test(page.text), "GET page shows no API token");
    assert.equal(page.headers.get("cache-control"), "no-store");
  }
  // JSON GET validates too, still without claiming.
  const json = await peek(app, token, { headers: { accept: "application/json" } });
  assert.equal(json.status, 200);
  assert.deepEqual(JSON.parse(json.text), {
    ok: true, email: "scanner@example.com", redeem: { method: "POST", path: "/auth/verify" },
  });

  // Nothing was consumed: no session, no token, no used_at.
  const link = (await all(db, "SELECT * FROM core_magic_links WHERE email = ?", "scanner@example.com"))[0];
  assert.equal(link.used_at, null);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_sessions"))[0].n, 0);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_api_tokens"))[0].n, tokensBefore);
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_users WHERE email = ?", "scanner@example.com"))[0].n, 0);

  // ...and the real user can still redeem it, exactly once.
  const ok = await redeem(app, token);
  assert.equal(ok.status, 200);
  assert.ok(ok.text.includes("You are signed in"));
  assert.match(ok.headers.get("set-cookie"), /^__Host-tb_session=/);
  assert.equal((await redeem(app, token)).status, 400);
  // A GET after redemption is the generic error page.
  assert.equal((await peek(app, token)).status, 400);
});

test("POST /auth/verify accepts the form body the confirmation page posts", async () => {
  const stub = emailStub();
  const { app } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "form@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const res = await app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  }));
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("You are signed in"));
  assert.match(res.headers.get("set-cookie"), /^__Host-tb_session=/);
});

test("POST /auth/verify: concurrent redemptions of one link succeed exactly once", async () => {
  const stub = emailStub();
  const { app } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "race@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const results = await Promise.all([redeem(app, token), redeem(app, token), redeem(app, token)]);
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.status === 400).length, 2);
});

test("expired and unknown tokens are rejected with the same page", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "old@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  await run(db, "UPDATE core_magic_links SET expires_at = ? WHERE email = ?",
    new Date(Date.now() - 1000).toISOString(), "old@example.com");

  const unknownToken = "ml_0000000000000000000000000000000000000000000000000000000000000000";
  for (const how of ["GET", "POST"]) {
    const call = how === "GET" ? peek : redeem;
    const expired = await call(app, token);
    assert.equal(expired.status, 400);
    assert.match(expired.text, /invalid or expired/);

    const unknown = await call(app, unknownToken);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.text, expired.text, `${how}: no oracle detail distinguishing unknown from expired`);
  }

  assert.equal((await raw(app, "GET", "/auth/verify")).status, 400);
  assert.equal((await raw(app, "POST", "/auth/verify")).status, 400, "POST with no body");
  assert.equal((await raw(app, "POST", "/auth/verify", { body: { token: 42 } })).status, 400, "POST with a non-string token");
});

test("per-email rate limit: 6th request in an hour sends nothing but still returns 200", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  let last;
  for (let i = 0; i < 6; i++) {
    last = await raw(app, "POST", "/auth/magic-link", { body: { email: "flood@example.com" } });
    assert.equal(last.status, 200);
    assert.deepEqual(JSON.parse(last.text), { ok: true });
  }
  assert.equal(stub.sent.length, 5, "only 5 emails sent");
  const rows = await all(db, "SELECT * FROM core_magic_links WHERE email = ?", "flood@example.com");
  assert.equal(rows.length, 5, "rate-limited request creates no row");
});

test("per-IP rate limit: 21st request from one IP sends nothing but still returns 200", async () => {
  const stub = emailStub();
  const { app } = await setup({ env: stub });
  for (let i = 0; i < 21; i++) {
    const r = await raw(app, "POST", "/auth/magic-link", {
      body: { email: `user${i}@example.com` }, ip: "203.0.113.7",
    });
    assert.equal(r.status, 200);
  }
  assert.equal(stub.sent.length, 20, "only 20 emails sent from one IP per hour");
  // A different IP is unaffected.
  const other = await raw(app, "POST", "/auth/magic-link", {
    body: { email: "other@example.com" }, ip: "203.0.113.8",
  });
  assert.equal(other.status, 200);
  assert.equal(stub.sent.length, 21);
});

test("without an EMAIL binding the request still succeeds (link neither returned nor logged)", async (t) => {
  const { client } = await setup({ env: {} });
  const lines = [];
  const sink = (...args) => { lines.push(args.join(" ")); };
  t.mock.method(console, "log", sink);
  t.mock.method(console, "error", sink);
  const r = await client.req("POST", "/auth/magic-link", { body: { email: "local@example.com" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
  // Non-local APP_BASE_URL (the test default is the production
  // origin, tests/helpers.js): issue #79.
  assert.ok(lines.every((l) => !l.includes("token=")), "no link in the logs");
});
