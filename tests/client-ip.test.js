// Client IP for per-IP accounting (issue #69, L9): cf-connecting-ip is
// the only trusted source in a deployed Worker; x-forwarded-for is read
// only with TRUST_X_FORWARDED_FOR=1 on a local origin. Also pins the
// dev servers' loopback-by-default bind.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setup } from "./helpers.js";
import { all } from "../src/core/db.js";
import { readClientIp } from "../src/core/config.js";
import { resolveDevHost } from "../src/local/dev-host.js";

const req = (headers) => new Request("http://test/x", { headers });
const LOCAL = "http://localhost:8787";

test("readClientIp: deployed, cf-connecting-ip is the only source", () => {
  const h = { "cf-connecting-ip": "203.0.113.1", "x-forwarded-for": "198.51.100.9" };
  assert.equal(readClientIp(req(h), { APP_BASE_URL: "https://toolbox.txe.app" }), "203.0.113.1");
  assert.equal(readClientIp(req(h), { APP_BASE_URL: LOCAL }), "203.0.113.1", "local, flag off");
  assert.equal(readClientIp(req({}), { APP_BASE_URL: "https://toolbox.txe.app" }), null);
});

test("readClientIp: with the local opt-in a client-sent cf-connecting-ip cannot override the proxy's x-forwarded-for", () => {
  const trust = { APP_BASE_URL: LOCAL, TRUST_X_FORWARDED_FOR: "1" };
  const both = req({ "cf-connecting-ip": "203.0.113.1", "x-forwarded-for": "198.51.100.9" });
  assert.equal(readClientIp(both, trust), "198.51.100.9");
  assert.equal(readClientIp(req({ "cf-connecting-ip": "203.0.113.1" }), trust), null, "cf header alone is not trusted in this mode");
});

test("readClientIp: x-forwarded-for is ignored unless TRUST_X_FORWARDED_FOR=1 on a local origin", () => {
  const xff = req({ "x-forwarded-for": "198.51.100.9" });
  assert.equal(readClientIp(xff, { APP_BASE_URL: LOCAL }), null, "no flag");
  assert.equal(readClientIp(xff, { APP_BASE_URL: "https://toolbox.txe.app", TRUST_X_FORWARDED_FOR: "1" }), null, "flag on production");
  assert.equal(readClientIp(xff, { APP_BASE_URL: "https://staging.toolbox.txe.app", TRUST_X_FORWARDED_FOR: "1" }), null, "flag on staging");
  for (const v of ["true", "0", "", "yes"]) {
    assert.equal(readClientIp(xff, { APP_BASE_URL: LOCAL, TRUST_X_FORWARDED_FOR: v }), null, `value ${v}`);
  }
  assert.equal(readClientIp(xff, { APP_BASE_URL: LOCAL, TRUST_X_FORWARDED_FOR: "1" }), "198.51.100.9");
  assert.equal(readClientIp(req({}), { APP_BASE_URL: LOCAL, TRUST_X_FORWARDED_FOR: "1" }), null, "flag but no header");
  // One trusted proxy hop appends the address it saw: the last entry.
  const chain = req({ "x-forwarded-for": "198.51.100.77, 198.51.100.9" });
  assert.equal(readClientIp(chain, { APP_BASE_URL: LOCAL, TRUST_X_FORWARDED_FOR: "1" }), "198.51.100.9");
});

async function requestLink(app, email, headers) {
  const res = await app.handle(new Request("http://test/auth/magic-link", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ email }),
  }));
  assert.equal(res.status, 200);
}

test("magic-link request: a spoofed x-forwarded-for neither sets request_ip nor trips the per-IP limit", async () => {
  const sent = [];
  const env = { EMAIL: { send: async (m) => { sent.push(m); return {}; } } };
  const { app, db } = await setup({ env });
  for (let i = 0; i < 21; i++) {
    await requestLink(app, `spoof${i}@example.com`, { "x-forwarded-for": "198.51.100.9" });
  }
  assert.equal(sent.length, 21, "no per-IP limit on a header that is not trusted");
  const rows = await all(db, "SELECT request_ip FROM core_magic_links");
  assert.equal(rows.length, 21);
  assert.ok(rows.every((r) => r.request_ip === null), "request_ip stays null");
});

test("magic-link request: with the local opt-in the forwarded IP is recorded and limited", async () => {
  const sent = [];
  const env = {
    APP_BASE_URL: LOCAL, TRUST_X_FORWARDED_FOR: "1",
    EMAIL: { send: async (m) => { sent.push(m); return {}; } },
  };
  const { app, db } = await setup({ env });
  for (let i = 0; i < 21; i++) {
    await requestLink(app, `local${i}@example.com`, { "x-forwarded-for": "198.51.100.9" });
  }
  assert.equal(sent.length, 20, "the 21st request from one forwarded IP sends nothing");
  const rows = await all(db, "SELECT DISTINCT request_ip FROM core_magic_links");
  assert.deepEqual(rows.map((r) => r.request_ip), ["198.51.100.9"]);
});

test("dev servers bind to loopback unless TOOLBOX_HOST names an address", () => {
  assert.equal(resolveDevHost({}), "127.0.0.1");
  assert.equal(resolveDevHost({ TOOLBOX_HOST: "" }), "127.0.0.1", "empty must not mean all interfaces");
  assert.equal(resolveDevHost({ TOOLBOX_HOST: "  " }), "127.0.0.1");
  assert.equal(resolveDevHost({ TOOLBOX_HOST: "0.0.0.0" }), "0.0.0.0");
  for (const file of ["../src/local/server.js", "../src/local/server-full.js"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(src, /const host = resolveDevHost\(process\.env\);/, file);
    assert.match(src, /\.listen\(port, host,/, file);
  }
});

test("no source file other than core/config.js reads cf-connecting-ip: readClientIp is the one reader", () => {
  const files = readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter((f) => f.endsWith(".js"));
  const readers = files.filter((f) => /cf-connecting-ip/i.test(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")));
  assert.deepEqual(readers, ["core/config.js"]);
});
