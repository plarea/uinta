// @ts-nocheck — issue #63: module handlers receive untyped arg objects; JSDoc annotation of the module seam is the held-cleanup ratchet.
// Calories module: spec-driven port of the calorie service v1 contracts
// (~/workspace/proactivity/calorie-service-v1-api-contracts.md).
// Differences from v1 are only the Toolbox tenancy changes: every query is
// scoped by user_id, and settings/weights/entries are per-user. The shared
// foods_cache stays global (public nutrition data, no user data in it).

import { all, first, run } from "../../core/db.js";
import { badRequest, notFound, HttpError } from "../../core/errors.js";
import { addDays, daysBetween, denverDate } from "../../core/time.js";
import { validateArgs } from "../../core/validate.js";
import { createIdempotency } from "../../core/idempotency.js";

const MEALS = ["breakfast", "lunch", "dinner", "snack"];
const SOURCES = ["usda", "openfoodfacts", "estimate", "manual", "cache"];
const GOALS = ["lose", "maintain", "gain"];

// Argument validation lives in the shared kernel (core/validate.js,
// #82): MCP calls are checked against the schemas below in app.js,
// and the REST wrappers at the bottom run the same schemas over the
// arguments they build. Handlers only keep cross-field and stateful
// rules (range order/span, exactly-one-of q/upc, occurred_at parsing).

function round1(v) {
  return Math.round(v * 10) / 10;
}

// ---------- row shaping ----------

function entryFromRow(r) {
  return {
    id: r.id,
    date: r.date,
    occurred_at: r.occurred_at,
    meal: r.meal,
    description: r.description,
    quantity: r.quantity,
    serving_label: r.serving_label,
    nutrition: { kcal: r.kcal, protein_g: r.protein_g, carbs_g: r.carbs_g, fat_g: r.fat_g },
    source: r.source,
    upc: r.upc,
    food_ref: r.food_ref,
    note: r.note,
    created_at: r.created_at,
    deleted_at: r.deleted_at,
  };
}

async function getSettingsRow(db, userId) {
  const row = await first(db, "SELECT * FROM cal_settings WHERE user_id = ?", userId);
  if (row) return row;
  // Settings start null; the server never invents a target.
  return { user_id: userId, target_kcal: null, target_protein_g: null, goal: null, timezone: "America/Denver" };
}

// The public settings shape. cal_settings.timezone is deliberately NOT
// part of it (A14, #86): the column exists (migration 0002) and is still
// written by the update upsert, but no day boundary reads it — every
// boundary is America/Denver (core/time.js). Advertising a per-user
// timezone that has no effect would mislead callers; the field returns
// to the shape only when multi-timezone support is real.
function settingsShape(row) {
  return {
    target_kcal: row.target_kcal,
    target_protein_g: row.target_protein_g,
    goal: row.goal,
  };
}

// Totals are ALWAYS derived from non-deleted entries. Never stored.
async function dayAggregateRow(db, userId, date) {
  return first(
    db,
    `SELECT COALESCE(SUM(kcal),0) AS kcal, COALESCE(SUM(protein_g),0) AS protein_g,
            COALESCE(SUM(carbs_g),0) AS carbs_g, COALESCE(SUM(fat_g),0) AS fat_g,
            COUNT(*) AS entry_count
       FROM cal_entries WHERE user_id = ? AND date = ? AND deleted_at IS NULL`,
    userId, date,
  );
}

function shapeDayTotals(row, settings, date) {
  const kcal = row.kcal;
  return {
    date,
    nutrition: {
      kcal,
      protein_g: round1(row.protein_g),
      carbs_g: round1(row.carbs_g),
      fat_g: round1(row.fat_g),
    },
    entry_count: row.entry_count,
    target_kcal: settings.target_kcal,
    remaining_kcal: settings.target_kcal === null ? null : settings.target_kcal - kcal,
    target_protein_g: settings.target_protein_g,
  };
}

