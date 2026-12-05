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

async function raw(app, method, path, { body, ip } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (ip) headers["cf-connecting-ip"] = ip;
  const res = await app.handle(new Request(`http://test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, text: await res.text() };
}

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

test("verify with Accept: application/json returns the token as JSON", async () => {
  const stub = emailStub();
  const { app, client } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "jsonuser@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  const res = await app.handle(new Request(`http://test/auth/verify?token=${token}`, {
    headers: { accept: "application/json" },
  }));
  assert.equal(res.status, 200);
  const body = JSON.parse(await res.text());
  assert.equal(body.ok, true);
  assert.equal(body.email, "jsonuser@example.com");
  assert.match(body.token, /^tb_[0-9a-f]+$/);
  const authed = await client.req("GET", "/api/v1/tools", { token: body.token });
  assert.equal(authed.status, 200, "JSON-issued token authenticates");

  // JSON errors use the standard error shape, too.
  const bad = await app.handle(new Request("http://test/auth/verify?token=ml_bogus", {
    headers: { accept: "application/json" },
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

  const page = await raw(app, "GET", `/auth/verify?token=${token}`);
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
  const page = await raw(app, "GET", `/auth/verify?token=${token}`);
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
  const first = await raw(app, "GET", `/auth/verify?token=${token}`);
  assert.equal(first.status, 200);
  const second = await raw(app, "GET", `/auth/verify?token=${token}`);
  assert.equal(second.status, 400);
  assert.match(second.text, /invalid or expired/);
  assert.ok(!/(tb_[0-9a-f]+)/.test(second.text), "no token on the error page");
});

test("expired and unknown tokens are rejected with the same page", async () => {
  const stub = emailStub();
  const { app, db } = await setup({ env: stub });
  await raw(app, "POST", "/auth/magic-link", { body: { email: "old@example.com" } });
  const token = tokenFromEmail(stub.sent[0]);
  await run(db, "UPDATE core_magic_links SET expires_at = ? WHERE email = ?",
    new Date(Date.now() - 1000).toISOString(), "old@example.com");

  const expired = await raw(app, "GET", `/auth/verify?token=${token}`);
  assert.equal(expired.status, 400);
  assert.match(expired.text, /invalid or expired/);

  const unknown = await raw(app, "GET", "/auth/verify?token=ml_0000000000000000000000000000000000000000000000000000000000000000");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.text, expired.text, "no oracle detail distinguishing unknown from expired");

  const missing = await raw(app, "GET", "/auth/verify");
  assert.equal(missing.status, 400);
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
  // Non-local APP_BASE_URL (unset = production default): issue #79.
  assert.ok(lines.every((l) => !l.includes("token=")), "no link in the logs");
});
