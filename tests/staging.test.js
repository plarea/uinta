// Staging lane (issue #23): the TEST_OUTBOX test outbox and the
// production-render guard.
//
// The outbox is the seam that makes the real magic-link login flow
// deterministically testable on staging: with TEST_OUTBOX=1 the mail
// senders also store each message in core_test_outbox and
// GET /__test__/outbox serves the latest one. Without the var, nothing
// is stored and the route is never registered (404 like any unknown
// route). The render guard makes TEST_OUTBOX impossible in a
// production config by construction.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup } from "./helpers.js";
import { all } from "../src/core/db.js";
import { sendMagicLinkEmail } from "../src/core/magic-links.js";
import { sendInviteEmail } from "../src/core/invites.js";
import { testOutboxEnabled } from "../src/core/test-outbox.js";
import { renderTemplate } from "../scripts/render-wrangler.mjs";

const STAGING = "https://staging.toolbox.txe.app";

async function raw(app, method, path, { body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await app.handle(new Request(`http://test${path}`, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* HTML */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function outboxCount(db) {
  return (await all(db, "SELECT COUNT(*) AS n FROM core_test_outbox"))[0].n;
}

test("outbox route is not registered without TEST_OUTBOX (404 like any unknown route)", async () => {
  const { client, tokens } = await setup();
  const r = await client.req("GET", "/__test__/outbox?email=a@example.com", { token: tokens.a });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "route_not_found");
});

test("mail senders store nothing without TEST_OUTBOX", async () => {
  const { app, db } = await setup();
  const r = await raw(app, "POST", "/auth/magic-link", { body: { email: "quiet@example.com" } });
  assert.equal(r.status, 200);
  assert.equal(await outboxCount(db), 0);
  // Direct sender calls without the var also store nothing.
  await sendMagicLinkEmail({}, "direct@example.com", "https://example.com/auth/verify?token=x", db);
  await sendInviteEmail({}, "direct2@example.com", "https://example.com/invite/x", db);
  assert.equal(await outboxCount(db), 0);
});

test("with TEST_OUTBOX=1 both senders store a copy", async () => {
  const { db } = await setup();
  const env = { TEST_OUTBOX: "1", APP_BASE_URL: STAGING };
  await sendMagicLinkEmail(env, "one@example.com", "https://staging.example/auth/verify?token=ml_abc", db);
  await sendInviteEmail(env, "two@example.com", "https://staging.example/invite/inv_abc", db);
  const rows = await all(db, "SELECT to_email, subject, body FROM core_test_outbox ORDER BY created_at ASC");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].to_email, "one@example.com");
  assert.equal(rows[0].subject, "Your Toolbox sign-in link");
  assert.ok(rows[0].body.includes("/auth/verify?token=ml_abc"));
  assert.equal(rows[1].to_email, "two@example.com");
  assert.ok(rows[1].body.includes("/invite/inv_abc"));
});

test("outbox route serves the latest message per address, 404 when empty, 400 without email", async () => {
  const { app } = await setup({ env: { TEST_OUTBOX: "1", APP_BASE_URL: STAGING } });
  const empty = await raw(app, "GET", "/__test__/outbox?email=none@example.com");
  assert.equal(empty.status, 404);
  const noEmail = await raw(app, "GET", "/__test__/outbox");
  assert.equal(noEmail.status, 400);

  await raw(app, "POST", "/auth/magic-link", { body: { email: "flow@example.com" } });
  const got = await raw(app, "GET", "/__test__/outbox?email=flow@example.com");
  assert.equal(got.status, 200);
  assert.equal(got.json.to, "flow@example.com");
  assert.equal(got.json.subject, "Your Toolbox sign-in link");
  assert.ok(got.json.body.includes("/auth/verify?token=ml_"));
  assert.ok(got.json.created_at);
});

test("full login flow through the outbox: request, read, verify, session works", async (t) => {
  const { app } = await setup({ env: { TEST_OUTBOX: "1", APP_BASE_URL: "http://localhost:8791" } });
  // A localhost origin prints the link (issue #79); keep it off stdout.
  t.mock.method(console, "log", () => {});
  const email = "smoke@toolbox.txe.app";
  const req = await raw(app, "POST", "/auth/magic-link", { body: { email } });
  assert.equal(req.status, 200);

  const outbox = await raw(app, "GET", `/__test__/outbox?email=${encodeURIComponent(email)}`);
  assert.equal(outbox.status, 200);
  const link = /https?:\/\/\S+/.exec(outbox.json.body)[0];
  assert.ok(link.includes("/auth/verify?token="), "outbox body carries the verify link");

  // Redeem exactly like scripts/smoke.mjs does: JSON accept for the
  // token + session cookie, then the account API with the cookie.
  // The emailed link is a GET confirmation page (it must not consume
  // the link); the smoke script then POSTs the token to redeem it.
  const linkUrl = new URL(link);
  const peek = await raw(app, "GET", linkUrl.pathname + linkUrl.search, { headers: { accept: "application/json" } });
  assert.equal(peek.status, 200);
  const verify = await raw(app, "POST", "/auth/verify", {
    body: { token: linkUrl.searchParams.get("token") },
    headers: { accept: "application/json" },
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.json.ok, true);
  assert.equal(verify.json.email, email);
  const cookie = (verify.headers.get("set-cookie") ?? "").split(";")[0];
  assert.ok(cookie.startsWith("__Host-tb_session="), "verify sets the session cookie");

  const account = await raw(app, "GET", "/api/v1/account", { headers: { cookie } });
  assert.equal(account.status, 200);
  assert.equal(account.json.email, email);
});

// ---------- runtime guard (issue #55) ----------
// TEST_OUTBOX=1 alone is not enough: a dashboard var or `wrangler secret`
// would bypass the production render guard. The outbox also requires a
// staging/local APP_BASE_URL.

test("testOutboxEnabled: requires TEST_OUTBOX=1 AND a staging/local APP_BASE_URL", () => {
  const on = (env) => testOutboxEnabled(env);
  // Allowed origins.
  assert.equal(on({ TEST_OUTBOX: "1", APP_BASE_URL: STAGING }), true);
  assert.equal(on({ TEST_OUTBOX: "1", APP_BASE_URL: `${STAGING}/` }), true);
  assert.equal(on({ TEST_OUTBOX: "1", APP_BASE_URL: "http://localhost:8791" }), true);
  assert.equal(on({ TEST_OUTBOX: "1", APP_BASE_URL: "http://127.0.0.1:8791/" }), true);
  // Production, unset, empty, malformed and look-alike origins are refused.
  for (const url of [
    undefined, "", "   ", "not a url",
    "https://toolbox.txe.app", "https://toolbox.txe.app/", "HTTPS://TOOLBOX.TXE.APP",
    "http://staging.toolbox.txe.app", "https://staging.toolbox.txe.app.evil.com",
    "https://evil.com/staging.toolbox.txe.app", "http://localhost.evil.com",
    "https://localhost@toolbox.txe.app", "https://staging.toolbox.txe.app@evil.com",
    "https://example.com",
  ]) {
    assert.equal(on({ TEST_OUTBOX: "1", APP_BASE_URL: url }), false, `APP_BASE_URL=${url}`);
  }
  // A good origin without TEST_OUTBOX=1 stays off.
  assert.equal(on({ APP_BASE_URL: STAGING }), false);
  assert.equal(on({ TEST_OUTBOX: "0", APP_BASE_URL: STAGING }), false);
  assert.equal(on(undefined), false);
});

// "no APP_BASE_URL": since #80 an app cannot be built without it, so
// setup() supplies the test default (the production origin) for the
// app; the direct sender calls below still run with it unset and must
// fail closed.
for (const [label, appBaseUrl] of [
  ["no APP_BASE_URL", undefined],
  ["the production APP_BASE_URL", "https://toolbox.txe.app"],
  ["the production APP_BASE_URL with a trailing slash", "https://toolbox.txe.app/"],
]) {
  test(`TEST_OUTBOX=1 with ${label}: route 404s and nothing is recorded`, async () => {
    const env = { TEST_OUTBOX: "1" };
    if (appBaseUrl) env.APP_BASE_URL = appBaseUrl;
    const { app, db, client, tokens } = await setup({ env });
    const email = "victim@example.com";
    const req = await raw(app, "POST", "/auth/magic-link", { body: { email } });
    assert.equal(req.status, 200);
    // Even authenticated, the route is not registered: plain 404.
    const got = await client.req("GET", `/__test__/outbox?email=${encodeURIComponent(email)}`, { token: tokens.a });
    assert.equal(got.status, 404);
    assert.equal(got.json.error.code, "route_not_found");
    assert.equal(await outboxCount(db), 0);
    // The senders called directly record nothing either.
    await sendMagicLinkEmail(env, "direct@example.com", "https://x.example/auth/verify?token=x", db);
    await sendInviteEmail(env, "direct2@example.com", "https://x.example/invite/x", db);
    assert.equal(await outboxCount(db), 0);
  });
}

test("TEST_OUTBOX=1 with the staging origin: route serves the link and the sender records it", async () => {
  const { app, db } = await setup({ env: { TEST_OUTBOX: "1", APP_BASE_URL: STAGING } });
  const email = "stage@example.com";
  await raw(app, "POST", "/auth/magic-link", { body: { email } });
  assert.equal(await outboxCount(db), 1);
  const got = await raw(app, "GET", `/__test__/outbox?email=${encodeURIComponent(email)}`);
  assert.equal(got.status, 200);
  assert.ok(got.json.body.includes(`${STAGING}/auth/verify?token=ml_`));
});

// ---------- the production-render guard ----------

const prodTemplate = readFileSync(new URL("../wrangler.toml.template", import.meta.url), "utf8");
const stagingTemplate = readFileSync(new URL("../wrangler.staging.toml.template", import.meta.url), "utf8");

test("production template never mentions TEST_OUTBOX; staging template sets it", () => {
  assert.ok(!prodTemplate.includes("TEST_OUTBOX"), "wrangler.toml.template must not contain TEST_OUTBOX");
  assert.ok(stagingTemplate.includes('TEST_OUTBOX = "1"'), "staging template must set TEST_OUTBOX");
});

test("rendering production with the guard passes; the guard trips on the staging render", () => {
  const rendered = renderTemplate(prodTemplate,
    { D1_DATABASE_ID: "d1-id", KV_NAMESPACE_ID: "kv-id" }, { forbid: "TEST_OUTBOX" });
  assert.ok(rendered.includes('database_id = "d1-id"'));
  assert.ok(!rendered.includes("${"));
  assert.throws(
    () => renderTemplate(stagingTemplate,
      { STAGING_D1_DATABASE_ID: "d1-id", STAGING_KV_NAMESPACE_ID: "kv-id" }, { forbid: "TEST_OUTBOX" }),
    /forbidden string "TEST_OUTBOX"/,
  );
});

test("render fails on unresolved placeholders", () => {
  assert.throws(() => renderTemplate(prodTemplate, { D1_DATABASE_ID: "x" }), /unresolved placeholder/);
});

// ---------- workers.dev entry points (issue #54) ----------
// The staging template has always set workers_dev = false; production
// must too, or the Worker also serves at toolbox.<account>.workers.dev
// — a second entry point where APP_BASE_URL and the OAuth resource
// point at toolbox.txe.app. preview_urls = false closes the per-version
// URLs the same way. These guards keep the settings from silently
// disappearing from the templates again.

const committedConfig = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

test("production template and committed wrangler.toml disable workers.dev and preview URLs", () => {
  for (const [label, text] of [["wrangler.toml.template", prodTemplate], ["wrangler.toml", committedConfig]]) {
    assert.ok(text.includes("workers_dev = false"), `${label} must set workers_dev = false`);
    assert.ok(text.includes("preview_urls = false"), `${label} must set preview_urls = false`);
  }
  assert.ok(stagingTemplate.includes("workers_dev = false"),
    "staging template must keep workers_dev = false");
});

test("rendered production and staging configs keep the workers.dev settings", () => {
  const prod = renderTemplate(prodTemplate,
    { D1_DATABASE_ID: "d1-id", KV_NAMESPACE_ID: "kv-id" }, { forbid: "TEST_OUTBOX" });
  assert.ok(prod.includes("workers_dev = false"), "production render must keep workers_dev = false");
  assert.ok(prod.includes("preview_urls = false"), "production render must keep preview_urls = false");
  const staging = renderTemplate(stagingTemplate,
    { STAGING_D1_DATABASE_ID: "d1-id", STAGING_KV_NAMESPACE_ID: "kv-id" });
  assert.ok(staging.includes("workers_dev = false"), "staging render must keep workers_dev = false");
});
