// Observability (issue #20): the request/error log, usage rollups,
// core settings (kill switches + daily call cap), and the admin model.
// Two audiences: Pip debugging failures over REST, and Tyler watching
// usage on /admin. This is core infrastructure, always on — not a
// module, and never exposed as MCP tools.
//
// Ground rules (spec):
//   - The log holds metadata only. Bodies, tokens, and secrets are
//     never written; callers pass only the fields below.
//   - Logging must never fail a request: logRequest swallows its own
//     errors, and the app fires it via waitUntil where available.
//   - An entry counts as an error when it carries an error_code or its
//     HTTP status is >= 400 (MCP tool errors return HTTP 200 with an
//     error body, so status alone would miss them).

import { all, batch, first, run } from "./db.js";
import { addDays, denverDate, denverDayRangeUtc } from "./time.js";
import { readAdminEmail } from "./config.js";

export const SETTING_DEFAULTS = {
  // Fail closed (issue #47 / M4): the product is invite-only, so a
  // database with no explicit signups_enabled row must refuse new
  // accounts, not open them. Staging opts back in explicitly via
  // scripts/staging-settings.sql.
  signups_enabled: "false",
  service_paused: "false",
  daily_call_cap: "2000",
};

const ERROR_PREDICATE = "(error_code IS NOT NULL OR status >= 400)";

// ---------- settings ----------

// Settings are read on every authenticated request (kill switches +
// daily cap), so they are cached per isolate with a short TTL
// (issue #51 / M8). The cache is keyed by the db handle itself (a
// WeakMap): one isolate serves one database, and tests — which build
// many databases in one process — can never leak settings across
// databases. What is cached is the GLOBAL settings row set only;
// nothing per-user is ever cached here.
//
// Trade-off, stated plainly: a settings change made OUTSIDE this
// isolate's write paths (another isolate, a direct SQL write) can
// take up to the TTL to become visible — the kill switches
// (service_paused, signups_enabled) and the cap value may lag by at
// most SETTINGS_CACHE_TTL_MS. Writes through setSetting /
// updateSettings invalidate the entry immediately, so the owner's own
// admin actions take effect at once in the isolate that served them.
export const SETTINGS_CACHE_TTL_MS = 30_000;
const settingsCache = new WeakMap(); // db -> { value, expiresAt }

export function invalidateSettingsCache(db) {
  settingsCache.delete(db);
}

// All known settings as raw strings, with defaults for missing rows.
export async function getSettings(db) {
  const now = Date.now();
  const hit = settingsCache.get(db);
  if (hit && hit.expiresAt > now) return { ...hit.value };
  const rows = await all(db, "SELECT key, value FROM core_settings");
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) {
    if (Object.hasOwn(SETTING_DEFAULTS, r.key)) out[r.key] = r.value;
  }
  settingsCache.set(db, { value: out, expiresAt: now + SETTINGS_CACHE_TTL_MS });
  return { ...out };
}

// Settings in API shape: booleans as booleans, the cap as a number.
export function parseSettings(raw) {
  return {
    signups_enabled: raw.signups_enabled === "true",
    service_paused: raw.service_paused === "true",
    daily_call_cap: Number.parseInt(raw.daily_call_cap, 10) || 0,
  };
}

export async function setSetting(db, key, value) {
  await run(
    db,
    `INSERT INTO core_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key, value, new Date().toISOString(),
  );
  invalidateSettingsCache(db);
}

// Validate and apply a settings patch (API shape in, API shape out).
// Throws HttpError(400) on unknown keys or bad values; callers surface
// it through errorResponse. Validation runs for EVERY key before any
// write, and the writes commit in one atomic batch (A6, #59): a patch
// is applied whole or not at all.
export async function updateSettings(db, patch, badRequest) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw badRequest("body must be an object of settings to change");
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) throw badRequest("no settings provided");
  const writes = [];
  for (const key of keys) {
    if (!Object.hasOwn(SETTING_DEFAULTS, key)) throw badRequest(`unknown setting: ${key}`);
    const v = patch[key];
    if (key === "daily_call_cap") {
      const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 1000000) {
        throw badRequest("daily_call_cap must be an integer between 1 and 1000000");
      }
      writes.push([key, String(n)]);
    } else {
      if (v !== true && v !== false && v !== "true" && v !== "false") {
        throw badRequest(`${key} must be true or false`);
      }
      writes.push([key, v === true || v === "true" ? "true" : "false"]);
    }
  }
  const now = new Date().toISOString();
  await batch(db, writes.map(([key, value]) => db.prepare(
    `INSERT INTO core_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, now)));
  invalidateSettingsCache(db);
  return parseSettings(await getSettings(db));
}

