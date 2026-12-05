// Calories module: spec-driven port of the calorie service v1 contracts
// (~/workspace/proactivity/calorie-service-v1-api-contracts.md).
// Differences from v1 are only the Toolbox tenancy changes: every query is
// scoped by user_id, and settings/weights/entries are per-user. The shared
// foods_cache stays global (public nutrition data, no user data in it).

import { all, batch, first, run } from "../../core/db.js";
import { badRequest, notFound, HttpError } from "../../core/errors.js";
import { sha256Hex } from "../../core/auth.js";
import { addDays, daysBetween, denverDate, isValidDateStr } from "../../core/time.js";

const MEALS = ["breakfast", "lunch", "dinner", "snack"];
const SOURCES = ["usda", "openfoodfacts", "estimate", "manual", "cache"];
const GOALS = ["lose", "maintain", "gain"];

// ---------- validation helpers ----------

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}
function is1dp(v) {
  return isNum(v) && Math.abs(v * 10 - Math.round(v * 10)) < 1e-9;
}
function nutrition(v) {
  if (!v || typeof v !== "object") throw badRequest("nutrition is required");
  if (!Number.isInteger(v.kcal) || v.kcal < 0) throw badRequest("kcal must be an integer >= 0");
  for (const k of ["protein_g", "carbs_g", "fat_g"]) {
    if (!is1dp(v[k]) || v[k] < 0) throw badRequest(`${k} must be a number >= 0 with max 1 decimal place`);
  }
  return { kcal: v.kcal, protein_g: v.protein_g, carbs_g: v.carbs_g, fat_g: v.fat_g };
}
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

function settingsShape(row) {
  return {
    target_kcal: row.target_kcal,
    target_protein_g: row.target_protein_g,
    goal: row.goal,
    timezone: row.timezone ?? "America/Denver",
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

function validateRange(from, to) {
  if (!isValidDateStr(from) || !isValidDateStr(to)) throw badRequest("from and to must be YYYY-MM-DD dates");
  if (from > to) throw badRequest("from must be <= to");
  if (daysBetween(from, to) > 365) throw badRequest("range span must be <= 366 days");
}

// ---------- idempotency ----------

function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}

async function idemLookup(db, userId, operation, key, payload) {
  if (!key) return null;
  const hash = await sha256Hex(stableStringify(payload));
  const row = await first(
    db,
    "SELECT * FROM cal_idempotency WHERE user_id = ? AND operation = ? AND idem_key = ?",
    userId, operation, key,
  );
  if (!row) return { hash, replay: null };
  if (row.payload_hash !== hash) {
    throw new HttpError(409, "idempotency_conflict", "idempotency_key was already used with a different payload");
  }
  const body = JSON.parse(row.response_json);
  body.idempotent_replay = true;
  return { hash, replay: { status: 200, body } };
}

// The idempotency record as a prepared statement (A6, #59), so the
// caller can commit it in the same atomic batch as the write it
// belongs to. Null when no key was supplied.
function idemStatement(db, userId, operation, key, hash, status, body) {
  if (!key) return null;
  return db.prepare(
    `INSERT INTO cal_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(userId, operation, key, hash, status, JSON.stringify(body), new Date().toISOString());
}

// Commit a module write and its idempotency record atomically (A6).
async function commitWrite(db, statements) {
  await batch(db, statements.filter(Boolean));
}

// ---------- operations (shared by REST and MCP) ----------

async function logEntry(ctx, args) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idemLookup(db, user.id, "log_entry", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  if (typeof args.description !== "string" || args.description.trim() === "") {
    throw badRequest("description must be non-empty");
  }
  if (!MEALS.includes(args.meal)) throw badRequest(`meal must be one of ${MEALS.join("|")}`);
  if (!SOURCES.includes(args.source)) throw badRequest(`source must be one of ${SOURCES.join("|")}`);
  if (!isNum(args.quantity) || args.quantity <= 0) throw badRequest("quantity must be a number > 0");
  if (typeof args.serving_label !== "string" || args.serving_label.trim() === "") {
    throw badRequest("serving_label must be non-empty");
  }
  const nut = nutrition(args.nutrition);

  let occurredAt = args.occurred_at ?? new Date().toISOString();
  if (Number.isNaN(new Date(occurredAt).getTime())) throw badRequest("occurred_at must be RFC 3339");
  occurredAt = new Date(occurredAt).toISOString();

  let date = args.date;
  if (date !== undefined && !isValidDateStr(date)) throw badRequest("date must be YYYY-MM-DD");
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
  await commitWrite(db, [
    db.prepare(
      `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description, quantity,
         serving_label, kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(entry.id, user.id, entry.date, entry.occurred_at, entry.meal, entry.description,
      entry.quantity, entry.serving_label, nut.kcal, nut.protein_g, nut.carbs_g, nut.fat_g,
      entry.source, entry.upc, entry.food_ref, entry.note, entry.created_at),
    idemStatement(db, user.id, "log_entry", args.idempotency_key, idem?.hash, 201, body),
  ]);
  return { status: 201, body };
}

