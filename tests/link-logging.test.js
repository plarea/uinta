// Issue #79: sign-in and invite links must never reach deployed logs.
//
// Without an EMAIL binding the mail senders fall back to the console.
// Deployed Workers ship console output to Workers Logs, so the link may
// be printed only for a local APP_BASE_URL (localhost, 127.0.0.1,
// [::1], *.localhost) or with the explicit ALLOW_LOG_SIGNIN_LINKS=1
// opt-in. Anywhere else the fallback is an error line that carries
// neither the link nor the email. Every test here captures console.log
// and console.error, so nothing is printed during `npm test`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { mayLogSignInLinks, sendMagicLinkEmail } from "../src/core/magic-links.js";
import { sendInviteEmail } from "../src/core/invites.js";
import { isLocalOrigin, isNonProductionOrigin } from "../src/core/test-outbox.js";

const SIGN_IN_TOKEN = "ml_sentinel0123456789abcdef";
const INVITE_TOKEN = "inv_sentinel0123456789abcdef";
const EMAIL = "logs@example.com";

// Capture every console.log / console.error line for the test's
// duration (t.mock restores the originals automatically).
function captureConsole(t) {
  const lines = [];
  const sink = (...args) => { lines.push(args.map(String).join(" ")); };
  t.mock.method(console, "log", sink);
  t.mock.method(console, "error", sink);
  return lines;
}

async function sendBoth(env) {
  await sendMagicLinkEmail(env, EMAIL, `https://x.example/auth/verify?token=${SIGN_IN_TOKEN}`);
  await sendInviteEmail(env, EMAIL, `https://x.example/invite/${INVITE_TOKEN}`);
}

test("isLocalOrigin: loopback and *.localhost origins only", () => {
  for (const url of [
    "http://localhost:8787", "http://localhost", "https://localhost/", "http://127.0.0.1:8791",
    "http://[::1]:8787", "http://toolbox.localhost:8787", " http://localhost:8787 ",
  ]) {
    assert.equal(isLocalOrigin(url), true, url);
  }
  for (const url of [
    undefined, null, "", "   ", "not a url",
    "https://toolbox.txe.app", "https://staging.toolbox.txe.app",
    "http://localhost.evil.example", "http://evil.example/localhost",
    "http://localhost@evil.example", "http://user:pw@localhost:8787",
    "http://localhost:8787/path", "http://localhost:8787/?q=1", "http://localhost:8787/#x",
    "ftp://localhost", "http://localhostx",
  ]) {
    assert.equal(isLocalOrigin(url), false, String(url));
  }
  // The outbox gate keeps its own allowlist: staging yes, *.localhost no.
  assert.equal(isNonProductionOrigin("https://staging.toolbox.txe.app"), true);
  assert.equal(isNonProductionOrigin("http://toolbox.localhost:8787"), false);
});

test("mayLogSignInLinks: local origin, or the explicit ALLOW_LOG_SIGNIN_LINKS=1 opt-in", () => {
  assert.equal(mayLogSignInLinks({ APP_BASE_URL: "http://localhost:8787" }), true);
  assert.equal(mayLogSignInLinks({ APP_BASE_URL: "https://toolbox.txe.app", ALLOW_LOG_SIGNIN_LINKS: "1" }), true);
  assert.equal(mayLogSignInLinks({ ALLOW_LOG_SIGNIN_LINKS: "1" }), true);
  assert.equal(mayLogSignInLinks({}), false);
  assert.equal(mayLogSignInLinks(undefined), false);
  assert.equal(mayLogSignInLinks({ APP_BASE_URL: "https://toolbox.txe.app" }), false);
  assert.equal(mayLogSignInLinks({ APP_BASE_URL: "https://staging.toolbox.txe.app" }), false);
  for (const v of ["true", "yes", "0", ""]) {
    assert.equal(mayLogSignInLinks({ APP_BASE_URL: "https://toolbox.txe.app", ALLOW_LOG_SIGNIN_LINKS: v }), false, v);
  }
});

for (const [label, env] of [
  ["no APP_BASE_URL", {}],
  ["the production origin", { APP_BASE_URL: "https://toolbox.txe.app" }],
  ["the staging origin", { APP_BASE_URL: "https://staging.toolbox.txe.app" }],
  ["a lookalike host", { APP_BASE_URL: "http://localhost.evil.example" }],
  ["a userinfo lookalike", { APP_BASE_URL: "http://localhost@evil.example" }],
  ["a non-1 opt-in value", { APP_BASE_URL: "https://toolbox.txe.app", ALLOW_LOG_SIGNIN_LINKS: "true" }],
]) {
  test(`no EMAIL binding with ${label}: an error is logged, without the link or the email`, async (t) => {
    const lines = captureConsole(t);
    await sendBoth(env);
    assert.equal(lines.length, 2, "one line per undelivered message");
    for (const line of lines) {
      assert.ok(!line.includes("sentinel"), `no token in: ${line}`);
      assert.ok(!line.includes("token="), `no link in: ${line}`);
      assert.ok(!line.includes(EMAIL), `no email in: ${line}`);
      assert.match(line, /EMAIL binding not configured/);
    }
    assert.equal(console.log.mock.callCount(), 0, "nothing on console.log");
    assert.equal(console.error.mock.callCount(), 2, "loud: console.error");
  });
}

for (const [label, env] of [
  ["localhost", { APP_BASE_URL: "http://localhost:8787" }],
  ["127.0.0.1", { APP_BASE_URL: "http://127.0.0.1:8791" }],
  ["[::1]", { APP_BASE_URL: "http://[::1]:8787" }],
  ["*.localhost", { APP_BASE_URL: "http://toolbox.localhost:8787" }],
  ["ALLOW_LOG_SIGNIN_LINKS=1", { APP_BASE_URL: "https://toolbox.txe.app", ALLOW_LOG_SIGNIN_LINKS: "1" }],
]) {
  test(`no EMAIL binding with ${label}: the link is printed for local dev`, async (t) => {
    const lines = captureConsole(t);
    await sendBoth(env);
    assert.equal(console.log.mock.callCount(), 2);
    assert.ok(lines[0].includes(SIGN_IN_TOKEN), "sign-in link printed");
    assert.ok(lines[1].includes(INVITE_TOKEN), "invite link printed");
  });
}

test("with an EMAIL binding nothing is logged, whatever the origin", async (t) => {
  const lines = captureConsole(t);
  const sent = [];
  const EMAIL_BINDING = { send: async (msg) => { sent.push(msg); } };
  await sendBoth({ EMAIL: EMAIL_BINDING, APP_BASE_URL: "http://localhost:8787" });
  await sendBoth({ EMAIL: EMAIL_BINDING, APP_BASE_URL: "https://toolbox.txe.app" });
  assert.equal(sent.length, 4);
  assert.deepEqual(lines, []);
});

test("end to end: POST /auth/magic-link with no binding on a non-local origin logs no token", async (t) => {
  const { app } = await setup({ env: { APP_BASE_URL: "https://toolbox.txe.app" } });
  const lines = captureConsole(t);
  const res = await app.handle(new Request("http://test/auth/magic-link", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL }),
  }));
  assert.equal(res.status, 200);
  assert.ok(lines.length >= 1, "the missing binding is reported");
  for (const line of lines) {
    assert.doesNotMatch(line, /ml_[0-9a-f]{64}|token=/, `no token in: ${line}`);
    assert.ok(!line.includes(EMAIL), `no email in: ${line}`);
  }
});
