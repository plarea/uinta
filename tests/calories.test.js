// Calories module vs the v1 contracts + acceptance checklist (sections A/B).

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, RITZ } from "./helpers.js";
import { run } from "../src/core/db.js";

test("log_entry + get_today: totals are the logged totals for the quantity (B2)", async () => {
  const { client, tokens } = await setup();
  const r = await client.req("POST", "/api/v1/entries", { token: tokens.a, body: RITZ });
  assert.equal(r.status, 201);
  assert.equal(r.json.idempotent_replay, false);
  assert.equal(r.json.today.nutrition.kcal, 160);
  assert.equal(r.json.today.entry_count, 1);

  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.status, 200);
  assert.deepEqual(today.json.day.nutrition, { kcal: 160, protein_g: 2, carbs_g: 20, fat_g: 9 });
  assert.equal(today.json.entries.length, 1);
  assert.equal(today.json.entries[0].nutrition.kcal, 160); // totals, not per-serving
});

test("totals are derived: deleting an entry recomputes them exactly (A)", async () => {
  const { client, tokens } = await setup();
  const e1 = await client.req("POST", "/api/v1/entries", { token: tokens.a, body: RITZ });
  await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...RITZ, description: "Apple", nutrition: { kcal: 95, protein_g: 0.5, carbs_g: 25, fat_g: 0.3 } },
  });
  const del = await client.req("DELETE", `/api/v1/entries/${e1.json.entry.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.deepEqual(today.json.day.nutrition, { kcal: 95, protein_g: 0.5, carbs_g: 25, fat_g: 0.3 });
  assert.equal(today.json.day.entry_count, 1);
});

test("idempotency: replay returns original with no duplicate; different payload is 409 (A)", async () => {
  const { client, tokens } = await setup();
  const body = { ...RITZ, idempotency_key: "11111111-1111-4111-8111-111111111111" };
  const first = await client.req("POST", "/api/v1/entries", { token: tokens.a, body });
  assert.equal(first.status, 201);
  const replay = await client.req("POST", "/api/v1/entries", { token: tokens.a, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.entry.id, first.json.entry.id);
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.json.day.entry_count, 1);

  const conflict = await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...body, description: "Different food" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");
});

test("targets start null and are never invented (A/B5)", async () => {
  const { client, tokens } = await setup();
  const s = await client.req("GET", "/api/v1/settings", { token: tokens.a });
  assert.deepEqual(s.json.settings, { target_kcal: null, target_protein_g: null, goal: null });
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.json.day.remaining_kcal, null);
});

test("settings shape has no timezone; a timezone argument is refused (A14, #86)", async () => {
  const { client, tokens } = await setup();
  // REST: the field is not advertised on update or on read-back, and
  // passing one is refused as an unknown argument rather than being
  // stored-and-echoed as if it worked.
  const refused = await client.req("PATCH", "/api/v1/settings", {
    token: tokens.a,
    body: { target_kcal: 2100, timezone: "Pacific/Kiritimati" },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error.code, "validation_error");
  assert.match(refused.json.error.message, /unknown argument: timezone/);
  const upd = await client.req("PATCH", "/api/v1/settings", {
    token: tokens.a,
    body: { target_kcal: 2100 },
  });
  assert.equal(upd.status, 200);
  assert.deepEqual(upd.json.settings, { target_kcal: 2100, target_protein_g: null, goal: null });
  const s = await client.req("GET", "/api/v1/settings", { token: tokens.a });
  assert.deepEqual(s.json.settings, { target_kcal: 2100, target_protein_g: null, goal: null });
  // MCP: same shape; a timezone argument is the same -32602 refusal.
  const mcpRefused = await client.mcp(tokens.a, "tools/call", {
    name: "update_target", arguments: { goal: "lose", timezone: "UTC" },
  });
  assert.equal(mcpRefused.json.error.code, -32602);
  assert.match(mcpRefused.json.error.message, /unknown argument: timezone/);
  const mcp = await client.mcpCall(tokens.a, "update_target", { goal: "lose" });
  assert.deepEqual(mcp.settings, { target_kcal: 2100, target_protein_g: null, goal: "lose" });
  // Day boundaries are still Denver's: 2026-11-29T06:30:00Z is the 28th there.
  const { date, ...rest } = RITZ;
  const r = await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...rest, occurred_at: "2026-11-29T06:30:00Z" },
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.entry.date, "2026-11-28");
});

test("timezone: day boundaries follow America/Denver (A)", async () => {
  const { client, tokens } = await setup();
  // 2026-11-29T06:30:00Z is 2026-11-28 23:30 MST.
  const { date, ...rest } = RITZ;
  const r = await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...rest, occurred_at: "2026-11-29T06:30:00Z" },
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.entry.date, "2026-11-28");
  const d28 = await client.req("GET", "/api/v1/today?date=2026-11-28", { token: tokens.a });
  assert.equal(d28.json.day.entry_count, 1);
  const d29 = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(d29.json.day.entry_count, 0);
});

test("soft delete only: row remains with deleted_at set (A)", async () => {
  const { client, tokens, db } = await setup();
  const e = await client.req("POST", "/api/v1/entries", { token: tokens.a, body: RITZ });
  await client.req("DELETE", `/api/v1/entries/${e.json.entry.id}`, { token: tokens.a });
  const row = await db.prepare("SELECT deleted_at FROM cal_entries WHERE id = ?").bind(e.json.entry.id).first();
  assert.ok(row, "row still exists");
  assert.ok(row.deleted_at, "deleted_at is set");
});

test("undo_last removes the last entry; empty undo is 404 nothing_to_undo (B2)", async () => {
  const { client, tokens } = await setup();
  const empty = await client.req("POST", "/api/v1/entries/undo-last", { token: tokens.a });
  assert.equal(empty.status, 404);
  assert.equal(empty.json.error.code, "nothing_to_undo");

  await client.req("POST", "/api/v1/entries", { token: tokens.a, body: RITZ });
  const undone = await client.req("POST", "/api/v1/entries/undo-last", { token: tokens.a });
  assert.equal(undone.status, 200);
  assert.equal(undone.json.today.nutrition.kcal, 0);
  assert.equal(undone.json.today.entry_count, 0);
});

test("delete_entry on unknown or already-deleted id is 404 entry_not_found", async () => {
  const { client, tokens } = await setup();
  const missing = await client.req("DELETE", "/api/v1/entries/does-not-exist", { token: tokens.a });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, "entry_not_found");
  const e = await client.req("POST", "/api/v1/entries", { token: tokens.a, body: RITZ });
  await client.req("DELETE", `/api/v1/entries/${e.json.entry.id}`, { token: tokens.a });
  const again = await client.req("DELETE", `/api/v1/entries/${e.json.entry.id}`, { token: tokens.a });
  assert.equal(again.status, 404);
});

test("log_weight upserts per date and trend_7d_avg_lb is the 7-day mean (B3)", async () => {
  const { client, tokens } = await setup();
  const w1 = await client.req("POST", "/api/v1/weights", { token: tokens.a, body: { date: "2026-11-29", weight_lb: 185.4 } });
  assert.equal(w1.status, 201);
  const w2 = await client.req("POST", "/api/v1/weights", { token: tokens.a, body: { date: "2026-11-29", weight_lb: 184.9 } });
  assert.equal(w2.status, 200);
  const list = await client.req("GET", "/api/v1/weights?from=2026-11-29&to=2026-11-29", { token: tokens.a });
  assert.equal(list.json.weights.length, 1);
  assert.equal(list.json.weights[0].weight_lb, 184.9);

  const s2 = await setup();
  let last;
  for (let i = 0; i < 7; i++) {
    last = await s2.client.req("POST", "/api/v1/weights", {
      token: s2.tokens.a,
      body: { date: `2026-11-${23 + i}`, weight_lb: 180 + i },
    });
  }
  assert.equal(last.json.trend_7d_avg_lb, 183);
});

test("get_range returns every day incl. zero days; bad ranges are 400 (B4)", async () => {
  const { client, tokens } = await setup();
  await client.req("POST", "/api/v1/entries", { token: tokens.a, body: { ...RITZ, date: "2026-11-28" } });
  const r = await client.req("GET", "/api/v1/range?from=2026-11-27&to=2026-11-29", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.equal(r.json.days.length, 3);
  assert.equal(r.json.days[0].entry_count, 0);
  assert.equal(r.json.days[0].nutrition.kcal, 0);
  assert.equal(r.json.days[1].entry_count, 1);
  assert.equal(r.json.entries.length, 1);

  const backwards = await client.req("GET", "/api/v1/range?from=2026-11-29&to=2026-11-27", { token: tokens.a });
  assert.equal(backwards.status, 400);
  const tooLong = await client.req("GET", "/api/v1/range?from=2025-01-01&to=2026-12-31", { token: tokens.a });
  assert.equal(tooLong.status, 400);
});

test("settings round-trip: set, remaining recomputes, null clears, invalid is 400 (B5)", async () => {
  const { client, tokens } = await setup();
  await client.req("POST", "/api/v1/entries", { token: tokens.a, body: RITZ });
  const upd = await client.req("PATCH", "/api/v1/settings", {
    token: tokens.a,
    body: { target_kcal: 2200, target_protein_g: 150, goal: "lose" },
  });
  assert.equal(upd.status, 200);
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.json.day.remaining_kcal, 2200 - 160);

  await client.req("PATCH", "/api/v1/settings", { token: tokens.a, body: { target_kcal: null } });
  const cleared = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(cleared.json.day.remaining_kcal, null);

  const bad = await client.req("PATCH", "/api/v1/settings", { token: tokens.a, body: { target_kcal: -5 } });
  assert.equal(bad.status, 400);
  const badGoal = await client.req("PATCH", "/api/v1/settings", { token: tokens.a, body: { goal: "bulk" } });
  assert.equal(badGoal.status, 400);
});

test("validation errors use the standard error shape (B6)", async () => {
  const { client, tokens } = await setup();
  const bad = await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...RITZ, nutrition: { kcal: -1, protein_g: 0, carbs_g: 0, fat_g: 0 } },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "validation_error");
  assert.equal(typeof bad.json.error.message, "string");
});

test("search_food: cache hit returns candidates and never logs an entry (A/B1)", async () => {
  const throwing = async () => { throw new Error("upstream down"); };
  const { client, tokens, db } = await setup({ foodProviders: [throwing] });
  await run(db,
    `INSERT INTO cal_foods_cache (food_ref, name, name_norm, brand, upc, serving_label, kcal, protein_g, carbs_g, fat_g, source, fetched_at)
     VALUES ('usda:ritz', 'Ritz Original Crackers', 'ritz original crackers', NULL, '044000031114', '5 crackers (16g)', 80, 1, 10, 4.5, 'usda', '2026-11-29T00:00:00Z')`);
  const r = await client.req("GET", "/api/v1/foods/search?upc=044000031114", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.equal(r.json.cached, true);
  assert.equal(r.json.candidates.length, 1);
  assert.deepEqual(r.json.candidates[0].nutrition_per_serving, { kcal: 80, protein_g: 1, carbs_g: 10, fat_g: 4.5 });

  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.json.day.entry_count, 0); // search never logs
});

test("search_food: upstream result is cached before return; second call is a cache hit", async () => {
  let calls = 0;
  const provider = async () => {
    calls++;
    return [{
      food_ref: "usda:apple", name: "Apple, raw", brand: null, upc: null,
      serving_label: "1 medium", nutrition_per_serving: { kcal: 95, protein_g: 0.5, carbs_g: 25, fat_g: 0.3 },
      source: "usda",
    }];
  };
  const { client, tokens } = await setup({ foodProviders: [provider] });
  const first = await client.req("GET", "/api/v1/foods/search?q=apple", { token: tokens.a });
  assert.equal(first.json.cached, false);
  assert.equal(first.json.candidates[0].name, "Apple, raw");
  const second = await client.req("GET", "/api/v1/foods/search?q=apple", { token: tokens.a });
  assert.equal(second.json.cached, true);
  assert.equal(calls, 1);
});

test("search_food edge cases: both/neither q+upc is 400, nonsense is 200 [], upstreams down is 502 (B7)", async () => {
  const empty = async () => [];
  const s1 = await setup({ foodProviders: [empty] });
  const both = await s1.client.req("GET", "/api/v1/foods/search?q=x&upc=123", { token: s1.tokens.a });
  assert.equal(both.status, 400);
  const neither = await s1.client.req("GET", "/api/v1/foods/search", { token: s1.tokens.a });
  assert.equal(neither.status, 400);
  const nonsense = await s1.client.req("GET", "/api/v1/foods/search?q=zzzznonsense", { token: s1.tokens.a });
  assert.equal(nonsense.status, 200);
  assert.deepEqual(nonsense.json.candidates, []);

  const down = async () => { throw new Error("down"); };
  const s2 = await setup({ foodProviders: [down, down] });
  const r = await s2.client.req("GET", "/api/v1/foods/search?q=apple", { token: s2.tokens.a });
  assert.equal(r.status, 502);
  assert.equal(r.json.error.code, "upstream_unavailable");
});

test("search_food: LIKE wildcards in q match literally, not as patterns (L12/#72)", async () => {
  const empty = async () => [];
  const { client, tokens, db } = await setup({ foodProviders: [empty] });
  const seed = (ref, name) => run(db,
    `INSERT INTO cal_foods_cache (food_ref, name, name_norm, brand, upc, serving_label, kcal, protein_g, carbs_g, fat_g, source, fetched_at)
     VALUES (?, ?, ?, NULL, NULL, '1 serving', 100, 1, 10, 2, 'usda', '2026-11-29T00:00:00Z')`,
    ref, name, name.toLowerCase());
  await seed("usda:ritz", "Ritz Original Crackers");
  await seed("usda:juice", "100% Apple Juice");
  await seed("usda:bar", "Energy_bar, Peanut");

  // "%" must find only the name containing a literal %, not every row.
  const pct = await client.req("GET", `/api/v1/foods/search?q=${encodeURIComponent("%")}`, { token: tokens.a });
  assert.equal(pct.status, 200);
  assert.deepEqual(pct.json.candidates.map((c) => c.name), ["100% Apple Juice"]);

  // "_" must find only the name containing a literal _, not every row.
  const under = await client.req("GET", "/api/v1/foods/search?q=_", { token: tokens.a });
  assert.equal(under.status, 200);
  assert.deepEqual(under.json.candidates.map((c) => c.name), ["Energy_bar, Peanut"]);

  // A literal % inside the query text still matches the name containing it.
  const literal = await client.req("GET", `/api/v1/foods/search?q=${encodeURIComponent("100%")}`, { token: tokens.a });
  assert.equal(literal.status, 200);
  assert.deepEqual(literal.json.candidates.map((c) => c.name), ["100% Apple Juice"]);
});

test("log_entry never calls upstream: succeeds with providers down (A)", async () => {
  const down = async () => { throw new Error("down"); };
  const { client, tokens } = await setup({ foodProviders: [down] });
  const r = await client.req("POST", "/api/v1/entries", {
    token: tokens.a,
    body: { ...RITZ, description: "Made-up food xyz", source: "estimate" },
  });
  assert.equal(r.status, 201);
});

test("MCP = REST: tools/call returns the same shapes as REST", async () => {
  const { client, tokens } = await setup();
  const logged = await client.mcpCall(tokens.a, "log_entry", RITZ);
  assert.equal(logged.today.nutrition.kcal, 160);
  assert.equal(logged.entry.description, "Ritz Original Crackers");
  const today = await client.mcpCall(tokens.a, "get_today", { date: "2026-11-29" });
  assert.equal(today.day.entry_count, 1);
  await client.mcpCall(tokens.a, "log_weight", { date: "2026-11-29", weight_lb: 197 });
  const weights = await client.mcpCall(tokens.a, "get_weights", { from: "2026-11-29", to: "2026-11-29" });
  assert.deepEqual(weights.weights, [{ date: "2026-11-29", weight_lb: 197 }]);
  const tools = await client.mcpList(tokens.a);
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["delete_entry", "get_range", "get_settings", "get_today", "get_weights", "log_entry", "log_weight", "search_food", "undo_last", "update_target"],
  );
});
