// Shared test setup: in-memory local DB, migrations applied, three users:
//   A = Tyler (id 1, calories enabled)
//   B = second user (calories enabled)   -> tenant isolation tests
//   C = third user (nothing enabled)     -> disabled-tool tests

import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { setSetting } from "../src/core/observability.js";
import { createApp, registry } from "../src/index.js";
import { resetThrottleState } from "../src/core/throttle.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

// APP_BASE_URL is required since #80 (src/core/config.js: no production
// fallback). Tests default to the production origin, which is what
// they were written against: absolute links on toolbox.txe.app, link
// logging and the test outbox off. A test env may override it.
export const TEST_BASE_URL = "https://toolbox.txe.app";
export function testEnv(env = {}) {
  return { APP_BASE_URL: TEST_BASE_URL, ...env };
}

export async function setup({ foodProviders = [], env: envIn = {}, withSessions = false, now = null } = {}) {
  // The failed-auth counters are isolate-wide module state (core/throttle.js).
  resetThrottleState();
  const env = testEnv(envIn);
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);

  // Fresh databases fail closed since #47 (signups_enabled defaults to
  // false). The shared fixture exercises sign-up flows, so it opts in
  // explicitly; tests of the closed default build their own database.
  await setSetting(db, "signups_enabled", "true");

  const a = await createUser(db, { id: 1, name: "Tyler" });
  const b = await createUser(db, { name: "User B" });
  const c = await createUser(db, { name: "User C" });
  await registry.setEnabled(db, a.id, "calories", true);
  await registry.setEnabled(db, b.id, "calories", true);
  // C: nothing enabled.

  const tokens = {
    a: await issueToken(db, a.id, "test"),
    b: await issueToken(db, b.id, "test"),
    c: await issueToken(db, c.id, "test"),
  };
  // Browser sessions (cookie values) for the session-class routes:
  // token mint/list/revoke, PATCH /api/v1/modules, /api/v1/account*,
  // /api/v1/admin/*. Bearer tokens are data-plane only (issue #39).
  // Opt-in (withSessions) because session rows are visible to tests
  // that count sessions.
  const sessions = withSessions ? {
    a: await sessionCookie(db, a.id),
    b: await sessionCookie(db, b.id),
    c: await sessionCookie(db, c.id),
  } : null;
  const app = createApp({ db, foodProviders, env, now });
  return { db, app, users: { a, b, c }, tokens, sessions, client: makeClient(app) };
}

// A fresh browser session for a user, as the cookie header value.
export async function sessionCookie(db, userId) {
  const { token } = await createSession(db, userId);
  return `tb_session=${token}`;
}

export function makeClient(app) {
  // `token`: bearer credential (data plane). `session`: a cookie value
  // from sessionCookie(); non-GET requests carry X-Toolbox-Page like
  // the real pages do, unless `page: false` (the CSRF test).
  async function req(method, path, { token, session, body, page = true } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (session) {
      headers.cookie = session;
      if (method !== "GET" && page) headers["x-toolbox-page"] = "1";
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.handle(new Request(`http://test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  async function mcp(token, method, params) {
    const r = await req("POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method, params } });
    return r;
  }

  async function mcpCall(token, name, args = {}) {
    const r = await mcp(token, "tools/call", { name, arguments: args });
    return r.json?.result?.structuredContent ?? r.json;
  }

  async function mcpList(token) {
    const r = await mcp(token, "tools/list");
    return r.json?.result?.tools ?? [];
  }

  return { req, mcp, mcpCall, mcpList };
}

export const RITZ = {
  meal: "snack",
  description: "Ritz Original Crackers",
  quantity: 2,
  serving_label: "5 crackers (16g)",
  nutrition: { kcal: 160, protein_g: 2, carbs_g: 20, fat_g: 9 },
  source: "usda",
  upc: "044000031114",
  date: "2026-11-29",
  occurred_at: "2026-11-29T18:00:00Z",
};
