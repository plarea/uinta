// Feature flags (issue #22): D1-backed flags with user, group, and
// percentage targeting (migration 0011).
//
// Administration is owner-only: the admin REST endpoints below plus
// the Flags section of /admin. There is NO MCP administration path
// and agents never flip flags; the only non-admin surface is the
// caller read (GET /api/v1/flags, wired in app.js), which resolves
// the caller's own effective flags.
//
// Evaluation precedence (deterministic, first match wins):
//   1. user target for (flag, user)        -> its enabled value
//   2. group targets for the user's groups -> any on: ON; any
//      present with none on: OFF
//   3. percent target                      -> bucket < percent
//   4. the flag's default_enabled
// Unknown flag keys evaluate to false.

import { all, batch, first, run } from "./db.js";
import { badRequest, HttpError, jsonResponse, notFound } from "./errors.js";
import { PAGE_LIMIT_MAX, pageParams, nextCursor } from "./pagination.js";

// ---------- flag definitions (cached) ----------

// Flag DEFINITIONS (the core_flags rows) are read on every
// authenticated request through effectiveFlags(), so they are cached
// per isolate with a short TTL (issue #51 / M8), keyed by the db
// handle like the settings cache in observability.js. Only the
// definitions are cached — never the per-user targets or group
// memberships, which are read fresh on every evaluation, so a
// targeting change for a user is never served stale. A definition
// change made outside this isolate's admin paths can lag by at most
// FLAG_DEFS_CACHE_TTL_MS; the admin write paths below invalidate the
// entry immediately on flag create / update / delete.
export const FLAG_DEFS_CACHE_TTL_MS = 30_000;
const flagDefsCache = new WeakMap(); // db -> { value, expiresAt }

export function invalidateFlagDefinitions(db) {
  flagDefsCache.delete(db);
}

async function getFlagDefinitions(db) {
  const now = Date.now();
  const hit = flagDefsCache.get(db);
  if (hit && hit.expiresAt > now) return hit.value;
  const rows = await all(db, "SELECT * FROM core_flags ORDER BY key");
  flagDefsCache.set(db, { value: rows, expiresAt: now + FLAG_DEFS_CACHE_TTL_MS });
  return rows;
}

// ---------- evaluation ----------