async function dayTotals(db, userId, date) {
  const row = await dayAggregateRow(db, userId, date);
  const settings = await getSettingsRow(db, userId);
  return shapeDayTotals(row, settings, date);
}

async function entriesForDate(db, userId, date) {
  const rows = await all(
    db,
    `SELECT * FROM cal_entries WHERE user_id = ? AND date = ? AND deleted_at IS NULL
      ORDER BY occurred_at ASC, created_at ASC`,
    userId, date,
  );
  return rows.map(entryFromRow);
}

// Cross-field range rules only; the kernel has already established
// that from/to are real YYYY-MM-DD dates.
function validateRange(from, to) {
  if (from > to) throw badRequest("from must be <= to");
  if (daysBetween(from, to) > 365) throw badRequest("range span must be <= 366 days");
}

// ---------- idempotency (shared helper, A7 #77) ----------

const idempotency = createIdempotency("cal_idempotency");

// ---------- operations (shared by REST and MCP) ----------

async function logEntry(ctx, args) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "log_entry", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const nut = args.nutrition;

  // occurred_at is a timestamp, not a schema-expressible date: it is
  // parsed (and normalized) here.
  let occurredAt = args.occurred_at ?? new Date().toISOString();
  if (Number.isNaN(new Date(occurredAt).getTime())) throw badRequest("occurred_at must be RFC 3339");
  occurredAt = new Date(occurredAt).toISOString();

  let date = args.date;
  if (date === undefined) date = denverDate(new Date(occurredAt));

  const now = new Date().toISOString();
  const entry = {
    id: crypto.randomUUID(),
    date,
    occurred_at: occurredAt,
    meal: args.meal,
    description: args.description,
    quantity: args.quantity,
    serving_label: args.serving_label,
    nutrition: nut,
    source: args.source,
    upc: args.upc ?? null,
    food_ref: args.food_ref ?? null,
    note: args.note ?? null,
    created_at: now,
    deleted_at: null,
  };
  // The response's `today` must include the new entry, and the entry
  // plus its idempotency record commit in ONE batch (A6, #59) — so
  // the totals are shaped from the pre-insert aggregate plus this
  // entry's own contribution, which is exactly what dayTotals would
  // derive after the insert (same shaping function).
  const aggregate = await dayAggregateRow(db, user.id, date);
  const settings = await getSettingsRow(db, user.id);
  const today = shapeDayTotals({
    kcal: aggregate.kcal + nut.kcal,
    protein_g: aggregate.protein_g + nut.protein_g,
    carbs_g: aggregate.carbs_g + nut.carbs_g,
    fat_g: aggregate.fat_g + nut.fat_g,
    entry_count: aggregate.entry_count + 1,
  }, settings, date);
  const body = { entry, today, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description, quantity,
         serving_label, kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(entry.id, user.id, entry.date, entry.occurred_at, entry.meal, entry.description,
      entry.quantity, entry.serving_label, nut.kcal, nut.protein_g, nut.carbs_g, nut.fat_g,
      entry.source, entry.upc, entry.food_ref, entry.note, entry.created_at),
    idempotency.statement(db, user.id, "log_entry", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function getToday(ctx, args = {}) {
  const { db, user } = ctx;
  const date = args.date ?? denverDate();
  return {
    status: 200,
    body: { day: await dayTotals(db, user.id, date), entries: await entriesForDate(db, user.id, date) },
  };
}

async function getRange(ctx, args = {}) {
  const { db, user } = ctx;
  validateRange(args.from, args.to);
  // Constant-query (A8, #78): ONE grouped aggregate over the whole
  // range plus ONE settings read, where the old implementation ran
  // dayTotals per day (an aggregate + a settings read each, ~730
  // queries for a 366-day range). Days with no entries are filled
  // with the same zero aggregate dayTotals would have derived.
  const settings = await getSettingsRow(db, user.id);
  const aggRows = await all(
    db,
    `SELECT date, COALESCE(SUM(kcal),0) AS kcal, COALESCE(SUM(protein_g),0) AS protein_g,
            COALESCE(SUM(carbs_g),0) AS carbs_g, COALESCE(SUM(fat_g),0) AS fat_g,
            COUNT(*) AS entry_count
       FROM cal_entries WHERE user_id = ? AND date >= ? AND date <= ? AND deleted_at IS NULL
      GROUP BY date`,
    user.id, args.from, args.to,
  );
  const byDate = new Map(aggRows.map((r) => [r.date, r]));
  const emptyDay = { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0, entry_count: 0 };
  const days = [];
  for (let d = args.from; ; d = addDays(d, 1)) {
    days.push(shapeDayTotals(byDate.get(d) ?? emptyDay, settings, d));
    if (d === args.to) break;
  }
  const rows = await all(
    db,
    `SELECT * FROM cal_entries WHERE user_id = ? AND date >= ? AND date <= ? AND deleted_at IS NULL
      ORDER BY occurred_at ASC, created_at ASC`,
    user.id, args.from, args.to,
  );
  return { status: 200, body: { days, entries: rows.map(entryFromRow) } };
}

async function undoLast(ctx) {
  const { db, user } = ctx;
  const row = await first(
    db,
    `SELECT * FROM cal_entries WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    user.id,
  );
  if (!row) throw notFound("nothing_to_undo", "nothing to undo");
  const now = new Date().toISOString();
  await run(db, "UPDATE cal_entries SET deleted_at = ? WHERE id = ? AND user_id = ?", now, row.id, user.id);
  const undone = entryFromRow({ ...row, deleted_at: now });
  return { status: 200, body: { undone, today: await dayTotals(db, user.id, row.date) } };
}

async function deleteEntry(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await first(
    db,
    "SELECT * FROM cal_entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    args.entry_id, user.id,
  );
  // Another user's entry is indistinguishable from a missing one: 404.
  if (!row) throw notFound("entry_not_found", "entry not found");
  const now = new Date().toISOString();
  await run(db, "UPDATE cal_entries SET deleted_at = ? WHERE id = ? AND user_id = ?", now, row.id, user.id);
  return { status: 200, body: { deleted: entryFromRow({ ...row, deleted_at: now }) } };
}

async function logWeight(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "log_weight", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const date = args.date ?? denverDate();

  const existing = await first(db, "SELECT * FROM cal_weights WHERE user_id = ? AND date = ?", user.id, date);
  const now = new Date().toISOString();
  // The 7-day trend must include the new weight, and the upsert plus
  // its idempotency record commit in ONE batch (A6, #59) — so the
  // window is read BEFORE the write and this date's contribution is
  // applied in memory (replace when the date already has a row, the
  // upsert's semantics; append otherwise).
  const from7 = addDays(date, -6);
  const rows = await all(
    db,
    "SELECT date, weight_lb FROM cal_weights WHERE user_id = ? AND date >= ? AND date <= ?",
    user.id, from7, date,
  );
  const adjusted = rows.filter((r) => r.date !== date).map((r) => r.weight_lb);
  adjusted.push(args.weight_lb);
  const avg = adjusted.length ? round1(adjusted.reduce((sum, w) => sum + w, 0) / adjusted.length) : null;
  const body = { weight: { date, weight_lb: args.weight_lb }, trend_7d_avg_lb: avg };
  const status = existing ? 200 : 201;
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO cal_weights (user_id, date, weight_lb, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, date) DO UPDATE SET weight_lb = excluded.weight_lb, updated_at = excluded.updated_at`,
    ).bind(user.id, date, args.weight_lb, now, now),
    idempotency.statement(db, user.id, "log_weight", args.idempotency_key, idem?.hash, status, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status, body };
}

async function getWeights(ctx, args = {}) {
  const { db, user } = ctx;
  validateRange(args.from, args.to);
  const rows = await all(
    db,
    "SELECT date, weight_lb FROM cal_weights WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date ASC",
    user.id, args.from, args.to,
  );
  return { status: 200, body: { weights: rows } };
}

async function getSettings(ctx) {
  const row = await getSettingsRow(ctx.db, ctx.user.id);
  return { status: 200, body: { settings: settingsShape(row) } };
}

async function updateTarget(ctx, args = {}) {
  const { db, user } = ctx;
  const has = (k) => Object.prototype.hasOwnProperty.call(args, k);
  const cur = await getSettingsRow(db, user.id);
  const next = {
    target_kcal: has("target_kcal") ? args.target_kcal : cur.target_kcal,
    target_protein_g: has("target_protein_g") ? args.target_protein_g : cur.target_protein_g,
    goal: has("goal") ? args.goal : cur.goal,
    // Internal only: the column is preserved across updates but is not
    // part of the settings shape (see settingsShape, A14/#86), and it
    // is not in update_target's schema, so callers cannot set it.
    timezone: cur.timezone ?? "America/Denver",
  };
  await run(
    db,
    `INSERT INTO cal_settings (user_id, target_kcal, target_protein_g, goal, timezone) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET target_kcal = excluded.target_kcal,
       target_protein_g = excluded.target_protein_g, goal = excluded.goal, timezone = excluded.timezone`,
    user.id, next.target_kcal, next.target_protein_g, next.goal, next.timezone,
  );
  return { status: 200, body: { settings: settingsShape(next) } };
}

// ---------- search_food ----------

function candidateFromCacheRow(r) {
  return {
    food_ref: r.food_ref,
    name: r.name,
    brand: r.brand,
    upc: r.upc,
    serving_label: r.serving_label,
    nutrition_per_serving: { kcal: r.kcal, protein_g: r.protein_g, carbs_g: r.carbs_g, fat_g: r.fat_g },
    // Cache hits are reported as source "cache" (as in v1); the stored
    // upstream source stays in the row for provenance.
    source: "cache",
  };
}

async function cacheCandidate(db, c) {
  await run(
    db,
    `INSERT INTO cal_foods_cache (food_ref, name, name_norm, brand, upc, serving_label,
       kcal, protein_g, carbs_g, fat_g, source, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(food_ref) DO UPDATE SET name = excluded.name, name_norm = excluded.name_norm,
       brand = excluded.brand, upc = excluded.upc, serving_label = excluded.serving_label,
       kcal = excluded.kcal, protein_g = excluded.protein_g, carbs_g = excluded.carbs_g,
       fat_g = excluded.fat_g, source = excluded.source, fetched_at = excluded.fetched_at`,
    c.food_ref, c.name, c.name.toLowerCase(), c.brand ?? null, c.upc ?? null, c.serving_label,
    c.nutrition_per_serving.kcal, c.nutrition_per_serving.protein_g,
    c.nutrition_per_serving.carbs_g, c.nutrition_per_serving.fat_g,
    c.source, new Date().toISOString(),
  );
}

// Escape LIKE wildcards in user input so the query text matches
// literally; the cache lookup below declares ESCAPE '\' to match.
function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function searchFood(ctx, args = {}) {
  const { db } = ctx;
  const hasQ = typeof args.q === "string" && args.q.trim() !== "";
  const hasUpc = typeof args.upc === "string" && args.upc.trim() !== "";
  if (hasQ === hasUpc) throw badRequest("exactly one of q or upc is required");
  // The kernel has established limit is an integer >= 1; the cap is a
  // result-size policy, not a validation failure, so it stays here.
  const limit = Math.min(args.limit ?? 5, 10);

  // 1) foods_cache first.
  let cacheRows;
  if (hasUpc) {
    cacheRows = await all(db, "SELECT * FROM cal_foods_cache WHERE upc = ? LIMIT ?", args.upc.trim(), limit);
  } else {
    cacheRows = await all(
      db,
      "SELECT * FROM cal_foods_cache WHERE name_norm LIKE ? ESCAPE '\\' LIMIT ?",
      `%${escapeLike(args.q.trim().toLowerCase())}%`, limit,
    );
  }
  if (cacheRows.length) {
    return { status: 200, body: { candidates: cacheRows.map(candidateFromCacheRow), cached: true } };
  }

  // 2) Upstream providers in order (USDA, then Open Food Facts by default).
  const providers = ctx.foodProviders ?? [];
  let successes = 0; // a provider returning [] is a successful "no matches"
  for (const provider of providers) {
    try {
      const found = await provider({ q: hasQ ? args.q.trim() : null, upc: hasUpc ? args.upc.trim() : null, limit });
      successes++;
      if (found && found.length) {
        for (const c of found) await cacheCandidate(db, c); // cache before responding
        return { status: 200, body: { candidates: found.slice(0, limit), cached: false } };
      }
    } catch {
      // provider unreachable; try the next one
    }
  }
  if (successes === 0) {
    // No providers configured, or every upstream failed, and cache missed.
    throw new HttpError(502, "upstream_unavailable", "nutrition sources unreachable and cache missed");
  }
  return { status: 200, body: { candidates: [], cached: false } };
}

// ---------- MCP tool definitions (terse on purpose: token-minimal) ----------

const NUT_SCHEMA = {
  type: "object",
  properties: {
    kcal: { type: "integer", minimum: 0 },
    protein_g: { type: "number", minimum: 0, multipleOf: 0.1 },
    carbs_g: { type: "number", minimum: 0, multipleOf: 0.1 },
    fat_g: { type: "number", minimum: 0, multipleOf: 0.1 },
  },
  required: ["kcal", "protein_g", "carbs_g", "fat_g"],
};

const TOOLS = [
  {
    def: {
      name: "log_entry",
      description: "Log a food entry. Nutrition is totals for the quantity; caller resolves it first.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          date: { type: "string", format: "date" },
          occurred_at: { type: "string", maxLength: 64 },
          meal: { type: "string", enum: MEALS },
          description: { type: "string", minLength: 1, maxLength: 500 },
          quantity: { type: "number", exclusiveMinimum: 0 },
          serving_label: { type: "string", minLength: 1, maxLength: 200 },
          nutrition: NUT_SCHEMA,
          source: { type: "string", enum: SOURCES },
          upc: { type: ["string", "null"], maxLength: 64 },
          food_ref: { type: ["string", "null"], maxLength: 256 },
          note: { type: ["string", "null"], maxLength: 1000 },
        },
        required: ["meal", "description", "quantity", "serving_label", "nutrition", "source"],
      },
    },
    handler: logEntry,
  },
  {
    def: { name: "get_today", description: "Day totals + entries. Optional date override.", inputSchema: { type: "object", properties: { date: { type: "string", format: "date" } } } },
    handler: getToday,
  },
  {
    def: { name: "get_range", description: "Totals per day + entries for an inclusive date range (max 366d).", inputSchema: { type: "object", properties: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } }, required: ["from", "to"] } },
    handler: getRange,
  },
  {
    def: { name: "search_food", description: "Find food candidates by q or upc. Never logs anything.", inputSchema: { type: "object", properties: { q: { type: "string", maxLength: 500 }, upc: { type: "string", maxLength: 64 }, limit: { type: "integer", minimum: 1 } } } },
    handler: searchFood,
  },
  {
    def: { name: "log_weight", description: "Log weight for a date (upsert).", inputSchema: { type: "object", properties: { idempotency_key: { type: "string", maxLength: 128 }, date: { type: "string", format: "date" }, weight_lb: { type: "number", exclusiveMinimum: 0, multipleOf: 0.1 } }, required: ["weight_lb"] } },
    handler: logWeight,
  },
  {
    def: { name: "get_weights", description: "List logged weights for an inclusive date range (max 366d).", inputSchema: { type: "object", properties: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } }, required: ["from", "to"] } },
    handler: getWeights,
  },
  {
    def: { name: "undo_last", description: "Soft-delete the most recent entry.", inputSchema: { type: "object", properties: {} } },
    handler: undoLast,
  },
  {
    def: { name: "delete_entry", description: "Soft-delete an entry by id.", inputSchema: { type: "object", properties: { entry_id: { type: "string", maxLength: 128 } }, required: ["entry_id"] } },
    handler: deleteEntry,
  },
  {
    def: { name: "get_settings", description: "Get calorie targets/goal.", inputSchema: { type: "object", properties: {} } },
    handler: getSettings,
  },
  {
    def: { name: "update_target", description: "Partially update target_kcal, target_protein_g, goal. Null clears.", inputSchema: { type: "object", properties: { target_kcal: { type: ["integer", "null"], exclusiveMinimum: 0 }, target_protein_g: { type: ["number", "null"], minimum: 0, multipleOf: 0.1 }, goal: { type: ["string", "null"], enum: [...GOALS, null] } } } },
    handler: updateTarget,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

// Every wrapper validates the arguments it builds against the same
// schema the MCP surface enforces (#82), so REST and MCP reject
// identically. Query values arrive as strings; the one numeric query
// field (search limit) is coerced with Number(...) here, after which
// the kernel applies the same integer rule an MCP caller faces (a
// non-numeric limit becomes NaN and is rejected, as before).
const S = (name) => TOOLS.find((t) => t.def.name === name).def.inputSchema;

const ROUTES = [
  { method: "POST", pattern: /^\/api\/v1\/entries$/, run: (ctx, m, body) => logEntry(ctx, validateArgs(S("log_entry"), body ?? {})) },
  { method: "POST", pattern: /^\/api\/v1\/entries\/undo-last$/, run: (ctx) => undoLast(ctx) },
  { method: "DELETE", pattern: /^\/api\/v1\/entries\/([^/]+)$/, run: (ctx, m) => deleteEntry(ctx, validateArgs(S("delete_entry"), { entry_id: decodeURIComponent(m[1]) })) },
  { method: "GET", pattern: /^\/api\/v1\/today$/, run: (ctx, m, body, url) => getToday(ctx, validateArgs(S("get_today"), { date: url.searchParams.get("date") ?? undefined })) },
  { method: "GET", pattern: /^\/api\/v1\/range$/, run: (ctx, m, body, url) => getRange(ctx, validateArgs(S("get_range"), { from: url.searchParams.get("from"), to: url.searchParams.get("to") })) },
  { method: "GET", pattern: /^\/api\/v1\/foods\/search$/, run: (ctx, m, body, url) => searchFood(ctx, validateArgs(S("search_food"), { q: url.searchParams.get("q") ?? undefined, upc: url.searchParams.get("upc") ?? undefined, limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined })) },
  { method: "POST", pattern: /^\/api\/v1\/weights$/, run: (ctx, m, body) => logWeight(ctx, validateArgs(S("log_weight"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/weights$/, run: (ctx, m, body, url) => getWeights(ctx, validateArgs(S("get_weights"), { from: url.searchParams.get("from"), to: url.searchParams.get("to") })) },
  { method: "GET", pattern: /^\/api\/v1\/settings$/, run: (ctx) => getSettings(ctx) },
  { method: "PATCH", pattern: /^\/api\/v1\/settings$/, run: (ctx, m, body) => updateTarget(ctx, validateArgs(S("update_target"), body ?? {})) },
];

export const caloriesModule = {
  key: "calories",
  name: "Calories",
  description: "Log meals, search foods, and track calories and weight against daily targets.",
  implemented: true,
  // User-data tables this module owns (A5, #58), deleted with the
  // account. The shared foods cache is deliberately absent: it holds
  // public nutrition data, not user data.
  userTables: ["cal_entries", "cal_weights", "cal_settings", "cal_idempotency"],
  mcpTools: TOOLS,
  routes: ROUTES,
};
