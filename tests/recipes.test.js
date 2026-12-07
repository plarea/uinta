// Recipes module (issue #166): CRUD, REST/MCP parity, tenant
// isolation, idempotency, soft deletes, validation, and the
// flagged-off rollout: migration 0019 seeds the module:recipes flag
// default OFF, so the module is dark until the owner turns it on.

import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionCookie, setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { all, first, run } from "../src/core/db.js";

const NOW = "2026-12-04T00:00:00.000Z";
const RECIPE_TOOLS = ["create_recipe", "delete_recipe", "get_recipe", "list_recipes", "update_recipe"];

const SOUP = {
  title: "Garden Vegetable Soup",
  source: "family cookbook",
  servings: 6,
  ingredients: ["2 carrots, diced", "1 yellow onion, chopped", "4 cups vegetable broth"],
  instructions: ["Soften the onion and carrots in a large pot.", "Add the broth and simmer 25 minutes."],
  notes: "Freezes well in single portions.",
  nutrition_kcal: 150,
  nutrition_protein_g: 5,
  nutrition_note: "per serving, estimated",
};

// Open the rollout gate for the given users the way the owner's
// /admin flow does: a user target ON on the seeded module:recipes flag.
async function openGate(db, ...userIds) {
  const flag = await first(db, "SELECT id FROM core_flags WHERE key = 'module:recipes'");
  assert.ok(flag, "migration seeded the module:recipes flag");
  for (const userId of userIds) {
    await run(
      db,
      `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
       VALUES (?, 'user', ?, NULL, NULL, 1, ?)`,
      flag.id, userId, NOW,
    );
  }
}

async function setupRecipes() {
  const s = await setup({ withSessions: true });
  await registry.setEnabled(s.db, s.users.a.id, "recipes", true);
  await registry.setEnabled(s.db, s.users.b.id, "recipes", true);
  await openGate(s.db, s.users.a.id, s.users.b.id);
  // C: nothing enabled, no gate target.
  return s;
}

// ---------- the flagged-off rollout ----------

test("rollout: migration seeds module:recipes default OFF; enablement alone surfaces nothing", async () => {
  const { client, db, tokens, users } = await setup();
  const flag = await first(db, "SELECT * FROM core_flags WHERE key = 'module:recipes'");
  assert.ok(flag, "the flag definition exists");
  assert.equal(flag.default_enabled, 0, "and defaults OFF");

  await registry.setEnabled(db, users.a.id, "recipes", true);
  const tools = await client.mcpList(tokens.a);
  assert.ok(!tools.some((t) => RECIPE_TOOLS.includes(t.name)), "no recipe tools while the flag is off");
  const rest = await client.req("GET", "/api/v1/recipes", { token: tokens.a });
  assert.equal(rest.status, 404);
  assert.equal(rest.json.error.code, "tool_not_enabled");
  const mods = await client.req("GET", "/api/v1/modules", { token: tokens.a });
  assert.equal(mods.json.modules.find((m) => m.key === "recipes").enabled, false);
  // The catalogue reports the gate itself: recipes is not available
  // to this user while the flag is off, so the /tools page renders
  // its switch inert instead of offering a toggle that only errors.
  assert.equal(mods.json.modules.find((m) => m.key === "recipes").available, false);
  // Other modules are untouched by the new flag's existence.
  assert.equal(mods.json.modules.find((m) => m.key === "calories").enabled, true);
  assert.equal(mods.json.modules.find((m) => m.key === "calories").available, true);
});

