// Config parsing (issue #80): src/core/config.js is the one module
// that lists and validates every config var, and APP_BASE_URL has no
// production fallback. A deployment that forgets it must fail at boot
// (500 on every request, a log line naming the variable), never serve
// with another deployment's origin.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ConfigError, DEFAULT_AUTH_SENDER_EMAIL, PRODUCTION_ORIGIN, STAGING_ORIGIN,
  configErrorResponse, parseConfig,
} from "../src/core/config.js";
import { createApp } from "../src/app.js";
import appEntry from "../src/index.js";
import { renderTemplate } from "../scripts/render-wrangler.mjs";

globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
const worker = (await import("../src/worker.js")).default;
const { providerForEnv } = await import("../src/oauth.js");

const KEYS = [
  "adminEmail", "appBaseUrl", "authSenderEmail", "emailConfigured",
  "mayLogSignInLinks", "testOutbox", "usdaApiKey",
];

// Assert fn throws a ConfigError naming `variable`, and that the
// message never echoes the offending value.
function throwsNaming(fn, variable, value) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${err}`);
    assert.equal(err.variable, variable);
    assert.ok(err.message.startsWith(`${variable} `), err.message);
    if (typeof value === "string" && value.trim()) {
      assert.ok(!err.message.includes(value.trim()), `value leaked into: ${err.message}`);
    }
    return true;
  });
}

// ---------- APP_BASE_URL ----------

test("missing APP_BASE_URL fails with an error naming it", () => {
  for (const env of [{}, undefined, null, { APP_BASE_URL: "" }, { APP_BASE_URL: "   " }, { APP_BASE_URL: null }]) {
    throwsNaming(() => parseConfig(env), "APP_BASE_URL");
  }
  assert.match(String(captureThrow(() => parseConfig({}))), /APP_BASE_URL is required/);
});

test("invalid APP_BASE_URL values are rejected, naming the variable but never the value", () => {
  for (const value of [
    "not a url",
    "toolbox.txe.app",
    "ftp://toolbox.txe.app",
    "https://toolbox.txe.app/path",
    "https://toolbox.txe.app/?q=1",
    "https://toolbox.txe.app/#frag",
    "https://user:hunter2-secret@toolbox.txe.app",
    "http://localhost@evil.example",
    "http://toolbox.txe.app", // plain http off loopback
    "http://localhost.evil.example",
  ]) {
    throwsNaming(() => parseConfig({ APP_BASE_URL: value }), "APP_BASE_URL", value);
  }
  throwsNaming(() => parseConfig({ APP_BASE_URL: 42 }), "APP_BASE_URL");
});

test("production, staging and loopback origins parse and normalize", () => {
  assert.equal(parseConfig({ APP_BASE_URL: "https://toolbox.txe.app" }).appBaseUrl, PRODUCTION_ORIGIN);
  assert.equal(parseConfig({ APP_BASE_URL: "https://toolbox.txe.app/" }).appBaseUrl, PRODUCTION_ORIGIN);
  assert.equal(parseConfig({ APP_BASE_URL: " https://staging.toolbox.txe.app/// " }).appBaseUrl, STAGING_ORIGIN);
  assert.equal(parseConfig({ APP_BASE_URL: "HTTPS://Toolbox.TXE.app" }).appBaseUrl, PRODUCTION_ORIGIN);
  for (const origin of ["http://localhost:8787", "http://127.0.0.1:8791", "http://[::1]:8787", "http://toolbox.localhost:8787"]) {
    assert.equal(parseConfig({ APP_BASE_URL: origin }).appBaseUrl, origin);
  }
});

// ---------- shape ----------

test("parseConfig returns a frozen object with exactly the expected keys", () => {
  const config = parseConfig({ APP_BASE_URL: PRODUCTION_ORIGIN });
  assert.ok(Object.isFrozen(config));
  assert.deepEqual(Object.keys(config).sort(), KEYS);
  assert.deepEqual({ ...config }, {
    appBaseUrl: PRODUCTION_ORIGIN,
    adminEmail: null,
    authSenderEmail: DEFAULT_AUTH_SENDER_EMAIL,
    usdaApiKey: null,
    testOutbox: false,
    mayLogSignInLinks: false,
    emailConfigured: false,
  });
  assert.throws(() => { config.appBaseUrl = "https://evil.example"; }, TypeError);
});

test("every optional var is normalized", () => {
  const config = parseConfig({
    APP_BASE_URL: STAGING_ORIGIN,
    ADMIN_EMAIL: "  Owner@Example.COM ",
    AUTH_SENDER_EMAIL: " auth@example.com ",
    USDA_API_KEY: " key-123 ",
    TEST_OUTBOX: "1",
    ALLOW_LOG_SIGNIN_LINKS: "1",
    EMAIL: { async send() {} },
  });
  assert.equal(config.adminEmail, "owner@example.com");
  assert.equal(config.authSenderEmail, "auth@example.com");
  assert.equal(config.usdaApiKey, "key-123");
  assert.equal(config.testOutbox, true);
  assert.equal(config.mayLogSignInLinks, true);
  assert.equal(config.emailConfigured, true);

  const blank = parseConfig({ APP_BASE_URL: PRODUCTION_ORIGIN, ADMIN_EMAIL: " ", AUTH_SENDER_EMAIL: "", USDA_API_KEY: "" });
  assert.equal(blank.adminEmail, null);
  assert.equal(blank.authSenderEmail, DEFAULT_AUTH_SENDER_EMAIL);
  assert.equal(blank.usdaApiKey, null);
  assert.equal(parseConfig({ APP_BASE_URL: PRODUCTION_ORIGIN, EMAIL: {} }).emailConfigured, false);
});

test("malformed optional values are rejected by name, without echoing the value", () => {
  throwsNaming(() => parseConfig({ APP_BASE_URL: PRODUCTION_ORIGIN, ADMIN_EMAIL: "not-an-email" }), "ADMIN_EMAIL", "not-an-email");
  throwsNaming(() => parseConfig({ APP_BASE_URL: PRODUCTION_ORIGIN, AUTH_SENDER_EMAIL: "Toolbox <x>" }), "AUTH_SENDER_EMAIL", "Toolbox <x>");
  throwsNaming(() => parseConfig({ APP_BASE_URL: PRODUCTION_ORIGIN, USDA_API_KEY: 123 }), "USDA_API_KEY");
});

test("TEST_OUTBOX keeps the #55 guard: only \"1\", and only on staging or loopback", () => {
  const on = (env) => parseConfig(env).testOutbox;
  assert.equal(on({ APP_BASE_URL: STAGING_ORIGIN, TEST_OUTBOX: "1" }), true);
  assert.equal(on({ APP_BASE_URL: "http://localhost:8791", TEST_OUTBOX: "1" }), true);
  assert.equal(on({ APP_BASE_URL: PRODUCTION_ORIGIN, TEST_OUTBOX: "1" }), false, "never on production");
  for (const v of ["0", "true", "yes", "", undefined]) {
    assert.equal(on({ APP_BASE_URL: STAGING_ORIGIN, TEST_OUTBOX: v }), false, String(v));
  }
});

test("ALLOW_LOG_SIGNIN_LINKS keeps the #79 gating: local origin, or exactly \"1\"", () => {
  const may = (env) => parseConfig(env).mayLogSignInLinks;
  assert.equal(may({ APP_BASE_URL: "http://localhost:8787" }), true);
  assert.equal(may({ APP_BASE_URL: PRODUCTION_ORIGIN, ALLOW_LOG_SIGNIN_LINKS: "1" }), true);
  assert.equal(may({ APP_BASE_URL: PRODUCTION_ORIGIN }), false);
  assert.equal(may({ APP_BASE_URL: STAGING_ORIGIN }), false);
  for (const v of ["0", "true", "yes", ""]) {
    assert.equal(may({ APP_BASE_URL: PRODUCTION_ORIGIN, ALLOW_LOG_SIGNIN_LINKS: v }), false, v);
  }
});

// ---------- boot failure ----------

function captureThrow(fn) {
  try { fn(); } catch (err) { return err; }
  return null;
}

function captureConsoleError(t) {
  const lines = [];
  t.mock.method(console, "error", (...args) => { lines.push(args.join(" ")); });
  return lines;
}

test("createApp and providerForEnv refuse to build without APP_BASE_URL", () => {
  throwsNaming(() => createApp({ db: null, env: {} }), "APP_BASE_URL");
  throwsNaming(() => providerForEnv({}), "APP_BASE_URL");
  assert.equal(typeof createApp({ db: null, env: { APP_BASE_URL: PRODUCTION_ORIGIN } }).handle, "function");
});

test("worker: without APP_BASE_URL every request is a 500 and the log names the variable", async (t) => {
  const lines = captureConsoleError(t);
  const env = { OAUTH_KV: {}, EMAIL: { async send() {} } };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  for (const path of ["/health", "/assets/pages.css", "/mcp", "/.well-known/oauth-protected-resource", "/"]) {
    const res = await worker.fetch(new Request(`https://preview.example${path}`), env, ctx);
    assert.equal(res.status, 500, path);
    const body = await res.json();
    assert.equal(body.error.code, "misconfigured");
    assert.ok(!JSON.stringify(body).includes("APP_BASE_URL"), "the variable name stays in the log");
    assert.ok(res.headers.get("content-security-policy"), "security headers still applied");
  }
  assert.equal(lines.length, 5);
  for (const line of lines) assert.match(line, /^\[config\] .*APP_BASE_URL is required/);
});

