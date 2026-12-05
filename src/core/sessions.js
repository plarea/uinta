// Browser sessions: how the account pages (/connect, /tools) recognize a
// signed-in user. Magic-link verify (core/magic-links.js) creates a
// session on success and sets the cookie; everything else only resolves
// or revokes.
//
//   - Cookie: `tb_session`, HttpOnly, Secure, SameSite=Lax, Path=/,
//     30-day Max-Age. The cookie value is a random token (`ts_` + 64 hex,
//     same construction as the other token types); only its SHA-256 hash
//     is stored in core_sessions, exactly like core_api_tokens.
//   - A session is a page credential, not an API credential: it is only
//     accepted by the account endpoints (see authenticateAny in app.js),
//     and non-GET requests made with it must carry the X-Toolbox-Page
//     header as a CSRF guard. Bearer tokens are unaffected.
//
// `next` validation for the magic-link continuation also lives here:
// after sign-in the browser may be sent back to where the flow started
// (a page, or an in-flight OAuth authorize request), but only ever to an
// allowlisted same-origin path — never to an external URL.

import { all, first, run } from "./db.js";
import { sha256Hex } from "./auth.js";
import { pageParams } from "./pagination.js";

export const SESSION_COOKIE = "tb_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PAGE_HEADER = "x-toolbox-page";

// Same-origin paths a magic link may continue to after verify. The
// authorize path is what lets an OAuth sign-in round trip land back on
// the consent page; its query string (the whole authorize request) is
// preserved.
const NEXT_ALLOWED_PATHS = new Set(["/tools", "/connect", "/account", "/oauth/authorize"]);

// Validate a user-supplied continuation target. Returns the normalized
// "path + query" string, or null when the value is not an allowlisted
// same-origin path. Anything suspicious (protocol-relative //host,
// absolute URLs, backslashes, non-allowlisted paths) is simply ignored
// by callers — never an error.
export function validateNextPath(next) {
  if (typeof next !== "string" || next.length === 0 || next.length > 4096) return null;
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return null;
  let url;
  try {
    url = new URL(next, "https://toolbox.txe.app");
  } catch {
    return null;
  }
  if (url.origin !== "https://toolbox.txe.app") return null;
  if (!NEXT_ALLOWED_PATHS.has(url.pathname)) return null;
  return url.pathname + url.search;
}

// Create a session for a user. Returns the plaintext token (for the
// cookie) — it is never stored or shown anywhere else.
export async function createSession(db, userId) {
  const token = `ts_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await run(
    db,
    `INSERT INTO core_sessions (id, user_id, token_hash, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
    crypto.randomUUID(), userId, await sha256Hex(token), now.toISOString(), expiresAt,
  );
  return { token, expiresAt };
}

export function sessionCookieHeader(token) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function clearSessionCookieHeader() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

// Extract the session token from a request's Cookie header, or null.
export function sessionTokenFromRequest(request) {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return value || null;
    }
  }
  return null;
}

// Resolve the request's session cookie to { session, user }, or null
// when there is no cookie, the token is unknown, or the session is
// revoked or expired.
export async function resolveSession(db, request) {
  const token = sessionTokenFromRequest(request);
  if (!token) return null;
  const row = await first(
    db,
    `SELECT s.id AS session_id, s.expires_at AS expires_at,
            u.id AS id, u.name AS name, u.email AS email, u.is_admin AS is_admin
       FROM core_sessions s JOIN core_users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL`,
    await sha256Hex(token),
  );
  if (!row) return null;
  if (row.expires_at <= new Date().toISOString()) return null;
  return {
    session: { id: row.session_id, expiresAt: row.expires_at },
    user: { id: row.id, name: row.name, email: row.email, is_admin: row.is_admin },
  };
}

// A user's live sessions (not revoked, not expired), newest first, for
// the account page. Only id and timestamps are selected — the token
// hash never leaves this module. Bounded like every list (A8, #78):
// pageParams applies the shared default 50 / max 200 window.
export async function listUserSessions(db, userId, page = {}) {
  const { limit, offset } = pageParams(page);
  const rows = await all(
    db,
    `SELECT id, created_at, expires_at FROM core_sessions
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    userId, new Date().toISOString(), limit, offset,
  );
  return rows.map((r) => ({ id: r.id, created_at: r.created_at, expires_at: r.expires_at }));
}

// Revoke one of the user's own sessions by id. Returns true when a
// live session of this user was revoked; false when no such session
// exists for this user (indistinguishable from nonexistent, so
// cross-tenant probing learns nothing — same rule as token revoke).
export async function revokeUserSession(db, userId, sessionId) {
  const res = await run(
    db,
    `UPDATE core_sessions SET revoked_at = ?
      WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    new Date().toISOString(), sessionId, userId,
  );
  return (res.meta?.changes ?? 0) === 1;
}

// Revoke every live session of the user ("sign out everywhere").
// Returns how many sessions were revoked.
export async function revokeAllUserSessions(db, userId) {
  const res = await run(
    db,
    "UPDATE core_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    new Date().toISOString(), userId,
  );
  return res.meta?.changes ?? 0;
}

// Revoke the session carried by this request (logout). Returns true
// when a live session was revoked.
export async function revokeSession(db, request) {
  const token = sessionTokenFromRequest(request);
  if (!token) return false;
  const res = await run(
    db,
    "UPDATE core_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    new Date().toISOString(), await sha256Hex(token),
  );
  return (res.meta?.changes ?? 0) === 1;
}