test("rollout: PATCH enabling recipes while the flag is off is refused and stores no row", async () => {
  const { client, db, users } = await setup();
  const session = await sessionCookie(db, users.a.id);
  // Flag off: the enable is refused outright (400 module_not_available)
  // rather than stored-and-masked. A stored enabled row could never be
  // cleared from the page (an unchecked box only ever sends
  // enabled: true) and would silently activate when the flag flips.
  const refused = await client.req("PATCH", "/api/v1/modules", {
    session, body: { key: "recipes", enabled: true },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error.code, "module_not_available");
  const rows = await all(
    db, "SELECT enabled FROM core_user_tools WHERE user_id = ? AND tool_key = 'recipes'", users.a.id,
  );
  assert.deepEqual(rows, [], "no enablement row was stored");
  // Disabling stays allowed with the flag off, so a stale row written
  // before the refusal existed can still be cleared.
  await run(
    db, "INSERT INTO core_user_tools (user_id, tool_key, enabled) VALUES (?, 'recipes', 1)", users.a.id,
  );
  const off = await client.req("PATCH", "/api/v1/modules", {
    session, body: { key: "recipes", enabled: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.module.enabled, false);
  const cleared = await first(
    db, "SELECT enabled FROM core_user_tools WHERE user_id = ? AND tool_key = 'recipes'", users.a.id,
  );
  assert.equal(cleared.enabled, 0, "the stale row was cleared");
  // Once the gate opens for this user, the same enable succeeds and
  // the PATCH reports the effective state: true.
  await openGate(db, users.a.id);
  const patched = await client.req("PATCH", "/api/v1/modules", {
    session, body: { key: "recipes", enabled: true },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.module.enabled, true);
  assert.equal(patched.json.module.available, true);
  const mods = await client.req("GET", "/api/v1/modules", { session });
  assert.equal(mods.json.modules.find((m) => m.key === "recipes").available, true);
  assert.equal(mods.json.modules.find((m) => m.key === "recipes").enabled, true);
});

test("rollout: MCP initialize names recipes only once the gate is open for the user", async () => {
  const { client, db, tokens, users } = await setup();
  const before = await client.mcp(tokens.a, "initialize", { protocolVersion: "2025-03-26" });
  const beforeText = before.json.result.instructions;
  assert.ok(beforeText.includes("maintenance"), "ungated modules are still named");
  assert.ok(!beforeText.includes("recipes"), "the dark module is not named");
  await openGate(db, users.a.id);
  const after = await client.mcp(tokens.a, "initialize", { protocolVersion: "2025-03-26" });
  assert.ok(after.json.result.instructions.includes("recipes"), "named once the gate opens for this user");
});

test("rollout: owner user-target ON (admin API) opens the module for that user only", async () => {
  const { client, db, tokens, users } = await setup();
  const admin = await createUser(db, { name: "Admin", email: "admin@example.com" });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", admin.id);
  const adminSession = await sessionCookie(db, admin.id);
  const flag = await first(db, "SELECT id FROM core_flags WHERE key = 'module:recipes'");

  await registry.setEnabled(db, users.a.id, "recipes", true);
  await registry.setEnabled(db, users.b.id, "recipes", true);
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: adminSession, body: { target_type: "user", user_id: users.a.id, enabled: true },
  });

  const toolsA = await client.mcpList(tokens.a);
  assert.deepEqual(toolsA.map((t) => t.name).filter((n) => RECIPE_TOOLS.includes(n)).sort(), RECIPE_TOOLS);
  const restA = await client.req("GET", "/api/v1/recipes", { token: tokens.a });
  assert.equal(restA.status, 200);

  const toolsB = await client.mcpList(tokens.b);
  assert.ok(!toolsB.some((t) => RECIPE_TOOLS.includes(t.name)), "B stays gated off");
  const restB = await client.req("GET", "/api/v1/recipes", { token: tokens.b });
  assert.equal(restB.status, 404);
});

// ---------- CRUD, REST + MCP parity ----------

test("create/get/list/update/delete happy path (REST), full shape round-trips", async () => {
  const { client, tokens } = await setupRecipes();
  const created = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: SOUP });
  assert.equal(created.status, 201);
  const r = created.json.recipe;
  assert.equal(r.title, SOUP.title);
  assert.equal(r.source, SOUP.source);
  assert.equal(r.source_url, null);
  assert.equal(r.servings, 6);
  assert.equal(r.yield_note, null);
  assert.deepEqual(r.ingredients, SOUP.ingredients);
  assert.deepEqual(r.instructions, SOUP.instructions);
  assert.equal(r.notes, SOUP.notes);
  assert.equal(r.nutrition_kcal, 150);
  assert.equal(r.nutrition_protein_g, 5);
  assert.equal(r.nutrition_carbs_g, null);
  assert.equal(r.nutrition_fat_g, null);
  assert.equal(r.nutrition_note, SOUP.nutrition_note);
  assert.equal(r.deleted_at, null);
  assert.equal(created.json.idempotent_replay, false);

  const got = await client.req("GET", `/api/v1/recipes/${r.id}`, { token: tokens.a });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.recipe, r);

  const updated = await client.req("PATCH", `/api/v1/recipes/${r.id}`, {
    token: tokens.a, body: { servings: null, yield_note: "one big pot", nutrition_carbs_g: 28.5 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.recipe.servings, null);
  assert.equal(updated.json.recipe.yield_note, "one big pot");
  assert.equal(updated.json.recipe.nutrition_carbs_g, 28.5);
  assert.equal(updated.json.recipe.title, SOUP.title, "untouched fields survive a partial update");

  const del = await client.req("DELETE", `/api/v1/recipes/${r.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.ok(del.json.deleted.deleted_at);
  const after = await client.req("GET", `/api/v1/recipes/${r.id}`, { token: tokens.a });
  assert.equal(after.status, 404, "soft-deleted recipes stop appearing in reads");
  const list = await client.req("GET", "/api/v1/recipes", { token: tokens.a });
  assert.deepEqual(list.json.recipes, []);
});

test("minimal create: only a title; lists default empty, the rest null", async () => {
  const { client, tokens } = await setupRecipes();
  const created = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: { title: "Red Sauce" } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.recipe.ingredients, []);
  assert.deepEqual(created.json.recipe.instructions, []);
  assert.equal(created.json.recipe.servings, null);
});

test("MCP parity: the same operations through tools/call", async () => {
  const { client, tokens } = await setupRecipes();
  const created = await client.mcpCall(tokens.a, "create_recipe", SOUP);
  assert.equal(created.recipe.title, SOUP.title);
  const got = await client.mcpCall(tokens.a, "get_recipe", { id: created.recipe.id });
  assert.deepEqual(got.recipe, created.recipe);
  const listed = await client.mcpCall(tokens.a, "list_recipes", {});
  assert.deepEqual(listed.recipes.map((x) => x.id), [created.recipe.id]);
  const updated = await client.mcpCall(tokens.a, "update_recipe", { id: created.recipe.id, title: "Taco Soup" });
  assert.equal(updated.recipe.title, "Taco Soup");
  const del = await client.mcpCall(tokens.a, "delete_recipe", { id: created.recipe.id });
  assert.ok(del.deleted.deleted_at);
});

test("list: title search q is case-insensitive and substring-based; pagination pages", async () => {
  const { client, tokens } = await setupRecipes();
  for (const title of ["Taco Soup", "Tomato Soup", "Red Sauce", "100% Beef Stew"]) {
    const r = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: { title } });
    assert.equal(r.status, 201);
  }
  const soups = await client.req("GET", "/api/v1/recipes?q=soup", { token: tokens.a });
  assert.deepEqual(soups.json.recipes.map((r) => r.title), ["Taco Soup", "Tomato Soup"]);
  const pct = await client.req("GET", "/api/v1/recipes?q=" + encodeURIComponent("100%"), { token: tokens.a });
  assert.deepEqual(pct.json.recipes.map((r) => r.title), ["100% Beef Stew"], "% in q is literal, not a wildcard");

  const page1 = await client.req("GET", "/api/v1/recipes?limit=2", { token: tokens.a });
  assert.equal(page1.json.recipes.length, 2);
  assert.ok(page1.json.next_cursor);
  const page2 = await client.req("GET", `/api/v1/recipes?limit=2&cursor=${page1.json.next_cursor}`, { token: tokens.a });
  assert.equal(page2.json.recipes.length, 2);
  assert.notEqual(page2.json.recipes[0].id, page1.json.recipes[0].id);

  // Non-ASCII titles: an exact-case query must find them. (LIKE folds
  // ASCII case only, so the pattern must not be lowercased first —
  // %éclairs% would never match the stored É.)
  const ecl = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: { title: "Éclairs" } });
  assert.equal(ecl.status, 201);
  const found = await client.req("GET", "/api/v1/recipes?q=" + encodeURIComponent("Éclairs"), { token: tokens.a });
  assert.deepEqual(found.json.recipes.map((r) => r.title), ["Éclairs"]);
});

test("update: null lists clear to [], and a new array replaces the old list (both surfaces)", async () => {
  const { client, tokens } = await setupRecipes();
  const created = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: SOUP });
  const id = created.json.recipe.id;

  const clearedIng = await client.req("PATCH", `/api/v1/recipes/${id}`, {
    token: tokens.a, body: { ingredients: null },
  });
  assert.equal(clearedIng.status, 200);
  assert.deepEqual(clearedIng.json.recipe.ingredients, [], "null ingredients clears to an empty list");
  assert.deepEqual(clearedIng.json.recipe.instructions, SOUP.instructions, "the other list is untouched");

  const clearedIns = await client.mcpCall(tokens.a, "update_recipe", { id, instructions: null });
  assert.deepEqual(clearedIns.recipe.instructions, [], "MCP: null instructions clears to an empty list");

  const replaced = await client.req("PATCH", `/api/v1/recipes/${id}`, {
    token: tokens.a, body: { ingredients: ["1 can tomatoes"] },
  });
  assert.deepEqual(replaced.json.recipe.ingredients, ["1 can tomatoes"], "a new array replaces the old list");
  const got = await client.req("GET", `/api/v1/recipes/${id}`, { token: tokens.a });
  assert.deepEqual(got.json.recipe.ingredients, ["1 can tomatoes"], "the replacement is what reads return");
  assert.deepEqual(got.json.recipe.instructions, []);
});

test("update validation: bad updates are 400 on REST and -32602 on MCP, identically", async () => {
  const { client, tokens } = await setupRecipes();
  const created = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: SOUP });
  const id = created.json.recipe.id;
  const badBodies = [
    [{ title: null }, "null title"],
    [{ ingredients: [1] }, "non-string ingredient item"],
    [{ bogus_field: 1 }, "unknown field"],
  ];
  for (const [body, why] of badBodies) {
    const rest = await client.req("PATCH", `/api/v1/recipes/${id}`, { token: tokens.a, body });
    assert.equal(rest.status, 400, `REST: ${why}`);
    assert.equal(rest.json.error.code, "validation_error", `REST: ${why}`);
    const mcp = await client.mcp(tokens.a, "tools/call", { name: "update_recipe", arguments: { id, ...body } });
    assert.equal(mcp.json.error.code, -32602, `MCP: ${why}`);
  }
  const got = await client.req("GET", `/api/v1/recipes/${id}`, { token: tokens.a });
  assert.equal(got.json.recipe.title, SOUP.title, "no rejected update wrote anything");
  assert.deepEqual(got.json.recipe.ingredients, SOUP.ingredients);
});

// ---------- tenant isolation ----------

test("tenant isolation: B cannot read, update, delete, or list A's recipe", async () => {
  const { client, tokens } = await setupRecipes();
  const created = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: SOUP });
  const id = created.json.recipe.id;

  for (const [method, path, body] of [
    ["GET", `/api/v1/recipes/${id}`, undefined],
    ["PATCH", `/api/v1/recipes/${id}`, { title: "Hijacked" }],
    ["DELETE", `/api/v1/recipes/${id}`, undefined],
  ]) {
    const r = await client.req(method, path, { token: tokens.b, body });
    assert.equal(r.status, 404, `${method} as B`);
    assert.equal(r.json.error.code, "recipe_not_found");
  }
  const viaMcp = await client.mcp(tokens.b, "tools/call", { name: "get_recipe", arguments: { id } });
  assert.equal(viaMcp.json.result.isError, true, "MCP cross-tenant read errors, never returns the recipe");
  assert.equal(viaMcp.json.result.structuredContent.error.code, "recipe_not_found");
  const listB = await client.req("GET", "/api/v1/recipes", { token: tokens.b });
  assert.deepEqual(listB.json.recipes, []);

  const stillThere = await client.req("GET", `/api/v1/recipes/${id}`, { token: tokens.a });
  assert.equal(stillThere.status, 200);
  assert.equal(stillThere.json.recipe.title, SOUP.title, "B's attempts changed nothing");
});

test("disabled module: C has no recipe tools and REST 404s tool_not_enabled", async () => {
  const { client, tokens } = await setupRecipes();
  const tools = await client.mcpList(tokens.c);
  assert.ok(!tools.some((t) => RECIPE_TOOLS.includes(t.name)));
  const rest = await client.req("GET", "/api/v1/recipes", { token: tokens.c });
  assert.equal(rest.status, 404);
  assert.equal(rest.json.error.code, "tool_not_enabled");
  const call = await client.mcp(tokens.c, "tools/call", { name: "list_recipes", arguments: {} });
  assert.equal(call.json.error.code, -32602);
});

// ---------- idempotency ----------

test("idempotent create: same key + payload replays; different payload is a 409", async () => {
  const { client, db, tokens, users } = await setupRecipes();
  const body = { ...SOUP, idempotency_key: "recipes-test-1" };
  const firstTry = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body });
  assert.equal(firstTry.status, 201);
  const replay = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.recipe.id, firstTry.json.recipe.id);
  const rows = await all(db, "SELECT id FROM recipe_recipes WHERE user_id = ?", users.a.id);
  assert.equal(rows.length, 1, "the replay created no duplicate");

  const conflict = await client.req("POST", "/api/v1/recipes", {
    token: tokens.a, body: { ...body, title: "A Different Soup" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");
});

// ---------- validation (kernel parity, both surfaces) ----------

test("validation: bad creates are 400 on REST and -32602 on MCP, identically", async () => {
  const { client, tokens } = await setupRecipes();
  const badBodies = [
    [{}, "title is required"],
    [{ title: "  " }, "title must be non-empty"],
    [{ title: "X", servings: 0 }, "servings below minimum"],
    [{ title: "X", servings: 2.5 }, "servings not an integer"],
    [{ title: "X", ingredients: "not-an-array" }, "ingredients not an array"],
    [{ title: "X", ingredients: [42] }, "ingredient item not a string"],
    [{ title: "X", ingredients: [""] }, "blank ingredient item"],
    [{ title: "X", instructions: ["   "] }, "whitespace-only instruction item"],
    [{ title: "X", ingredients: Array(201).fill("a") }, "too many ingredients"],
    [{ title: "X", nutrition_protein_g: 1.25 }, "protein not 1dp"],
    [{ title: "X", nutrition_kcal: -1 }, "negative kcal"],
    [{ title: "X", bogus_field: 1 }, "unknown argument"],
  ];
  for (const [body, why] of badBodies) {
    const rest = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body });
    assert.equal(rest.status, 400, `REST: ${why}`);
    assert.equal(rest.json.error.code, "validation_error", `REST: ${why}`);
    const mcp = await client.mcp(tokens.a, "tools/call", { name: "create_recipe", arguments: body });
    assert.equal(mcp.json.error.code, -32602, `MCP: ${why}`);
  }
  const list = await client.req("GET", "/api/v1/recipes", { token: tokens.a });
  assert.deepEqual(list.json.recipes, [], "no invalid create wrote a row");
});

// ---------- account deletion cascade ----------

test("account deletion removes the user's recipes and idempotency rows", async () => {
  const { client, db, tokens } = await setupRecipes();
  const dana = await createUser(db, { name: "Dana", email: "dana@example.com" });
  await registry.setEnabled(db, dana.id, "recipes", true);
  await openGate(db, dana.id);
  const danaToken = await issueToken(db, dana.id, "test");
  const created = await client.req("POST", "/api/v1/recipes", {
    token: danaToken, body: { ...SOUP, idempotency_key: "dana-1" },
  });
  assert.equal(created.status, 201);
  // User A's recipe exists BEFORE the deletion, so the survival check
  // below is not vacuous.
  const keep = await client.req("POST", "/api/v1/recipes", { token: tokens.a, body: { title: "Keeper" } });
  assert.equal(keep.status, 201);

  const del = await client.req("DELETE", "/api/v1/account", { session: await sessionCookie(db, dana.id) });
  assert.equal(del.status, 200);
  assert.deepEqual(await all(db, "SELECT id FROM recipe_recipes WHERE user_id = ?", dana.id), []);
  assert.deepEqual(await all(db, "SELECT idem_key FROM recipe_idempotency WHERE user_id = ?", dana.id), []);
  // Another user's recipes are not Dana's data and survive.
  const stillThere = await client.req("GET", `/api/v1/recipes/${keep.json.recipe.id}`, { token: tokens.a });
  assert.equal(stillThere.status, 200, "A's pre-existing recipe is still readable after Dana's deletion");
  assert.equal(stillThere.json.recipe.title, "Keeper");
});
