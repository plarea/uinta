// Shared test setup: in-memory local DB, migrations applied, three users:
//   A = Tyler (id 1, calories enabled)
//   B = second user (calories enabled)   -> tenant isolation tests
//   C = third user (nothing enabled)     -> disabled-tool tests

import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { setSetting } from "../src/core/observability.js";
import { createApp, registry } from "../src/index.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

export async function setup({ foodProviders = [], env = {} } = {}) {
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
  const app = createApp({ db, foodProviders, env });
  return { db, app, users: { a, b, c }, tokens, client: makeClient(app) };
}

export function makeClient(app) {
  async function req(method, path, { token, body } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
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