async function getToday(ctx, args = {}) {
  const { db, user } = ctx;
  const date = args.date ?? denverDate();
  if (!isValidDateStr(date)) throw badRequest("date must be YYYY-MM-DD");
  return {
    status: 200,
    body: { day: await dayTotals(db, user.id, date), entries: await entriesForDate(db, user.id, date) },
  };
}

async function getRange(ctx, args = {}) {
  const { db, user } = ctx;
  validateRange(args.from, args.to);
  const days = [];
  for (let d = args.from; ; d = addDays(d, 1)) {
    days.push(await dayTotals(db, user.id, d));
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
  const idem = await idemLookup(db, user.id, "log_weight", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  if (!is1dp(args.weight_lb) || args.weight_lb <= 0) {
    throw badRequest("weight_lb must be a number > 0 with max 1 decimal place");
  }
  const date = args.date ?? denverDate();
  if (!isValidDateStr(date)) throw badRequest("date must be YYYY-MM-DD");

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
  await commitWrite(db, [
    db.prepare(
      `INSERT INTO cal_weights (user_id, date, weight_lb, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, date) DO UPDATE SET weight_lb = excluded.weight_lb, updated_at = excluded.updated_at`,
    ).bind(user.id, date, args.weight_lb, now, now),
    idemStatement(db, user.id, "log_weight", args.idempotency_key, idem?.hash, status, body),
  ]);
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
  if (has("target_kcal") && args.target_kcal !== null &&
      (!Number.isInteger(args.target_kcal) || args.target_kcal <= 0)) {
    throw badRequest("target_kcal must be an integer > 0 or null");
  }
  if (has("target_protein_g") && args.target_protein_g !== null &&
      (!is1dp(args.target_protein_g) || args.target_protein_g < 0)) {
    throw badRequest("target_protein_g must be a number >= 0 or null");
  }
  if (has("goal") && args.goal !== null && !GOALS.includes(args.goal)) {
    throw badRequest(`goal must be one of ${GOALS.join("|")} or null`);
  }
  const cur = await getSettingsRow(db, user.id);
  const next = {
    target_kcal: has("target_kcal") ? args.target_kcal : cur.target_kcal,
    target_protein_g: has("target_protein_g") ? args.target_protein_g : cur.target_protein_g,
    goal: has("goal") ? args.goal : cur.goal,
    timezone: cur.timezone ?? "America/Denver",
  };
  await run(
    db,
    `INSERT INTO cal_settings (user_id, target_kcal, target_protein_g, goal, timezone) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET target_kcal = excluded.target_kcal,
       target_protein_g = excluded.target_protein_g, goal = excluded.goal, timezone = excluded.timezone`,
    user.id, next.target_kcal, next.target_protein_g, next.goal, next.timezone,
  );
  return { status: 200, body: { settings: next } };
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

async function searchFood(ctx, args = {}) {
  const { db } = ctx;
  const hasQ = typeof args.q === "string" && args.q.trim() !== "";
  const hasUpc = typeof args.upc === "string" && args.upc.trim() !== "";
  if (hasQ === hasUpc) throw badRequest("exactly one of q or upc is required");
  let limit = args.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1) throw badRequest("limit must be a positive integer");
  limit = Math.min(limit, 10);

  // 1) foods_cache first.
  let cacheRows;
  if (hasUpc) {
    cacheRows = await all(db, "SELECT * FROM cal_foods_cache WHERE upc = ? LIMIT ?", args.upc.trim(), limit);
  } else {
    cacheRows = await all(
      db,
      "SELECT * FROM cal_foods_cache WHERE name_norm LIKE ? LIMIT ?",
      `%${args.q.trim().toLowerCase()}%`, limit,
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
    protein_g: { type: "number", minimum: 0 },
    carbs_g: { type: "number", minimum: 0 },
    fat_g: { type: "number", minimum: 0 },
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
          idempotency_key: { type: "string" },
          date: { type: "string" },
          occurred_at: { type: "string" },
          meal: { type: "string", enum: MEALS },
          description: { type: "string" },
          quantity: { type: "number", exclusiveMinimum: 0 },
          serving_label: { type: "string" },
          nutrition: NUT_SCHEMA,
          source: { type: "string", enum: SOURCES },
          upc: { type: "string" },
          food_ref: { type: "string" },
          note: { type: "string" },
        },
        required: ["meal", "description", "quantity", "serving_label", "nutrition", "source"],
      },
    },
    handler: logEntry,
  },
  {
    def: { name: "get_today", description: "Day totals + entries. Optional date override.", inputSchema: { type: "object", properties: { date: { type: "string" } } } },
    handler: getToday,
  },
  {
    def: { name: "get_range", description: "Totals per day + entries for an inclusive date range (max 366d).", inputSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] } },
    handler: getRange,
  },
  {
    def: { name: "search_food", description: "Find food candidates by q or upc. Never logs anything.", inputSchema: { type: "object", properties: { q: { type: "string" }, upc: { type: "string" }, limit: { type: "integer" } } } },
    handler: searchFood,
  },
  {
    def: { name: "log_weight", description: "Log weight for a date (upsert).", inputSchema: { type: "object", properties: { idempotency_key: { type: "string" }, date: { type: "string" }, weight_lb: { type: "number", exclusiveMinimum: 0 } }, required: ["weight_lb"] } },
    handler: logWeight,
  },
  {
    def: { name: "get_weights", description: "List logged weights for an inclusive date range (max 366d).", inputSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] } },
    handler: getWeights,
  },
  {
    def: { name: "undo_last", description: "Soft-delete the most recent entry.", inputSchema: { type: "object", properties: {} } },
    handler: undoLast,
  },
  {
    def: { name: "delete_entry", description: "Soft-delete an entry by id.", inputSchema: { type: "object", properties: { entry_id: { type: "string" } }, required: ["entry_id"] } },
    handler: deleteEntry,
  },
  {
    def: { name: "get_settings", description: "Get calorie targets/goal.", inputSchema: { type: "object", properties: {} } },
    handler: getSettings,
  },
  {
    def: { name: "update_target", description: "Partially update target_kcal, target_protein_g, goal. Null clears.", inputSchema: { type: "object", properties: { target_kcal: { type: ["integer", "null"] }, target_protein_g: { type: ["number", "null"] }, goal: { type: ["string", "null"], enum: [...GOALS, null] } } } },
    handler: updateTarget,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

const ROUTES = [
  { method: "POST", pattern: /^\/api\/v1\/entries$/, run: (ctx, m, body) => logEntry(ctx, body ?? {}) },
  { method: "POST", pattern: /^\/api\/v1\/entries\/undo-last$/, run: (ctx) => undoLast(ctx) },
  { method: "DELETE", pattern: /^\/api\/v1\/entries\/([^/]+)$/, run: (ctx, m) => deleteEntry(ctx, { entry_id: decodeURIComponent(m[1]) }) },
  { method: "GET", pattern: /^\/api\/v1\/today$/, run: (ctx, m, body, url) => getToday(ctx, { date: url.searchParams.get("date") ?? undefined }) },
  { method: "GET", pattern: /^\/api\/v1\/range$/, run: (ctx, m, body, url) => getRange(ctx, { from: url.searchParams.get("from"), to: url.searchParams.get("to") }) },
  { method: "GET", pattern: /^\/api\/v1\/foods\/search$/, run: (ctx, m, body, url) => searchFood(ctx, { q: url.searchParams.get("q") ?? undefined, upc: url.searchParams.get("upc") ?? undefined, limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined }) },
  { method: "POST", pattern: /^\/api\/v1\/weights$/, run: (ctx, m, body) => logWeight(ctx, body ?? {}) },
  { method: "GET", pattern: /^\/api\/v1\/weights$/, run: (ctx, m, body, url) => getWeights(ctx, { from: url.searchParams.get("from"), to: url.searchParams.get("to") }) },
  { method: "GET", pattern: /^\/api\/v1\/settings$/, run: (ctx) => getSettings(ctx) },
  { method: "PATCH", pattern: /^\/api\/v1\/settings$/, run: (ctx, m, body) => updateTarget(ctx, body ?? {}) },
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
