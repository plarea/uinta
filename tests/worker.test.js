// Direct tests for the DEPLOYED entry, src/worker.js (issue #81):
// the default export's fetch delegation and scheduled handler, plus
// the providerForEnv shape src/worker.js delegates through. Until now
// worker.js was only reached indirectly (security-headers.test.js
// exercises fetch for its header assertions); the scheduled handler
// and the provider cache had no direct test at all.
//
// The OAuth provider imports `cloudflare:workers`, which exists only
// in the Workers runtime, so the specifier is stubbed first (see
// cloudflare-workers-hook.mjs) and worker.js / oauth.js are imported
// dynamically, after registration — the same pattern as oauth.test.js.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { createUser } from "../src/core/auth.js";
import { first, run } from "../src/core/db.js";
import { addDays, denverDate, denverDayRangeUtc } from "../src/core/time.js";

// CIMD support is gated on this compatibility flag in the Workers
// runtime; the library reads it off the global. Mirror oauth.test.js.
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const workerModule = await import("../src/worker.js");
const worker = workerModule.default;
const { providerForEnv, resourceFromEnv } = await import("../src/oauth.js");

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const BASE = "https://toolbox.txe.app";

async function harness(envExtra = {}) {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  const env = {
    DB: db,
    OAUTH_KV: createMemoryKv(),
    EMAIL: { async send() {} },
    APP_BASE_URL: BASE,
    ...envExtra,
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  return { db, env, ctx };
}

test("worker default export shape: fetch + scheduled, app re-exports", () => {
  assert.equal(typeof worker.fetch, "function");
  assert.equal(typeof worker.scheduled, "function");
  assert.equal(typeof workerModule.createApp, "function");
  assert.equal(typeof workerModule.registry?.list, "function");
});

test("resourceFromEnv: deployment origin, trailing slashes trimmed, no production fallback (#80)", () => {
  assert.throws(() => resourceFromEnv({}), { name: "ConfigError", variable: "APP_BASE_URL" });
  assert.equal(resourceFromEnv({ APP_BASE_URL: BASE }), BASE);
  assert.equal(resourceFromEnv({ APP_BASE_URL: "https://staging.toolbox.txe.app" }),
    "https://staging.toolbox.txe.app");
  assert.equal(resourceFromEnv({ APP_BASE_URL: "https://staging.toolbox.txe.app///" }),
    "https://staging.toolbox.txe.app");
});

test("providerForEnv: cached per resource, distinct across origins", () => {
  const a1 = providerForEnv({ APP_BASE_URL: BASE });
  const a2 = providerForEnv({ APP_BASE_URL: `${BASE}/` });
  const b = providerForEnv({ APP_BASE_URL: "https://staging.toolbox.txe.app" });
  assert.equal(a1, a2, "same resource resolves to the same provider instance");
  assert.notEqual(a1, b, "a different origin gets its own provider");
  assert.equal(typeof a1.fetch, "function");
});

test("fetch: page assets are answered before the provider, with security headers", async () => {
  const { env, ctx } = await harness();
  const res = await worker.fetch(new Request(`${BASE}/assets/pages.css`), env, ctx);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/css/);
  const body = await res.text();
  assert.match(body, /--accent/, "the shared stylesheet is served");
  assert.ok(res.headers.get("content-security-policy"), "security-header wrapper applied");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});

test("fetch: app routes delegate through the provider to the app", async () => {
  const { env, ctx } = await harness();
  const landing = await worker.fetch(new Request(`${BASE}/`), env, ctx);
  assert.equal(landing.status, 200);
  const landingBody = await landing.text();
  assert.match(landingBody, /<form id="signin">/, "anonymous landing page from the app");
  assert.ok(landing.headers.get("content-security-policy"));

  const llms = await worker.fetch(new Request(`${BASE}/llms.txt`), env, ctx);
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get("content-type") ?? "", /text\/plain/);
});

test("fetch: unauthenticated /mcp gets the provider's 401 challenge", async () => {
  const { env, ctx } = await harness();
  const res = await worker.fetch(new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env, ctx);
  assert.equal(res.status, 401);
  assert.ok(res.headers.get("www-authenticate"), "RFC 9728 challenge from the provider");
  assert.ok(res.headers.get("content-security-policy"), "provider responses are wrapped too");
});

// Seed one request-log row inside yesterday's Denver day and one far
// outside the 90-day retention window; return the dates used.
async function seedLogRows(db, userId) {
  const yesterday = addDays(denverDate(), -1);
  const { start } = denverDayRangeUtc(yesterday);
  const yesterdayTs = new Date(new Date(start).getTime() + 60 * 60 * 1000).toISOString();
  const oldTs = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
  const insert = `INSERT INTO core_request_log
    (request_id, ts, user_id, surface, name, module, status, duration_ms)
    VALUES (?, ?, ?, 'rest', 'test_call', 'calories', 200, 3)`;
  await run(db, insert, "req-yesterday", yesterdayTs, userId);
  await run(db, insert, "req-ancient", oldTs, userId);
  return { yesterday };
}

test("scheduled: daily maintenance runs through ctx.waitUntil (rollup + prune)", async () => {
  const { db, env } = await harness();
  const user = await createUser(db, { name: "Tyler", email: "t@example.com" });
  const { yesterday } = await seedLogRows(db, user.id);

  let waited = null;
  const ctx = { waitUntil(promise) { waited = promise; } };
  await worker.scheduled({ scheduledTime: Date.now(), cron: "0 9 * * *" }, env, ctx);
  assert.ok(waited, "the job was handed to waitUntil");
  await waited;

  const rollup = await first(db,
    "SELECT calls FROM core_usage_daily WHERE date = ? AND user_id = ?", yesterday, user.id);
  assert.equal(rollup?.calls, 1, "yesterday's calls were rolled up");
  assert.equal(await first(db,
    "SELECT id FROM core_request_log WHERE request_id = 'req-ancient'"), null,
    "rows past the retention window were pruned");
  assert.ok(await first(db,
    "SELECT id FROM core_request_log WHERE request_id = 'req-yesterday'"),
    "recent rows survive the prune");
});

test("scheduled: without waitUntil the handler awaits the job itself", async () => {
  const { db, env } = await harness();
  const user = await createUser(db, { name: "Tyler", email: "t@example.com" });
  await seedLogRows(db, user.id);

  await worker.scheduled({ scheduledTime: Date.now() }, env, {});
  assert.equal(await first(db,
    "SELECT id FROM core_request_log WHERE request_id = 'req-ancient'"), null,
    "maintenance completed before the handler returned");

  // ctx omitted entirely takes the same awaited path.
  await worker.scheduled({ scheduledTime: Date.now() }, env, undefined);
});
