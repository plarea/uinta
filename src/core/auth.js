// Auth: one clean auth point for the whole suite (REST + MCP both pass
// through authenticate()).
//
// Per-user bearer tokens. Only SHA-256 hashes are stored in
// core_api_tokens. Tokens are issued by the seed script (local dev), by
// magic-link sign-in when the token is displayed (core/magic-links.js,
// label "magic-link"), and by POST /api/v1/tokens (the account pages).
// A token may carry an optional expires_at (NULL = never expires);
// authenticate() refuses expired tokens.
//
// OAuth 2.1 (src/oauth.js) sits in front of the same app, with the
// magic link as its login step. OAuth access and refresh tokens are
// NOT stored in core_api_tokens: the OAuth provider library keeps
// them (and the grants) in its own KV namespace. oauth.js's
// resolveExternalToken only lets tb_ tokens from this table through
// the provider, with the same revoked/expiry checks as authenticate().
// Either way the result is token -> user; nothing downstream cares how
// the token was issued. See docs/tenancy-and-auth.md.

import { all, first, run } from "./db.js";
import { badRequest, unauthorized } from "./errors.js";
import { pageParams } from "./pagination.js";

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createUser(db, { id = null, name, email = null }) {
  const now = new Date().toISOString();
  if (id !== null) {
    await run(db, "INSERT INTO core_users (id, name, email, created_at) VALUES (?, ?, ?, ?)", id, name, email, now);
    return { id, name, email };
  }
  const res = await run(db, "INSERT INTO core_users (name, email, created_at) VALUES (?, ?, ?)", name, email, now);
  return { id: res.meta.last_row_id, name, email };
}

export async function issueToken(db, userId, label = "dev", options = {}) {
  const { token } = await mintToken(db, userId, label, options);
  return token;
}

// Longest expiry a caller may ask for when minting a token.
export const MAX_TOKEN_TTL_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;

// Parse the optional expiry of POST /api/v1/tokens into an ISO
// timestamp, or null for "never expires". Two mutually exclusive
// forms: `expires_in_days` (a positive integer) or `expires_at` (a
// future ISO-8601 timestamp). Throws a 400 on anything else.
export function parseTokenExpiry(body, now = new Date()) {
  const inDays = body?.expires_in_days;
  const at = body?.expires_at;
  const hasDays = inDays !== undefined && inDays !== null;
  const hasAt = at !== undefined && at !== null;
  if (!hasDays && !hasAt) return null;
  if (hasDays && hasAt) throw badRequest("give either expires_in_days or expires_at, not both");
  let expires;
  if (hasDays) {
    if (!Number.isInteger(inDays) || inDays < 1 || inDays > MAX_TOKEN_TTL_DAYS) {
      throw badRequest(`expires_in_days must be an integer from 1 to ${MAX_TOKEN_TTL_DAYS}`);
    }
    expires = new Date(now.getTime() + inDays * DAY_MS);
  } else {
    expires = typeof at === "string" ? new Date(at) : new Date(Number.NaN);
    if (Number.isNaN(expires.getTime())) throw badRequest("expires_at must be an ISO-8601 timestamp");
    if (expires.getTime() <= now.getTime()) throw badRequest("expires_at must be in the future");
    if (expires.getTime() > now.getTime() + MAX_TOKEN_TTL_DAYS * DAY_MS) {
      throw badRequest(`expires_at must be within ${MAX_TOKEN_TTL_DAYS} days`);
    }
  }
  return expires.toISOString();
}

// Mint a token and return its record alongside the plaintext. The
// plaintext is available exactly here, at issuance; only the hash is
// stored, so nothing can ever display it again. Mint only a token that
// will be shown to someone: an unshown token is a live credential
// nobody holds. options.expiresAt is an ISO timestamp or null (never).
export async function mintToken(db, userId, label = "dev", { expiresAt = null } = {}) {
  const token = `tb_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const tokenHash = await sha256Hex(token);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  await run(
    db,
    "INSERT INTO core_api_tokens (id, user_id, token_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, userId, tokenHash, label, createdAt, expiresAt,
  );
  return { id, token, label, createdAt, expiresAt };
}

// A user's tokens, newest first, WITHOUT any token material: id, label,
// timestamps only. This is all the account pages/API may ever show.
// Bounded like every list (A8, #78): pageParams applies the shared
// default 50 / max 200 window.
export async function listUserTokens(db, userId, page = {}) {
  const { limit, offset } = pageParams(page);
  const rows = await all(
    db,
    `SELECT id, label, created_at, last_used_at, revoked_at, expires_at FROM core_api_tokens
      WHERE user_id = ? ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    userId, limit, offset,
  );
  return rows.map((r) => ({
    id: r.id, label: r.label, created_at: r.created_at,
    last_used_at: r.last_used_at, revoked_at: r.revoked_at,
    expires_at: r.expires_at,
  }));
}

// Revoke one of the user's own tokens by id. Returns "revoked" (it was
// live and is now revoked), "already" (it exists for this user and was
// already revoked — revoke is idempotent), or null when no token with
// that id belongs to this user (indistinguishable from nonexistent, so
// cross-tenant probing learns nothing).
export async function revokeUserToken(db, userId, tokenId) {
  const row = await first(
    db,
    "SELECT id, revoked_at FROM core_api_tokens WHERE id = ? AND user_id = ?",
    tokenId, userId,
  );
  if (!row) return null;
  if (row.revoked_at !== null) return "already";
  await run(
    db,
    "UPDATE core_api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    new Date().toISOString(), tokenId,
  );
  return "revoked";
}

// How stale last_used_at may get before authenticate() refreshes it.
// Display data only (the Modules & tokens table); the throttle keeps
// the auth hot path from writing on every request.
export const LAST_USED_REFRESH_MS = 5 * 60 * 1000;

// Resolve the request's bearer token to a user, or throw 401.
export async function authenticate(db, request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) throw unauthorized();
  const tokenHash = await sha256Hex(match[1].trim());
  const now = new Date();
  const row = await first(
    db,
    `SELECT u.id AS id, u.name AS name, u.email AS email, u.is_admin AS is_admin,
            t.id AS token_id, t.last_used_at AS last_used_at
       FROM core_api_tokens t JOIN core_users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    tokenHash, now.toISOString(),
  );
  if (!row) throw unauthorized("invalid token");
  if (row.last_used_at === null
    || Date.parse(row.last_used_at) < now.getTime() - LAST_USED_REFRESH_MS) {
    await run(
      db,
      "UPDATE core_api_tokens SET last_used_at = ? WHERE id = ?",
      now.toISOString(), row.token_id,
    );
  }
  return { id: row.id, name: row.name, email: row.email, is_admin: row.is_admin };
}
