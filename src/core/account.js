// Account self-service API (issue #26): the endpoints behind /account.
//
//   GET    /api/v1/account                    { id, email, created_at, is_admin }
//   GET    /api/v1/account/sessions           the caller's live sessions
//   DELETE /api/v1/account/sessions/<id>      revoke one of the caller's sessions
//   POST   /api/v1/account/sessions/revoke-all  sign out everywhere: every
//                                             session AND every OAuth
//                                             connection (#76)
//   GET    /api/v1/account/connections        the caller's OAuth connections
//   DELETE /api/v1/account/connections/<id>   disconnect one (revoke the grant
//                                             and its tokens; core/connections.js)
//   DELETE /api/v1/account                    hard-delete the account + all data
//
// Auth: session class only (the browser session cookie; writes need
// the X-Toolbox-Page header), enforced by app.js's route table before
// dispatch. Bearer and OAuth credentials never reach these. The tenant
// is always the authenticated user; another user's session or
// connection id reads as not found, exactly like token revoke.

import { batch, first } from "./db.js";
import { jsonResponse, notFound } from "./errors.js";
import { listConnections, revokeAllConnections, revokeConnection } from "./connections.js";
import { pageParams, nextCursor } from "./pagination.js";
import { isAdmin } from "./observability.js";
import {
  clearSessionCookieHeader, listUserSessions, revokeAllUserSessions, revokeUserSession,
} from "./sessions.js";

const SESSION_PATH = /^\/api\/v1\/account\/sessions\/([^/]+)$/;
const CONNECTION_PATH = /^\/api\/v1\/account\/connections\/([^/]+)$/;

// CORE's own user-data tables, deleted before the user row itself
// (foreign keys are enforced). Module tables are NOT listed here
// (A5, #58): each module declares its own in its definition
// (`userTables`, child-first), and the Registry aggregates them;
// deleteUserAccount deletes module tables first, then these, then
// the user row. Module tables only ever reference core_users (and
// their own parents), and core tables never reference module tables,
// so that order is FK-safe.
// core_request_log / core_usage_daily are observability metadata, but
// they are this user's data and the deletion promise is "all of it".
export const CORE_USER_DATA_TABLES = [
  "core_api_tokens", "core_sessions", "core_user_tools",
  "core_request_log", "core_usage_daily", "core_usage_counter",
  // feature flags (issue #22): the user's group memberships and the
  // flag targets that name the user. Group/percent targets name no
  // user (user_id NULL) and are not this user's data.
  "core_flag_targets", "core_group_members",
  // in-product feedback (issue #17): the user's submissions are
  // their data and die with the account, even though only the owner
  // can read them.
  "core_feedback",
];

// Tables that carry a user_id column but are deliberately NOT deleted
// with the account. The schema-guard test (tests/account.test.js)
// fails if a user_id table appears in neither the modules'
// declarations, this core list, nor this allowlist, so a future
// module cannot silently escape account deletion; an entry here needs
// a comment saying why the rows outlive the user. Currently empty:
// the shared foods cache would belong here, but it has no user_id
// column (public nutrition data), and the invites table is keyed by
// email / created_by, not user_id.
export const USER_DATA_TABLES_ALLOWLIST = [];

// OAuth grants and their access tokens live in the OAUTH_KV namespace,
// keyed by user id (workers-oauth-provider key layout):
//   grant:<userId>:<grantId>   and   token:<userId>:<grantId>:<tokenId>
// Both prefixes are enumerable with KV list, so deletion removes every
// grant and token the user holds. Returns the number of keys deleted.
// When no KV handle is available (the app running outside the OAuth
// wrapper) there is nothing enumerable to delete — grants issued by
// the provider can only exist where the provider runs, and it always
// has the KV binding.
//
// This cleanup is BEST-EFFORT, not a guarantee. KV has no transactions
// and KV list is eventually consistent, so a grant written moments
// before deletion can be missed, and a KV error stops the sweep part
// way. Failures are logged (user id and counts only) and otherwise
// swallowed: the D1 side has already committed, and a KV hiccup must
// not strand a half-deleted account. A surviving grant is still
// unusable: core_users ids can be handed to a later account, but every
// grant carries the user's immutable uid and resolution rejects a
// mismatch (#41, userForGrantProps in core/auth.js). The next refresh
// of a surviving grant answers invalid_grant, which revokes it.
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
    // Key names embed token ids, so only the error class is logged,
    // never the message.
    console.error(
      `[account] oauth_grant_cleanup_failed user_id=${userId} keys_deleted=${deleted} error=${err?.name ?? "Error"}`,
    );
  }
  return deleted;
}