// ---------- admin model ----------

export function isAdmin(user) {
  return Boolean(user && Number(user.is_admin ?? 0) === 1);
}

// Promote the user when their email matches ADMIN_EMAIL (the deploy
// secret, read and normalized by core/config.js). Called at
// sign-in/account creation (magic-link verify, invite accept).
// Idempotent; a no-op when ADMIN_EMAIL is unset. Never demotes.
export async function promoteAdminIfMatches(db, user, env) {
  const adminEmail = readAdminEmail(env);
  if (!adminEmail || !user?.email) return user;
  if (String(user.email).toLowerCase() !== adminEmail || isAdmin(user)) return user;
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  return { ...user, is_admin: 1 };
}

// ---------- request log ----------

// Insert one log row. Never throws: a broken log must not break the
// service it observes.
//
// For an authenticated row, the per-day call counter
// (core_usage_counter, migration 0014) is incremented in the SAME
// atomic batch as the log insert, so the counter can never drift
// from the log for app-written rows: either both land or neither
// does. Unauthenticated rows (user_id null) never counted toward the
// cap and still do not.
export async function logRequest(db, entry) {
  try {
    const insert = db.prepare(
      `INSERT INTO core_request_log
         (request_id, ts, user_id, surface, name, module, status, duration_ms, error_code, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      entry.request_id,
      entry.ts,
      entry.user_id ?? null,
      entry.surface,
      entry.name,
      entry.module ?? null,
      entry.status,
      entry.duration_ms ?? 0,
      entry.error_code ?? null,
      entry.error_message ? String(entry.error_message).slice(0, 500) : null,
    );
    if (entry.user_id === null || entry.user_id === undefined) {
      await insert.run();
      return;
    }
    const counter = db.prepare(
      `INSERT INTO core_usage_counter (user_id, date, calls) VALUES (?, ?, 1)
       ON CONFLICT(user_id, date) DO UPDATE SET calls = calls + 1`,
    ).bind(entry.user_id, denverDate(new Date(entry.ts)));
    await batch(db, [insert, counter]);
  } catch (err) {
    console.error(`[observability] failed to write request log: ${err?.message ?? err}`);
  }
}

// How many logged requests this user has made in the current Denver
// day — the daily-cap count. Reads the maintained counter
// (core_usage_counter) as a primary-key lookup instead of a COUNT(*)
// over the day's log rows, whose cost grows with volume (issue #51).
//
// Exactness: a missing counter row means "not yet initialized" (the
// day's first checked call, or rows logged before the counter
// existed). In that case the count is taken exactly from the log and
// the counter is seeded with it, so pre-counter rows — e.g. same-day
// rows from before this deploy — count in full. Once seeded, the
// counter is maintained atomically with every log insert (above),
// so the PK read is the exact count of logged rows. The seeded value
// is re-read after the INSERT OR IGNORE so a concurrent increment
// that won the race is the value returned, not a stale local count.
export async function countUserCallsToday(db, userId, now = new Date()) {
  const today = denverDate(now);
  const row = await first(
    db,
    "SELECT calls FROM core_usage_counter WHERE user_id = ? AND date = ?",
    userId, today,
  );
  if (row) return row.calls;
  const { start, end } = denverDayRangeUtc(today);
  const counted = await first(
    db,
    "SELECT COUNT(*) AS n FROM core_request_log WHERE user_id = ? AND ts >= ? AND ts < ?",
    userId, start, end,
  );
  const n = counted?.n ?? 0;
  if (n === 0) return 0;
  await run(
    db,
    "INSERT OR IGNORE INTO core_usage_counter (user_id, date, calls) VALUES (?, ?, ?)",
    userId, today, n,
  );
  const seeded = await first(
    db,
    "SELECT calls FROM core_usage_counter WHERE user_id = ? AND date = ?",
    userId, today,
  );
  return seeded?.calls ?? n;
}

// ---------- aggregations (admin endpoints + /admin page) ----------

async function windowStats(db, startIso, endIso) {
  const row = await first(
    db,
    `SELECT COUNT(*) AS calls,
            COALESCE(SUM(CASE WHEN ${ERROR_PREDICATE} THEN 1 ELSE 0 END), 0) AS errors,
            COUNT(DISTINCT user_id) AS active_users
       FROM core_request_log WHERE ts >= ? AND ts < ?`,
    startIso, endIso,
  );
  return { calls: row?.calls ?? 0, errors: row?.errors ?? 0, active_users: row?.active_users ?? 0 };
}

export async function getOverview(db, now = new Date()) {
  const today = denverDate(now);
  const nowIso = now.toISOString();
  const todayRange = denverDayRangeUtc(today);
  const last7 = { start: denverDayRangeUtc(addDays(today, -6)).start, end: nowIso };
  const last30 = { start: denverDayRangeUtc(addDays(today, -29)).start, end: nowIso };
  const [todayStats, last7Stats, last30Stats, topErrors, topUsers] = await Promise.all([
    windowStats(db, todayRange.start, nowIso),
    windowStats(db, last7.start, last7.end),
    windowStats(db, last30.start, last30.end),
    all(
      db,
      `SELECT name, error_code, COUNT(*) AS count FROM core_request_log
        WHERE ts >= ? AND ts < ? AND ${ERROR_PREDICATE} AND error_code IS NOT NULL
        GROUP BY name, error_code ORDER BY count DESC, name LIMIT 10`,
      last30.start, last30.end,
    ),
    all(
      db,
      `SELECT l.user_id AS user_id, u.email AS email, COUNT(*) AS calls
         FROM core_request_log l LEFT JOIN core_users u ON u.id = l.user_id
        WHERE l.ts >= ? AND l.ts < ? AND l.user_id IS NOT NULL
        GROUP BY l.user_id ORDER BY calls DESC, l.user_id LIMIT 10`,
      last30.start, last30.end,
    ),
  ]);
  return {
    today: todayStats,
    last_7d: last7Stats,
    last_30d: last30Stats,
    top_errors: topErrors.map((r) => ({ name: r.name, error_code: r.error_code, count: r.count })),
    top_users: topUsers.map((r) => ({ user_id: r.user_id, email: r.email, calls: r.calls })),
  };
}

export async function getRecentErrors(db, { sinceHours = 24, name = null, userId = null, limit = 100 } = {}) {
  const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();
  let sql = `SELECT id, request_id, ts, user_id, surface, name, module, status, duration_ms, error_code, error_message
               FROM core_request_log WHERE ts >= ? AND ${ERROR_PREDICATE}`;
  /** @type {Array<string | number>} */
  const args = [since];
  if (name) { sql += " AND name = ?"; args.push(name); }
  if (userId !== null && userId !== undefined) { sql += " AND user_id = ?"; args.push(userId); }
  sql += " ORDER BY ts DESC, id DESC LIMIT ?";
  args.push(limit);
  return all(db, sql, ...args);
}

// The total behind getRecentErrors: the same window and error
// predicate with no LIMIT, for callers (the /admin rail badge) that
// show a count rather than the capped row list.
export async function countRecentErrors(db, { sinceHours = 24, name = null, userId = null } = {}) {
  const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();
  let sql = `SELECT COUNT(*) AS n FROM core_request_log WHERE ts >= ? AND ${ERROR_PREDICATE}`;
  /** @type {Array<string | number>} */
  const args = [since];
  if (name) { sql += " AND name = ?"; args.push(name); }
  if (userId !== null && userId !== undefined) { sql += " AND user_id = ?"; args.push(userId); }
  const row = await first(db, sql, ...args);
  return row?.n ?? 0;
}

// Usage for the last `days` Denver days (including today): per-day
// totals from core_usage_daily plus today's live log rows, and
// per-module / per-name breakdowns over the whole window.
export async function getUsage(db, days = 30, now = new Date()) {
  const today = denverDate(now);
  const firstDate = addDays(today, -(days - 1));
  const todayRange = denverDayRangeUtc(today);

  const dailyRows = await all(
    db,
    `SELECT date, calls, errors, surface, name, module FROM core_usage_daily
      WHERE date >= ? AND date < ? ORDER BY date`,
    firstDate, today,
  );
  const todayRows = await all(
    db,
    `SELECT surface, name, module, COUNT(*) AS calls,
            COALESCE(SUM(CASE WHEN ${ERROR_PREDICATE} THEN 1 ELSE 0 END), 0) AS errors
       FROM core_request_log WHERE ts >= ? AND ts < ?
       GROUP BY surface, name, module`,
    todayRange.start, todayRange.end,
  );

  const perDay = new Map();
  const perModule = new Map();
  const perName = new Map();
  const addTo = (map, key, init, calls, errors) => {
    const cur = map.get(key) ?? init;
    cur.calls += calls;
    cur.errors += errors;
    map.set(key, cur);
  };
  const fold = (date, surface, name, module, calls, errors) => {
    addTo(perDay, date, { date, calls: 0, errors: 0 }, calls, errors);
    const modKey = module ?? "core";
    addTo(perModule, modKey, { module: modKey, calls: 0, errors: 0 }, calls, errors);
    const nameKey = `${surface}\n${name}`;
    addTo(perName, nameKey, { name, surface, calls: 0, errors: 0 }, calls, errors);
  };
  for (const r of dailyRows) fold(r.date, r.surface, r.name, r.module, r.calls, r.errors);
  for (const r of todayRows) fold(today, r.surface, r.name, r.module, r.calls, r.errors);

  const per_day = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(firstDate, i);
    per_day.push(perDay.get(date) ?? { date, calls: 0, errors: 0 });
  }
  const byCalls = (a, b) => b.calls - a.calls || String(a.module ?? a.name).localeCompare(String(b.module ?? b.name));
  return {
    days,
    per_day,
    per_module: [...perModule.values()].sort(byCalls),
    per_tool: [...perName.values()].sort(byCalls),
  };
}

// Account list for the admin users view: identity, enablement, and
// recent activity (calls in the last 30 Denver days incl. today, and
// the most recent logged request).
export async function getAdminUsers(db, now = new Date()) {
  const today = denverDate(now);
  const sinceDate = addDays(today, -29);
  const todayRange = denverDayRangeUtc(today);
  const [users, enabledRows, rollupRows, todayRows, lastRows] = await Promise.all([
    all(db, "SELECT id, name, email, created_at, is_admin FROM core_users ORDER BY id"),
    all(db, "SELECT user_id, tool_key FROM core_user_tools WHERE enabled = 1 ORDER BY tool_key"),
    all(
      db,
      "SELECT user_id, COALESCE(SUM(calls), 0) AS calls FROM core_usage_daily WHERE date >= ? GROUP BY user_id",
      sinceDate,
    ),
    all(
      db,
      "SELECT user_id, COUNT(*) AS calls FROM core_request_log WHERE ts >= ? AND ts < ? AND user_id IS NOT NULL GROUP BY user_id",
      todayRange.start, todayRange.end,
    ),
    all(db, "SELECT user_id, MAX(ts) AS last_active_at FROM core_request_log WHERE user_id IS NOT NULL GROUP BY user_id"),
  ]);
  const enabled = new Map();
  for (const r of enabledRows) {
    if (!enabled.has(r.user_id)) enabled.set(r.user_id, []);
    enabled.get(r.user_id).push(r.tool_key);
  }
  const calls30 = new Map();
  for (const r of rollupRows) calls30.set(r.user_id, (calls30.get(r.user_id) ?? 0) + r.calls);
  for (const r of todayRows) calls30.set(r.user_id, (calls30.get(r.user_id) ?? 0) + r.calls);
  const lastActive = new Map(lastRows.map((r) => [r.user_id, r.last_active_at]));
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    created_at: u.created_at,
    is_admin: Number(u.is_admin ?? 0) === 1,
    modules_enabled: enabled.get(u.id) ?? [],
    calls_last_30d: calls30.get(u.id) ?? 0,
    last_active_at: lastActive.get(u.id) ?? null,
  }));
}

// ---------- scheduled maintenance ----------

// Retention windows for the daily prune (issue #52). A row is deleted
// only once it is dead AND past its window, so nothing the app can
// still act on ever disappears:
//   core_request_log  90 days (the original rule, below)
//   core_sessions     30 days after expiry or revocation. Sessions live
//                     30 days; the grace keeps a month of post-mortem
//                     history for debugging sign-in problems.
//   core_magic_links  7 days after creation. Links live 15 minutes and
//                     the rate-limit window is 1 hour, so a week is
//                     generous; the table holds emails and request IPs,
//                     which should not be kept indefinitely.
//   core_test_outbox  1 day after creation (staging smoke-test copies).
//   core_invites      90 days after revocation, or 90 days after expiry
//                     when never accepted. Accepted invites are kept:
//                     they are the account's provenance.
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = {
  sessions: 30,
  magic_links: 7,
  test_outbox: 1,
  invites: 90,
};

// The daily Cron job: roll the previous Denver day from
// core_request_log into core_usage_daily (idempotent: a re-run
// replaces that day's rows), prune log rows older than 90 days,
// prune the dead rows in the retention table above (also idempotent:
// a second run finds nothing left to delete), and prune cap-counter
// rows older than a week. Unauthenticated rows
// (user_id NULL) are not rolled up.
export async function runDailyMaintenance(db, now = new Date()) {
  const today = denverDate(now);
  const yesterday = addDays(today, -1);
  const { start, end } = denverDayRangeUtc(yesterday);
  const groups = await all(
    db,
    `SELECT user_id, surface, name, module, COUNT(*) AS calls,
            COALESCE(SUM(CASE WHEN ${ERROR_PREDICATE} THEN 1 ELSE 0 END), 0) AS errors
       FROM core_request_log
      WHERE ts >= ? AND ts < ? AND user_id IS NOT NULL
      GROUP BY user_id, surface, name, module`,
    start, end,
  );
  for (const g of groups) {
    await run(
      db,
      `INSERT INTO core_usage_daily (date, user_id, surface, name, module, calls, errors)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date, user_id, surface, name)
       DO UPDATE SET module = excluded.module, calls = excluded.calls, errors = excluded.errors`,
      yesterday, g.user_id, g.surface, g.name, g.module, g.calls, g.errors,
    );
  }
  const cutoff = new Date(now.getTime() - 90 * DAY_MS).toISOString();
  await run(db, "DELETE FROM core_request_log WHERE ts < ?", cutoff);

  const daysAgo = (days) => new Date(now.getTime() - days * DAY_MS).toISOString();
  const sessionCutoff = daysAgo(RETENTION_DAYS.sessions);
  const inviteCutoff = daysAgo(RETENTION_DAYS.invites);
  const pruned = await batch(db, [
    db.prepare(
      "DELETE FROM core_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
    ).bind(sessionCutoff, sessionCutoff),
    db.prepare("DELETE FROM core_magic_links WHERE created_at < ?")
      .bind(daysAgo(RETENTION_DAYS.magic_links)),
    db.prepare("DELETE FROM core_test_outbox WHERE created_at < ?")
      .bind(daysAgo(RETENTION_DAYS.test_outbox)),
    db.prepare(
      `DELETE FROM core_invites
        WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
           OR (accepted_at IS NULL AND revoked_at IS NULL AND expires_at < ?)`,
    ).bind(inviteCutoff, inviteCutoff),
  ]);
  const [sessions, magicLinks, testOutbox, invites] = pruned.map((r) => r.meta?.changes ?? 0);
  // The daily-cap counter only ever reads today's row; keep a week
  // of history for debugging and prune the rest (issue #51).
  await run(db, "DELETE FROM core_usage_counter WHERE date < ?", addDays(today, -7));
  return {
    rolled_up_date: yesterday,
    groups: groups.length,
    pruned_before: cutoff,
    pruned_sessions: sessions,
    pruned_magic_links: magicLinks,
    pruned_test_outbox: testOutbox,
    pruned_invites: invites,
  };
}
