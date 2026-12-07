// @ts-nocheck — issue #63: module handlers receive untyped arg objects; JSDoc annotation of the module seam is the held-cleanup ratchet.
// Recipes module: store, find, and reuse recipes with per-serving
// nutrition (uinta issue #166).
// Follows the tasks/maintenance patterns exactly: every query scoped
// by user_id with cross-tenant access returning 404, soft deletes via
// deleted_at, the shared idempotency convention on creates, and
// REST/MCP parity over one set of operations. Ingredients and
// instructions are JSON arrays of strings in TEXT columns.

import { all, first, run } from "../../core/db.js";
import { notFound } from "../../core/errors.js";
import { createIdempotency } from "../../core/idempotency.js";
import { validateArgs } from "../../core/validate.js";
import { PAGE_SCHEMA_PROPS, pageParams, nextCursor } from "../../core/pagination.js";

// Argument validation lives in the shared kernel (core/validate.js,
// #82): MCP calls are checked against the schemas below in app.js,
// and the REST wrappers at the bottom run the same schemas over the
// arguments they build. Handlers therefore receive arguments that are
// already type/length checked and only apply defaults and semantic
// rules. A null ingredients/instructions normalizes to an empty list.

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

// ---------- row shaping ----------

function recipeFromRow(r) {
  return {
    id: r.id,
    title: r.title,
    source: r.source,
    source_url: r.source_url,
    servings: r.servings,
    yield_note: r.yield_note,
    ingredients: JSON.parse(r.ingredients),
    instructions: JSON.parse(r.instructions),
    notes: r.notes,
    nutrition_kcal: r.nutrition_kcal,
    nutrition_protein_g: r.nutrition_protein_g,
    nutrition_carbs_g: r.nutrition_carbs_g,
    nutrition_fat_g: r.nutrition_fat_g,
    nutrition_note: r.nutrition_note,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

async function getRecipeRow(db, userId, recipeId) {
  const row = await first(
    db,
    "SELECT * FROM recipe_recipes WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    recipeId, userId,
  );
  // Another user's recipe is indistinguishable from a missing one: 404.
  if (!row) throw notFound("recipe_not_found", "recipe not found");
  return row;
}

// LIKE-escape for the title search (same convention as calories, #72).
function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// ---------- idempotency (shared helper, A7 #77) ----------

const idempotency = createIdempotency("recipe_idempotency");

// ---------- operations (shared by REST and MCP) ----------

async function createRecipe(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_recipe", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const now = new Date().toISOString();
  const recipe = {
    id: crypto.randomUUID(),
    title: args.title,
    source: args.source ?? null,
    source_url: args.source_url ?? null,
    servings: args.servings ?? null,
    yield_note: args.yield_note ?? null,
    ingredients: args.ingredients ?? [],
    instructions: args.instructions ?? [],
    notes: args.notes ?? null,
    nutrition_kcal: args.nutrition_kcal ?? null,
    nutrition_protein_g: args.nutrition_protein_g ?? null,
    nutrition_carbs_g: args.nutrition_carbs_g ?? null,
    nutrition_fat_g: args.nutrition_fat_g ?? null,
    nutrition_note: args.nutrition_note ?? null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { recipe, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO recipe_recipes (id, user_id, title, source, source_url, servings, yield_note,
         ingredients, instructions, notes, nutrition_kcal, nutrition_protein_g, nutrition_carbs_g,
         nutrition_fat_g, nutrition_note, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(recipe.id, user.id, recipe.title, recipe.source, recipe.source_url, recipe.servings,
      recipe.yield_note, JSON.stringify(recipe.ingredients), JSON.stringify(recipe.instructions),
      recipe.notes, recipe.nutrition_kcal, recipe.nutrition_protein_g, recipe.nutrition_carbs_g,
      recipe.nutrition_fat_g, recipe.nutrition_note, recipe.created_at, recipe.updated_at),
    idempotency.statement(db, user.id, "create_recipe", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function getRecipe(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getRecipeRow(db, user.id, args.id);
  return { status: 200, body: { recipe: recipeFromRow(row) } };
}

async function listRecipes(ctx, args = {}) {
  const { db, user } = ctx;
  const clauses = ["user_id = ?", "deleted_at IS NULL"];
  const binds = [user.id];
  if (typeof args.q === "string" && args.q.trim() !== "") {
    // No case normalization of q: SQLite LIKE folds ASCII case itself,
    // and lowercasing the pattern would break exact-case matches on
    // non-ASCII capitals (É, Ñ, ...) against the raw title column.
    clauses.push("title LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(args.q.trim())}%`);
  }
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM recipe_recipes WHERE ${clauses.join(" AND ")}
      ORDER BY title COLLATE NOCASE ASC, created_at ASC, rowid ASC
      LIMIT ? OFFSET ?`,
    ...binds, page.limit, page.offset,
  );
  return { status: 200, body: { recipes: rows.map(recipeFromRow), next_cursor: nextCursor(rows.length, page) } };
}

async function updateRecipe(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getRecipeRow(db, user.id, args.id);

  const next = {
    title: row.title,
    source: row.source,
    source_url: row.source_url,
    servings: row.servings,
    yield_note: row.yield_note,
    ingredients: JSON.parse(row.ingredients),
    instructions: JSON.parse(row.instructions),
    notes: row.notes,
    nutrition_kcal: row.nutrition_kcal,
    nutrition_protein_g: row.nutrition_protein_g,
    nutrition_carbs_g: row.nutrition_carbs_g,
    nutrition_fat_g: row.nutrition_fat_g,
    nutrition_note: row.nutrition_note,
  };
  for (const k of Object.keys(next)) {
    if (has(args, k)) next[k] = args[k];
  }
  // A null list clears to empty, the same normalization create applies.
  next.ingredients = next.ingredients ?? [];
  next.instructions = next.instructions ?? [];

  const now = new Date().toISOString();
  await run(
    db,
    `UPDATE recipe_recipes SET title = ?, source = ?, source_url = ?, servings = ?, yield_note = ?,
       ingredients = ?, instructions = ?, notes = ?, nutrition_kcal = ?, nutrition_protein_g = ?,
       nutrition_carbs_g = ?, nutrition_fat_g = ?, nutrition_note = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    next.title, next.source, next.source_url, next.servings, next.yield_note,
    JSON.stringify(next.ingredients), JSON.stringify(next.instructions), next.notes,
    next.nutrition_kcal, next.nutrition_protein_g, next.nutrition_carbs_g, next.nutrition_fat_g,
    next.nutrition_note, now, row.id, user.id,
  );
  return { status: 200, body: { recipe: recipeFromRow({ ...row, ...next, ingredients: JSON.stringify(next.ingredients), instructions: JSON.stringify(next.instructions), updated_at: now }) } };
}

async function deleteRecipe(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getRecipeRow(db, user.id, args.id);
  const now = new Date().toISOString();
  await run(db, "UPDATE recipe_recipes SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    now, now, row.id, user.id);
  return { status: 200, body: { deleted: recipeFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

// ---------- MCP tool definitions (terse on purpose: token-minimal) ----------

const STRING_LIST = (maxItem) => ({
  type: ["array", "null"],
  maxItems: 200,
  items: { type: "string", minLength: 1, maxLength: maxItem },
});

// The fields create and update share; update adds only the id.
const RECIPE_FIELDS = {
  title: { type: "string", minLength: 1, maxLength: 200 },
  source: { type: ["string", "null"], maxLength: 500 },
  source_url: { type: ["string", "null"], maxLength: 2000 },
  servings: { type: ["integer", "null"], minimum: 1, maximum: 1000 },
  yield_note: { type: ["string", "null"], maxLength: 500 },
  ingredients: STRING_LIST(500),
  instructions: STRING_LIST(2000),
  notes: { type: ["string", "null"], maxLength: 5000 },
  nutrition_kcal: { type: ["integer", "null"], minimum: 0, maximum: 100000 },
  nutrition_protein_g: { type: ["number", "null"], minimum: 0, maximum: 10000, multipleOf: 0.1 },
  nutrition_carbs_g: { type: ["number", "null"], minimum: 0, maximum: 10000, multipleOf: 0.1 },
  nutrition_fat_g: { type: ["number", "null"], minimum: 0, maximum: 10000, multipleOf: 0.1 },
  nutrition_note: { type: ["string", "null"], maxLength: 500 },
};

const TOOLS = [
  {
    def: {
      name: "create_recipe",
      description: "Create a recipe. ingredients/instructions are arrays of strings; nutrition_* are per-serving.",
      inputSchema: {
        type: "object",
        properties: { idempotency_key: { type: "string", maxLength: 128 }, ...RECIPE_FIELDS },
        required: ["title"],
      },
    },
    handler: createRecipe,
  },
  {
    def: { name: "get_recipe", description: "Get one recipe by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: getRecipe,
  },
  {
    def: {
      name: "list_recipes",
      description: "List recipes by title (paginated: limit/cursor, see next_cursor). Optional q filters by title text.",
      inputSchema: { type: "object", properties: { q: { type: "string", maxLength: 200 }, ...PAGE_SCHEMA_PROPS } },
    },
    handler: listRecipes,
  },
  {
    def: {
      name: "update_recipe",
      description: "Partially update a recipe. Null clears a field; null ingredients/instructions clears to an empty list.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", maxLength: 128 }, ...RECIPE_FIELDS },
        required: ["id"],
      },
    },
    handler: updateRecipe,
  },
  {
    def: { name: "delete_recipe", description: "Soft-delete a recipe by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: deleteRecipe,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

// Every wrapper validates the arguments it builds against the same
// schema the MCP surface enforces (#82), so REST and MCP reject
// identically.
const S = (name) => TOOLS.find((t) => t.def.name === name).def.inputSchema;

// List endpoints take limit/cursor as query parameters; limit is
// coerced with Number(...) and the kernel then applies the same
// integer rule an MCP caller faces (the calories search precedent).
const pageQuery = (url) => ({
  limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
  cursor: url.searchParams.get("cursor") ?? undefined,
});

const ROUTES = [
  {
    method: "GET", pattern: /^\/api\/v1\/recipes$/,
    run: (ctx, m, body, url) => listRecipes(ctx, validateArgs(S("list_recipes"), {
      q: url.searchParams.get("q") ?? undefined,
      ...pageQuery(url),
    })),
  },
  { method: "POST", pattern: /^\/api\/v1\/recipes$/, run: (ctx, m, body) => createRecipe(ctx, validateArgs(S("create_recipe"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/recipes\/([^/]+)$/, run: (ctx, m) => getRecipe(ctx, validateArgs(S("get_recipe"), { id: decodeURIComponent(m[1]) })) },
  { method: "PATCH", pattern: /^\/api\/v1\/recipes\/([^/]+)$/, run: (ctx, m, body) => updateRecipe(ctx, validateArgs(S("update_recipe"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/recipes\/([^/]+)$/, run: (ctx, m) => deleteRecipe(ctx, validateArgs(S("delete_recipe"), { id: decodeURIComponent(m[1]) })) },
];

export const recipesModule = {
  key: "recipes",
  name: "Recipes",
  description: "Store, find, and reuse recipes with per-serving nutrition.",
  implemented: true,
  // User-data tables this module owns (A5, #58). No foreign keys
  // between them; both reference core_users only.
  userTables: ["recipe_recipes", "recipe_idempotency"],
  mcpTools: TOOLS,
  routes: ROUTES,
};