// Hard-delete a user and all of their data. `registry` supplies the
// modules' declared user tables (A5, #58). Returns a summary for the
// caller (and the report/tests): how many OAuth KV keys were removed.
export async function deleteUserAccount(db, env, user, registry) {
  const tables = [...registry.userTables(), ...CORE_USER_DATA_TABLES];
  const statements = tables.map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(user.id));
  // Magic links are keyed by email, not user id.
  if (user.email) {
    statements.push(
      db.prepare("DELETE FROM core_magic_links WHERE email = ?").bind(user.email));
  }
  // Invites (L4, #53): rows naming this user as the INVITEE (by email
  // or by accepted_user_id) are the user's own data and are deleted.
  // Rows the user SENT to other people survive — a third party's
  // pending invite must not die with its sender's account — but are
  // anonymized: created_by is nulled (migration 0012) so no row keeps
  // the deleted user's id, which id reuse (H3, #41) could otherwise
  // re-point at a different, later user.
  if (user.email) {
    statements.push(
      db.prepare("DELETE FROM core_invites WHERE email = ? OR accepted_user_id = ?")
        .bind(user.email, user.id));
  } else {
    statements.push(
      db.prepare("DELETE FROM core_invites WHERE accepted_user_id = ?").bind(user.id));
  }
  statements.push(
    db.prepare("UPDATE core_invites SET created_by = NULL WHERE created_by = ?").bind(user.id));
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
// auth), used to mark the current session in the list. `registry` is
// used only by account deletion (module user tables, A5 #58).
export async function handleAccountEndpoints(db, env, request, url, user, currentSessionId, registry) {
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
    const page = pageParams({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const sessions = (await listUserSessions(db, user.id, page)).map((s) => ({
      ...s,
      current: currentSessionId !== null && s.id === currentSessionId,
    }));
    return jsonResponse(200, { sessions, next_cursor: nextCursor(sessions.length, page) });
  }

  // Sign out everywhere (decision on #76): every browser session AND
  // every OAuth connection, because someone who suspects a compromise
  // expects everything disconnected. API tokens (tb_) are NOT touched:
  // they are managed on /tools. Sessions go first (one D1 statement);
  // the grants live in KV, which has no transactions, so a failure part
  // way is reported as such (500 connections_revoke_incomplete) rather
  // than as a clean sweep. The sessions stay revoked either way.
  if (url.pathname === "/api/v1/account/sessions/revoke-all" && request.method === "POST") {
    const revoked = await revokeAllUserSessions(db, user.id);
    const connections = await revokeAllConnections(env, user);
    const res = connections.complete
      ? jsonResponse(200, { ok: true, revoked, connections_revoked: connections.revoked })
      : jsonResponse(500, {
        error: {
          code: "connections_revoke_incomplete",
          message: "every browser session was signed out, but some assistant connections could not be "
            + "disconnected; sign in again and retry",
        },
      });
    // The caller's own session is among the revoked: clear the cookie.
    res.headers.set("set-cookie", clearSessionCookieHeader());
    return res;
  }

  if (url.pathname === "/api/v1/account/connections" && request.method === "GET") {
    const body = await listConnections(db, env, user, {
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    return jsonResponse(200, body);
  }

  const connectionMatch = CONNECTION_PATH.exec(url.pathname);
  if (connectionMatch && request.method === "DELETE") {
    let grantId;
    try {
      grantId = decodeURIComponent(connectionMatch[1]);
    } catch {
      grantId = null;
    }
    if (!(await revokeConnection(db, env, user, grantId))) {
      throw notFound("connection_not_found", "connection not found");
    }
    return jsonResponse(200, { ok: true });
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
    await deleteUserAccount(db, env, user, registry);
    const res = jsonResponse(200, { ok: true });
    // The session (if any) died with the account; clear the cookie.
    res.headers.set("set-cookie", clearSessionCookieHeader());
    return res;
  }

  throw notFound("route_not_found", "route not found");
}
