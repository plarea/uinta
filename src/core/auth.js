// Auth: one clean auth point for the whole suite (REST + MCP both pass
// through authenticate()).
//
// Per-user bearer tokens. Only SHA-256 hashes are stored in
// core_api_tokens. Tokens are issued by the seed script (local dev) and
// by magic-link sign-in (core/magic-links.js, label "magic-link"), the
// product's auth UX.
//
// Future (directory-listed MCP clients only): an OAuth 2.1 wrapper in
// front of the same middleware, with the magic link as its login step.
// The OAuth flow will mint access tokens into core_api_tokens (label =
// grant type) and authenticate() will not need to change: it already
// resolves token -> user and nothing downstream cares how the token
// was issued. See docs/tenancy-and-auth.md.

import { first, run } from "./db.js";
import { unauthorized } from "./errors.js";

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

export async function issueToken(db, userId, label = "dev") {
  const token = `tb_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const tokenHash = await sha256Hex(token);
  await run(
    db,
    "INSERT INTO core_api_tokens (id, user_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)",
    crypto.randomUUID(), userId, tokenHash, label, new Date().toISOString(),
  );
  return token;
}

// Resolve the request's bearer token to a user, or throw 401.
export async function authenticate(db, request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) throw unauthorized();
  const tokenHash = await sha256Hex(match[1].trim());
  const row = await first(
    db,
    `SELECT u.id AS id, u.name AS name, u.email AS email
       FROM core_api_tokens t JOIN core_users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
    tokenHash,
  );
  if (!row) throw unauthorized("invalid token");
  return row;
}
