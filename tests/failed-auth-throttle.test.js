// Bounded failed-auth logging and per-client throttling (issue #89, L15).

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { all } from "../src/core/db.js";
import {
  FAILED_AUTH_LIMIT, FAILED_AUTH_LOG_GLOBAL, FAILED_AUTH_LOG_PER_CLIENT, PUBLIC_LIMIT,
  WindowCounter, clientKey, resetThrottleState,
} from "../src/core/throttle.js";

// The counters are isolate-wide module state; each case starts clean.
beforeEach(() => resetThrottleState());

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

test("many distinct clients are bounded by the global log budget", async () => {
  const { app, db } = await setup();
  for (let i = 0; i < FAILED_AUTH_LOG_GLOBAL + 200; i++) {
    const res = await bad(app, `198.18.${Math.floor(i / 250)}.${i % 250}`);
    assert.equal(res.status, 401);
  }
  assert.equal((await logRows(db)).length, FAILED_AUTH_LOG_GLOBAL);
});

test("no client IP (local dev, tests): never throttled, log still bounded", async () => {
  const { app, db } = await setup();
  for (let i = 0; i < 300; i++) assert.equal((await bad(app, null)).status, 401);
  assert.ok((await logRows(db)).length <= FAILED_AUTH_LOG_PER_CLIENT + 1);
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
  assert.equal((await over.json()).error.code, "rate_limited");
  assert.equal((await hit("203.0.113.31", "/auth/verify?token=ml_nope")).status, 400, "another client is unaffected");
  assert.equal((await hit("203.0.113.30", "/docs")).status, 200, "other public pages are not counted");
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
  assert.equal(rows.length, 1, "only the allowed failure was logged");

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
  const key = (ip) => clientKey(new Request("http://test/", { headers: ip ? { "cf-connecting-ip": ip } : {} }));
  assert.equal(key(null), null);
  assert.equal(key("203.0.113.5"), "203.0.113.5");
  assert.equal(key("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), key("2001:0db8:0001:0002::1"), "same /64, same client");
  assert.notEqual(key("2001:db8:1:2::1"), key("2001:db8:1:3::1"), "different /64");
  assert.equal(key("::1"), "0:0:0:0::/64");
});
