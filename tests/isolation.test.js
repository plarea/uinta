// Tenant isolation: user B must never see, modify, or delete user A's data.
// These tests are load-bearing (decision brief): never delete them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, RITZ } from "./helpers.js";

async function seedA(client, tokenA) {
  const e = await client.req("POST", "/api/v1/entries", { token: tokenA, body: RITZ });
  assert.equal(e.status, 201);
  await client.req("POST", "/api/v1/weights", { token: tokenA, body: { date: "2026-11-29", weight_lb: 190 } });
  await client.req("PATCH", "/api/v1/settings", { token: tokenA, body: { target_kcal: 2000, goal: "lose" } });
  return e.json.entry;
}

test("isolation: B's today/range/weights are empty while A has data", async () => {
  const { client, tokens } = await setup();
  await seedA(client, tokens.a);

  const bToday = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.b });
  assert.equal(bToday.json.day.entry_count, 0);
  assert.equal(bToday.json.day.nutrition.kcal, 0);
  assert.deepEqual(bToday.json.entries, []);

  const bRange = await client.req("GET", "/api/v1/range?from=2026-11-28&to=2026-11-30", { token: tokens.b });
  assert.deepEqual(bRange.json.entries, []);
  assert.ok(bRange.json.days.every((d) => d.entry_count === 0));

  const bWeights = await client.req("GET", "/api/v1/weights?from=2026-11-01&to=2026-11-30", { token: tokens.b });
  assert.deepEqual(bWeights.json.weights, []);
});

test("isolation: B cannot delete A's entry (404) and A's entry survives", async () => {
  const { client, tokens } = await setup();
  const entry = await seedA(client, tokens.a);
  const del = await client.req("DELETE", `/api/v1/entries/${entry.id}`, { token: tokens.b });
  assert.equal(del.status, 404);
  assert.equal(del.json.error.code, "entry_not_found");

  const aToday = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(aToday.json.day.entry_count, 1);
});

test("isolation: B's undo_last never touches A's entries", async () => {
  const { client, tokens } = await setup();
  await seedA(client, tokens.a);
  // B has nothing of their own: undo is a 404, not a cross-tenant delete.
  const undo = await client.req("POST", "/api/v1/entries/undo-last", { token: tokens.b });
  assert.equal(undo.status, 404);
  assert.equal(undo.json.error.code, "nothing_to_undo");

  // B logs their own entry; undo removes B's, A's stays.
  await client.req("POST", "/api/v1/entries", { token: tokens.b, body: { ...RITZ, description: "B food" } });
  const undo2 = await client.req("POST", "/api/v1/entries/undo-last", { token: tokens.b });
  assert.equal(undo2.status, 200);
  assert.equal(undo2.json.undone.description, "B food");
  const aToday = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(aToday.json.day.entry_count, 1);
});

test("isolation: settings are per-user (A's target does not leak to B)", async () => {
  const { client, tokens } = await setup();
  await seedA(client, tokens.a);
  const bSettings = await client.req("GET", "/api/v1/settings", { token: tokens.b });
  assert.deepEqual(bSettings.json.settings, { target_kcal: null, target_protein_g: null, goal: null, timezone: "America/Denver" });
  const bToday = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.b });
  assert.equal(bToday.json.day.remaining_kcal, null);
});

test("isolation: MCP calls are scoped the same way as REST", async () => {
  const { client, tokens } = await setup();
  const entry = await seedA(client, tokens.a);
  const bToday = await client.mcpCall(tokens.b, "get_today", { date: "2026-11-29" });
  assert.equal(bToday.day.entry_count, 0);
  const bDelete = await client.mcp(tokens.b, "tools/call", { name: "delete_entry", arguments: { entry_id: entry.id } });
  assert.equal(bDelete.json.result.isError, true);
  assert.equal(bDelete.json.result.structuredContent.error.code, "entry_not_found");
  const aToday = await client.mcpCall(tokens.a, "get_today", { date: "2026-11-29" });
  assert.equal(aToday.day.entry_count, 1);
});

test("isolation: idempotency keys are per-user (same key, different users, no clash)", async () => {
  const { client, tokens } = await setup();
  const key = "22222222-2222-4222-8222-222222222222";
  const a = await client.req("POST", "/api/v1/entries", { token: tokens.a, body: { ...RITZ, idempotency_key: key } });
  const b = await client.req("POST", "/api/v1/entries", { token: tokens.b, body: { ...RITZ, idempotency_key: key } });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.json.entry.id, b.json.entry.id);
});