test("worker: an invalid APP_BASE_URL is refused without logging its value", async (t) => {
  const lines = captureConsoleError(t);
  const value = "https://user:sekrit@toolbox.txe.app";
  const res = await worker.fetch(new Request("https://toolbox.txe.app/health"), { APP_BASE_URL: value }, {});
  assert.equal(res.status, 500);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /APP_BASE_URL must be a bare http\(s\) origin/);
  assert.ok(!lines[0].includes("sekrit"));
});

test("app entry (src/index.js) refuses the same way", async (t) => {
  const lines = captureConsoleError(t);
  const res = await appEntry.fetch(new Request("http://test/health"), {}, {});
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, "misconfigured");
  assert.match(lines[0], /APP_BASE_URL/);
});

test("configErrorResponse: null for a valid config; non-config errors are rethrown", () => {
  assert.equal(configErrorResponse({ APP_BASE_URL: PRODUCTION_ORIGIN }), null);
  const hostile = { get APP_BASE_URL() { throw new RangeError("boom"); } };
  assert.throws(() => configErrorResponse(hostile), RangeError);
});

// ---------- the deployed configs carry the required var ----------

const prodTemplate = readFileSync(new URL("../wrangler.toml.template", import.meta.url), "utf8");
const stagingTemplate = readFileSync(new URL("../wrangler.staging.toml.template", import.meta.url), "utf8");

