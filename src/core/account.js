// Account self-service API (issue #26): the endpoints behind /account.
//
//   GET    /api/v1/account                    { id, email, created_at, is_admin }
//   GET    /api/v1/account/sessions           the caller's live sessions
//   DELETE /api/v1/account/sessions/<id>      revoke one of the caller's sessions
//   POST   /api/v1/account/sessions/revoke-all  sign out everywhere
//   DELETE /api/v1/account                    hard-delete the account + all data
//
// Auth is the account-endpoint rule (bearer OR session cookie, cookie
// writes need the X-Toolbox-Page header) — enforced in app.js before
// dispatch. The tenant is always the authenticated user; another user's
// session id reads as not found, exactly like token revoke.

import { batch, first } from "./db.js";
import { jsonResponse, notFound } from "./errors.js";
import { isAdmin } from "./observability.js";
import {
  clearSessionCookieHeader, listUserSessions, revokeAllUserSessions, revokeUserSession,
} from "./sessions.js";

const SESSION_PATH = /^\/api\/v1\/account\/sessions\/([^/]+)$/;

// Every user-data table keyed by user_id, deleted before the user row
// itself (foreign keys are enforced). cal_foods_cache is deliberately
// absent: it is a shared public-nutrition cache, not user data.
// core_request_log / core_usage_daily are observability metadata, but
// they are this user's data and the deletion promise is "all of it".
export const USER_DATA_TABLES = [
  // Module tables, CHILD ROWS BEFORE THEIR PARENTS: foreign keys are
  // enforced and no FK has ON DELETE, so deleting a parent first
  // fails. task_items reference task_lists; maint_records and
  // maint_mileage_readings reference maint_assets, and maint_records
  // also reference maint_tasks.
  "cal_entries", "cal_weights", "cal_settings", "cal_idempotency",
  "task_items", "task_lists", "task_idempotency",
  "maint_records", "maint_mileage_readings", "maint_tasks", "maint_assets",
  "maint_idempotency",
  // core tables
  "core_api_tokens", "core_sessions", "core_user_tools",
  "core_request_log", "core_usage_daily",
  // feature flags (issue #22): the user's group memberships and the
  // flag targets that name the user. Group/percent targets name no
  // user (user_id NULL) and are not this user's data.
  "core_flag_targets", "core_group_members",
];

// Tables that carry a user_id column but are deliberately NOT deleted
// with the account. The schema-guard test (tests/account.test.js)
// fails if a user_id table appears in neither list, so a future
// module cannot silently escape account deletion; an entry here needs
// a comment saying why the rows outlive the user. Currently empty:
// cal_foods_cache would belong here, but it has no user_id column
// (shared public-nutrition cache), and core_invites is keyed by email
// / created_by, not user_id.
export const USER_DATA_TABLES_ALLOWLIST = [];

// OAuth grants and their access tokens live in the OAUTH_KV namespace,
// keyed by user id (workers-oauth-provider key layout):
//   grant:<userId>:<grantId>   and   token:<userId>:<grantId>:<tokenId>
// Both prefixes are enumerable with KV list, so deletion removes every
// grant and token the user holds. Returns the number of keys deleted.
// When no KV handle is available (the app running outside the OAuth
// wrapper) there is nothing enumerable to delete — grants issued by
// the provider can only exist where the provider runs, and it always
// has the KV binding. Failures are swallowed: a KV hiccup must not
// strand a half-deleted account; the rows in D1 are already gone, so a
// surviving grant resolves to no user and is useless.
async function deleteOAuthGrants(env, userId) {
  const kv = env?.OAUTH_KV;
  if (!kv || typeof kv.list !== "function" || typeof kv.delete !== "function") return 0;
  let deleted = 0;
  try {
    for (const prefix of [`grant:${userId}:`, `token:${userId}:`]) {
      let cursor;
      do {
        const page = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
        for (const key of page.keys ?? []) {
          await kv.delete(key.name);
          deleted += 1;
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
    }
  } catch (err) {
    console.error(`[account] OAuth grant cleanup for user ${userId} failed: ${err?.message ?? err}`);
  }
  return deleted;
}

// Hard-delete a user and all of their data. Returns a summary for the
// caller (and the report/tests): how many OAuth KV keys were removed.
export async function deleteUserAccount(db, env, user) {
  const statements = USER_DATA_TABLES.map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(user.id));
  // Magic links are keyed by email, not user id.
  if (user.email) {
    statements.push(
      db.prepare("DELETE FROM core_magic_links WHERE email = ?").bind(user.email));
  }
  statements.push(db.prepare("DELETE FROM core_users WHERE id = ?").bind(user.id));
  // One batch = one transaction: if any delete fails, nothing is
  // deleted (the pre-#40 code deleted table by table and stranded a
  // half-deleted account on the first FK failure).
  await batch(db, statements);
  // OAuth KV cleanup stays outside the batch — KV has no transactions
  // — and runs only once the D1 side has committed.
  const oauthKeysDeleted = await deleteOAuthGrants(env, user.id);
  return { oauthKeysDeleted };
}

// Dispatch for the /api/v1/account* endpoints. `currentSessionId` is
// the id of the session the caller authenticated with (null for bearer
// auth), used to mark the current session in the list.
export async function handleAccountEndpoints(db, env, request, url, user, currentSessionId) {
  if (url.pathname === "/api/v1/account" && request.method === "GET") {
    const row = await first(
      db,
      "SELECT id, email, created_at, is_admin FROM core_users WHERE id = ?",
      user.id,
    );
    if (!row) throw notFound("account_not_found", "account not found");
    return jsonResponse(200, {
      id: row.id,
      email: row.email,
      created_at: row.created_at,
      is_admin: isAdmin(row),
    });
  }

  if (url.pathname === "/api/v1/account/sessions" && request.method === "GET") {
    const sessions = (await listUserSessions(db, user.id)).map((s) => ({
      ...s,
      current: currentSessionId !== null && s.id === currentSessionId,
    }));
    return jsonResponse(200, { sessions });
  }

  if (url.pathname === "/api/v1/account/sessions/revoke-all" && request.method === "POST") {
    const revoked = await revokeAllUserSessions(db, user.id);
    const res = jsonResponse(200, { ok: true, revoked });
    // The caller's own session is among the revoked: clear the cookie.
    res.headers.set("set-cookie", clearSessionCookieHeader());
    return res;
  }

  const sessionMatch = SESSION_PATH.exec(url.pathname);
  if (sessionMatch && request.method === "DELETE") {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const revoked = await revokeUserSession(db, user.id, sessionId);
    if (!revoked) throw notFound("session_not_found", "session not found");
    const res = jsonResponse(200, { ok: true });
    if (currentSessionId !== null && sessionId === currentSessionId) {
      res.headers.set("set-cookie", clearSessionCookieHeader());
    }
    return res;
  }

  if (url.pathname === "/api/v1/account" && request.method === "DELETE") {
    await deleteUserAccount(db, env, user);
    const res = jsonResponse(200, { ok: true });
    // The session (if any) died with the account; clear the cookie.
    res.headers.set("set-cookie", clearSessionCookieHeader());
    return res;
  }

  throw notFound("route_not_found", "route not found");
}