// Deterministic percentage bucketing: FNV-1a (32-bit) over the string
// "<flagKey>:<userId>", mod 100. FNV-1a: start from the offset basis
// 0x811c9dc5; for each character code, XOR it into the hash, then
// multiply by the FNV prime 0x01000193 (Math.imul gives the 32-bit
// wraparound). The same inputs bucket identically in every
// environment, with no dependencies and no stored state, so a user
// is stably in or out of a rollout. ON when bucket < percent, so
// percent 0 is always off and 100 is always on.
export function percentBucket(flagKey, userId) {
  const s = `${flagKey}:${userId}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 100;
}

// Resolve one flag from its row plus the targets relevant to a user
// (the caller fetches only this user's user-target, the targets of
// groups this user belongs to, and the percent target).
function resolveFlag(flag, targets, userId) {
  let groupAny = false;
  let groupOn = false;
  let percent = null;
  for (const t of targets) {
    if (t.target_type === "user") return t.enabled === 1;
    if (t.target_type === "group") {
      groupAny = true;
      if (t.enabled === 1) groupOn = true;
    } else if (t.target_type === "percent") {
      percent = t.percent;
    }
  }
  if (groupAny) return groupOn;
  if (percent !== null && percent !== undefined) {
    return percentBucket(flag.key, userId) < percent;
  }
  return flag.default_enabled === 1;
}

// The target rows relevant to one user: their own user target, the
// targets of groups they belong to, and the percent target.
const RELEVANT_WHERE = `
    target_type = 'percent'
    OR (target_type = 'user' AND user_id = ?)
    OR (target_type = 'group' AND group_id IN
          (SELECT group_id FROM core_group_members WHERE user_id = ?))`;

export async function isEnabled(db, flagKey, userId) {
  // Deliberately NOT served from the definitions cache: isEnabled is
  // a precise single-flag read used outside the request pipeline
  // (tests, one-off checks), so it always reflects the database.
  // The pipeline path is effectiveFlags() below.
  const flag = await first(db, "SELECT * FROM core_flags WHERE key = ?", flagKey);
  if (!flag) return false;
  const targets = await all(
    db,
    `SELECT target_type, enabled, percent FROM core_flag_targets
      WHERE flag_id = ? AND (${RELEVANT_WHERE})`,
    flag.id, userId, userId,
  );
  return resolveFlag(flag, targets, userId);
}

// Every defined flag resolved for one user: { <key>: true|false }.
export async function effectiveFlags(db, userId) {
  const flags = await getFlagDefinitions(db);
  if (flags.length === 0) return {};
  const targets = await all(
    db,
    `SELECT flag_id, target_type, enabled, percent FROM core_flag_targets
      WHERE ${RELEVANT_WHERE}`,
    userId, userId,
  );
  const byFlag = new Map();
  for (const t of targets) {
    if (!byFlag.has(t.flag_id)) byFlag.set(t.flag_id, []);
    byFlag.get(t.flag_id).push(t);
  }
  const out = {};
  for (const flag of flags) out[flag.key] = resolveFlag(flag, byFlag.get(flag.id) ?? [], userId);
  return out;
}

// ---------- shapes / listings (admin API + /admin page) ----------

function flagShape(f) {
  return {
    id: f.id,
    key: f.key,
    description: f.description ?? null,
    default_enabled: f.default_enabled === 1,
    created_at: f.created_at,
    updated_at: f.updated_at,
  };
}

function targetShape(t) {
  return {
    id: t.id,
    flag_id: t.flag_id,
    target_type: t.target_type,
    user_id: t.user_id ?? null,
    user_email: t.user_email ?? null,
    group_id: t.group_id ?? null,
    group_name: t.group_name ?? null,
    percent: t.percent ?? null,
    enabled: t.enabled === 1,
  };
}

// Bounded like every list (A8, #78): the page window applies to
// FLAGS (each returned whole, with all its targets), so the flag ids
// are paged first and the join runs over just that page.
export async function listFlagsWithTargets(db, page = {}) {
  const { limit, offset } = pageParams(page);
  const flagIds = await all(
    db,
    "SELECT id FROM core_flags ORDER BY key LIMIT ? OFFSET ?",
    limit, offset,
  );
  if (flagIds.length === 0) return [];
  const ids = flagIds.map((r) => r.id);
  const rows = await all(
    db,
    `SELECT f.id AS f_id, f.key, f.description, f.default_enabled,
            f.created_at AS f_created_at, f.updated_at AS f_updated_at,
            t.id AS t_id, t.target_type, t.user_id, t.group_id, t.percent, t.enabled,
            u.email AS user_email, g.name AS group_name
       FROM core_flags f
       LEFT JOIN core_flag_targets t ON t.flag_id = f.id
       LEFT JOIN core_users u ON u.id = t.user_id
       LEFT JOIN core_groups g ON g.id = t.group_id
      WHERE f.id IN (${ids.map(() => "?").join(",")})
      ORDER BY f.key, t.id`,
    ...ids,
  );
  const flags = [];
  const byId = new Map();
  for (const r of rows) {
    let entry = byId.get(r.f_id);
    if (!entry) {
      entry = {
        ...flagShape({
          id: r.f_id, key: r.key, description: r.description,
          default_enabled: r.default_enabled,
          created_at: r.f_created_at, updated_at: r.f_updated_at,
        }),
        targets: [],
      };
      byId.set(r.f_id, entry);
      flags.push(entry);
    }
    if (r.t_id !== null) {
      entry.targets.push(targetShape({
        id: r.t_id, flag_id: r.f_id, target_type: r.target_type,
        user_id: r.user_id, user_email: r.user_email,
        group_id: r.group_id, group_name: r.group_name,
        percent: r.percent, enabled: r.enabled,
      }));
    }
  }
  return flags;
}

export async function listGroupsWithMembers(db) {
  const rows = await all(
    db,
    `SELECT g.id AS g_id, g.name, g.description, g.created_at AS g_created_at,
            m.user_id, u.email AS user_email, u.name AS user_name
       FROM core_groups g
       LEFT JOIN core_group_members m ON m.group_id = g.id
       LEFT JOIN core_users u ON u.id = m.user_id
      ORDER BY g.name, u.email`,
  );
  const groups = [];
  const byId = new Map();
  for (const r of rows) {
    let entry = byId.get(r.g_id);
    if (!entry) {
      entry = {
        id: r.g_id, name: r.name, description: r.description ?? null,
        created_at: r.g_created_at, members: [],
      };
      byId.set(r.g_id, entry);
      groups.push(entry);
    }
    if (r.user_id !== null) {
      entry.members.push({ user_id: r.user_id, email: r.user_email ?? null, name: r.user_name ?? null });
    }
  }
  return groups;
}

// ---------- admin API ----------

const FLAG_KEY_RE = /^[a-z0-9:_.\-]+$/;
const FLAG_ID_PATH = /^\/api\/v1\/admin\/flags\/([^/]+)$/;
const FLAG_TARGETS_PATH = /^\/api\/v1\/admin\/flags\/([^/]+)\/targets$/;
const FLAG_TARGET_ID_PATH = /^\/api\/v1\/admin\/flags\/([^/]+)\/targets\/([^/]+)$/;
const GROUP_ID_PATH = /^\/api\/v1\/admin\/groups\/([^/]+)$/;
const GROUP_MEMBERS_PATH = /^\/api\/v1\/admin\/groups\/([^/]+)\/members$/;
const GROUP_MEMBER_ID_PATH = /^\/api\/v1\/admin\/groups\/([^/]+)\/members\/([^/]+)$/;

async function flagById(db, rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id)) return null;
  return first(db, "SELECT * FROM core_flags WHERE id = ?", id);
}

async function groupById(db, rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id)) return null;
  return first(db, "SELECT * FROM core_groups WHERE id = ?", id);
}

// A user named by user_id or email. Unknown -> 400 unknown_user.
async function resolveUser(db, body) {
  if (body.user_id !== undefined && body.user_id !== null) {
    const id = Number(body.user_id);
    if (!Number.isInteger(id)) throw badRequest("user_id must be an integer");
    const user = await first(db, "SELECT id, email, name FROM core_users WHERE id = ?", id);
    if (!user) throw new HttpError(400, "unknown_user", `no user with id ${id}`);
    return user;
  }
  if (typeof body.email === "string" && body.email.trim() !== "") {
    const email = body.email.trim().toLowerCase();
    const user = await first(db, "SELECT id, email, name FROM core_users WHERE email = ?", email);
    if (!user) throw new HttpError(400, "unknown_user", `no user with email ${email}`);
    return user;
  }
  throw badRequest("provide user_id or email");
}

function requireEnabled(body) {
  if (typeof body.enabled !== "boolean") throw badRequest("enabled must be true or false");
  return body.enabled;
}

// Dispatch for /api/v1/admin/flags* and /api/v1/admin/groups*. The
// caller (core/admin.js) has already applied requireAdmin.
export async function handleAdminFlagsApi(db, env, request, url, user, readJson) {
  const path = url.pathname;

  // ----- flags -----
  if (path === "/api/v1/admin/flags" && request.method === "GET") {
    const page = pageParams({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const flags = await listFlagsWithTargets(db, page);
    return jsonResponse(200, { flags, next_cursor: nextCursor(flags.length, page) });
  }
  if (path === "/api/v1/admin/flags" && request.method === "POST") {
    const body = await readJson(request);
    if (!body || typeof body.key !== "string" || !FLAG_KEY_RE.test(body.key) || body.key.length > 100) {
      throw badRequest("key must be 1-100 chars of lowercase letters, digits, ':', '-', '_', '.'");
    }
    let description = null;
    if (body.description !== undefined && body.description !== null) {
      if (typeof body.description !== "string") throw badRequest("description must be a string");
      description = body.description.trim() || null;
      if (description && description.length > 500) throw badRequest("description must be at most 500 characters");
    }
    let defaultEnabled = false;
    if (body.default_enabled !== undefined) {
      if (typeof body.default_enabled !== "boolean") throw badRequest("default_enabled must be true or false");
      defaultEnabled = body.default_enabled;
    }
    const existing = await first(db, "SELECT id FROM core_flags WHERE key = ?", body.key);
    if (existing) throw new HttpError(409, "flag_already_exists", `a flag with key '${body.key}' already exists`);
    const now = new Date().toISOString();
    const res = await run(
      db,
      "INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      body.key, description, defaultEnabled ? 1 : 0, now, now,
    );
    invalidateFlagDefinitions(db);
    const flag = await first(db, "SELECT * FROM core_flags WHERE id = ?", res.meta.last_row_id);
    return jsonResponse(201, { flag: { ...flagShape(flag), targets: [] } });
  }

  const targetsMatch = FLAG_TARGETS_PATH.exec(path);
  if (targetsMatch && request.method === "POST") {
    const flag = await flagById(db, decodeURIComponent(targetsMatch[1]));
    if (!flag) throw notFound("flag_not_found", "flag not found");
    const body = await readJson(request);
    if (!body || typeof body !== "object") throw badRequest("body must be an object");
    const now = new Date().toISOString();
    if (body.target_type === "user") {
      const targetUser = await resolveUser(db, body);
      const enabled = requireEnabled(body);
      const existing = await first(
        db,
        "SELECT * FROM core_flag_targets WHERE flag_id = ? AND target_type = 'user' AND user_id = ?",
        flag.id, targetUser.id,
      );
      if (existing) {
        await run(db, "UPDATE core_flag_targets SET enabled = ? WHERE id = ?", enabled ? 1 : 0, existing.id);
      } else {
        await run(
          db,
          `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
           VALUES (?, 'user', ?, NULL, NULL, ?, ?)`,
          flag.id, targetUser.id, enabled ? 1 : 0, now,
        );
      }
    } else if (body.target_type === "group") {
      const groupId = Number(body.group_id);
      if (!Number.isInteger(groupId)) throw badRequest("group_id must be an integer");
      const group = await first(db, "SELECT id FROM core_groups WHERE id = ?", groupId);
      if (!group) throw new HttpError(400, "unknown_group", `no group with id ${groupId}`);
      const enabled = requireEnabled(body);
      const existing = await first(
        db,
        "SELECT * FROM core_flag_targets WHERE flag_id = ? AND target_type = 'group' AND group_id = ?",
        flag.id, groupId,
      );
      if (existing) {
        await run(db, "UPDATE core_flag_targets SET enabled = ? WHERE id = ?", enabled ? 1 : 0, existing.id);
      } else {
        await run(
          db,
          `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
           VALUES (?, 'group', NULL, ?, NULL, ?, ?)`,
          flag.id, groupId, enabled ? 1 : 0, now,
        );
      }
    } else if (body.target_type === "percent") {
      const percent = body.percent;
      if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
        throw badRequest("percent must be an integer between 0 and 100");
      }
      // Percent targets ignore `enabled`; presence of the row with
      // percent P means P% on. Stored enabled is 1 (active).
      const existing = await first(
        db,
        "SELECT * FROM core_flag_targets WHERE flag_id = ? AND target_type = 'percent'",
        flag.id,
      );
      if (existing) {
        await run(db, "UPDATE core_flag_targets SET percent = ? WHERE id = ?", percent, existing.id);
      } else {
        await run(
          db,
          `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
           VALUES (?, 'percent', NULL, NULL, ?, 1, ?)`,
          flag.id, percent, now,
        );
      }
    } else {
      throw badRequest("target_type must be 'user', 'group', or 'percent'");
    }
    // Internal re-read after a mutation: it looks one flag up in the
    // list, so it takes the widest page explicitly rather than the
    // list default (A8, #78).
    const flags = await listFlagsWithTargets(db, { limit: PAGE_LIMIT_MAX });
    return jsonResponse(200, { flag: flags.find((f) => f.id === flag.id) });
  }

  const targetIdMatch = FLAG_TARGET_ID_PATH.exec(path);
  if (targetIdMatch && request.method === "DELETE") {
    const flag = await flagById(db, decodeURIComponent(targetIdMatch[1]));
    if (!flag) throw notFound("flag_not_found", "flag not found");
    const targetId = Number(decodeURIComponent(targetIdMatch[2]));
    const target = Number.isInteger(targetId)
      ? await first(db, "SELECT id FROM core_flag_targets WHERE id = ? AND flag_id = ?", targetId, flag.id)
      : null;
    if (!target) throw notFound("target_not_found", "target not found");
    await run(db, "DELETE FROM core_flag_targets WHERE id = ?", target.id);
    return jsonResponse(200, { ok: true });
  }

  const flagIdMatch = FLAG_ID_PATH.exec(path);
  if (flagIdMatch && request.method === "PATCH") {
    const flag = await flagById(db, decodeURIComponent(flagIdMatch[1]));
    if (!flag) throw notFound("flag_not_found", "flag not found");
    const body = await readJson(request);
    if (!body || typeof body !== "object") throw badRequest("body must be an object");
    let description = flag.description;
    let defaultEnabled = flag.default_enabled === 1;
    if (body.description !== undefined) {
      if (body.description !== null && typeof body.description !== "string") {
        throw badRequest("description must be a string or null");
      }
      description = typeof body.description === "string" ? body.description.trim() || null : null;
      if (description && description.length > 500) throw badRequest("description must be at most 500 characters");
    }
    if (body.default_enabled !== undefined) {
      if (typeof body.default_enabled !== "boolean") throw badRequest("default_enabled must be true or false");
      defaultEnabled = body.default_enabled;
    }
    await run(
      db,
      "UPDATE core_flags SET description = ?, default_enabled = ?, updated_at = ? WHERE id = ?",
      description, defaultEnabled ? 1 : 0, new Date().toISOString(), flag.id,
    );
    invalidateFlagDefinitions(db);
    // Internal re-read after a mutation: it looks one flag up in the
    // list, so it takes the widest page explicitly rather than the
    // list default (A8, #78).
    const flags = await listFlagsWithTargets(db, { limit: PAGE_LIMIT_MAX });
    return jsonResponse(200, { flag: flags.find((f) => f.id === flag.id) });
  }
  if (flagIdMatch && request.method === "DELETE") {
    const flag = await flagById(db, decodeURIComponent(flagIdMatch[1]));
    if (!flag) throw notFound("flag_not_found", "flag not found");
    // The flag and its targets are deleted together, atomically (A6, #59).
    await batch(db, [
      db.prepare("DELETE FROM core_flag_targets WHERE flag_id = ?").bind(flag.id),
      db.prepare("DELETE FROM core_flags WHERE id = ?").bind(flag.id),
    ]);
    invalidateFlagDefinitions(db);
    return jsonResponse(200, { ok: true });
  }

  // ----- groups -----
  if (path === "/api/v1/admin/groups" && request.method === "GET") {
    return jsonResponse(200, { groups: await listGroupsWithMembers(db) });
  }
  if (path === "/api/v1/admin/groups" && request.method === "POST") {
    const body = await readJson(request);
    if (!body || typeof body.name !== "string" || body.name.trim() === "" || body.name.trim().length > 100) {
      throw badRequest("name must be a string of 1-100 characters");
    }
    const name = body.name.trim();
    let description = null;
    if (body.description !== undefined && body.description !== null) {
      if (typeof body.description !== "string") throw badRequest("description must be a string");
      description = body.description.trim() || null;
      if (description && description.length > 500) throw badRequest("description must be at most 500 characters");
    }
    const existing = await first(db, "SELECT id FROM core_groups WHERE name = ?", name);
    if (existing) throw new HttpError(409, "group_already_exists", `a group named '${name}' already exists`);
    const res = await run(
      db,
      "INSERT INTO core_groups (name, description, created_at) VALUES (?, ?, ?)",
      name, description, new Date().toISOString(),
    );
    const group = await first(db, "SELECT * FROM core_groups WHERE id = ?", res.meta.last_row_id);
    return jsonResponse(201, {
      group: {
        id: group.id, name: group.name, description: group.description ?? null,
        created_at: group.created_at, members: [],
      },
    });
  }

  const memberIdMatch = GROUP_MEMBER_ID_PATH.exec(path);
  if (memberIdMatch && request.method === "DELETE") {
    const group = await groupById(db, decodeURIComponent(memberIdMatch[1]));
    if (!group) throw notFound("group_not_found", "group not found");
    const userId = Number(decodeURIComponent(memberIdMatch[2]));
    const member = Number.isInteger(userId)
      ? await first(db, "SELECT group_id FROM core_group_members WHERE group_id = ? AND user_id = ?", group.id, userId)
      : null;
    if (!member) throw notFound("member_not_found", "member not found");
    await run(db, "DELETE FROM core_group_members WHERE group_id = ? AND user_id = ?", group.id, userId);
    return jsonResponse(200, { ok: true });
  }

  const membersMatch = GROUP_MEMBERS_PATH.exec(path);
  if (membersMatch && request.method === "POST") {
    const group = await groupById(db, decodeURIComponent(membersMatch[1]));
    if (!group) throw notFound("group_not_found", "group not found");
    const body = await readJson(request);
    if (!body || typeof body !== "object") throw badRequest("body must be an object");
    const member = await resolveUser(db, body);
    await run(
      db,
      "INSERT INTO core_group_members (group_id, user_id) VALUES (?, ?) ON CONFLICT(group_id, user_id) DO NOTHING",
      group.id, member.id,
    );
    const groups = await listGroupsWithMembers(db);
    return jsonResponse(200, { group: groups.find((g) => g.id === group.id) });
  }

  const groupIdMatch = GROUP_ID_PATH.exec(path);
  if (groupIdMatch && request.method === "DELETE") {
    const group = await groupById(db, decodeURIComponent(groupIdMatch[1]));
    if (!group) throw notFound("group_not_found", "group not found");
    // Deleting a group removes its memberships and every flag target
    // that points at it (spec); the flags themselves survive. All
    // three deletes commit together or not at all (A6, #59).
    await batch(db, [
      db.prepare("DELETE FROM core_flag_targets WHERE target_type = 'group' AND group_id = ?").bind(group.id),
      db.prepare("DELETE FROM core_group_members WHERE group_id = ?").bind(group.id),
      db.prepare("DELETE FROM core_groups WHERE id = ?").bind(group.id),
    ]);
    return jsonResponse(200, { ok: true });
  }

  throw notFound("route_not_found", "route not found");
}