// The [vars] table of a rendered wrangler config as a plain object
// (string values only, which is all the templates use).
function varsOf(toml) {
  const vars = {};
  let inVars = false;
  for (const line of toml.split("\n")) {
    const header = line.match(/^\s*\[+([^\]]+)\]+\s*$/);
    if (header) { inVars = header[1].trim() === "vars"; continue; }
    if (!inVars) continue;
    const kv = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/);
    if (kv) vars[kv[1]] = kv[2];
  }
  return vars;
}

test("rendered production and staging configs set APP_BASE_URL to their own origin, and it parses", () => {
  const prod = varsOf(renderTemplate(prodTemplate,
    { D1_DATABASE_ID: "d1-id", KV_NAMESPACE_ID: "kv-id" }, { forbid: "TEST_OUTBOX" }));
  const staging = varsOf(renderTemplate(stagingTemplate,
    { STAGING_D1_DATABASE_ID: "d1-id", STAGING_KV_NAMESPACE_ID: "kv-id" }));
  assert.equal(prod.APP_BASE_URL, PRODUCTION_ORIGIN);
  assert.equal(staging.APP_BASE_URL, STAGING_ORIGIN);
  assert.equal(parseConfig(prod).appBaseUrl, PRODUCTION_ORIGIN);
  assert.equal(parseConfig(prod).testOutbox, false);
  assert.equal(parseConfig(staging).appBaseUrl, STAGING_ORIGIN);
  assert.equal(parseConfig(staging).testOutbox, true);
});
