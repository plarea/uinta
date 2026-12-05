// OAuth connections (M9, issue #76): the assistants a user has
// connected through OAuth, listed and revoked from the account page.
//
// A connection is one grant held by @cloudflare/workers-oauth-provider
// in OAUTH_KV, together with its access and refresh tokens. Everything
// here goes through the library's helpers (env.OAUTH_PROVIDER, which the
// provider injects into the env of every request it routes to the app):
//
//   listUserGrants(userId, { limit, cursor })  grant summaries, no token
//                                              material, no props
//   lookupClient(clientId)                     the client's display name
//   revokeGrant(grantId, userId)               deletes the grant and
//                                              every token under it
//
// When the app runs without the OAuth wrapper (npm run dev, most tests)
// there are no helpers and therefore no grants: the list is empty and a
// revoke is a 404.
//
// TENANCY. The library keys grants by our core_users.id. Ids can be
// reused after an account is deleted, and the KV cleanup on deletion is
// best-effort (core/account.js), so a grant under this user's id may
// have been issued to an earlier account. Such a grant can no longer be
// used (resolution checks the uid, core/auth.js), and it must not be
// shown to, or confirmed to exist for, the current holder of the id: a
// connection is the caller's only when its grant metadata names the
// caller's uid (grants issued since #76) or, for grants issued before
// the uid was added to the metadata, the caller's email (emails are
// unique and cannot be changed). Anything else reads exactly like a
// missing grant. Sign out everywhere still revokes every grant under
// the id, stale ones included: they are garbage either way.

import { first } from "./db.js";
import { badRequest } from "./errors.js";
import { pageParams } from "./pagination.js";

// Grant ids are the library's random strings (16 characters of
// [A-Za-z0-9_-]). Anything else cannot name a grant: in particular a
// ":" would step outside the user's key prefix, so it is refused
// before it reaches KV.
const GRANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

// KV list cursors are opaque and longer than our offset cursors;
// bound them anyway.
const MAX_CURSOR_LENGTH = 2048;

// The library caps a KV list page at 1000 keys; full sweeps (find one
// grant, revoke all) page at that size and stop after MAX_SWEEP_PAGES,
// far beyond any real user's connection count.
const SWEEP_PAGE = 1000;
const MAX_SWEEP_PAGES = 100;

export function oauthHelpers(env) {
  const helpers = env?.OAUTH_PROVIDER;
  if (!helpers || typeof helpers.listUserGrants !== "function" || typeof helpers.revokeGrant !== "function") {
    return null;
  }
  return helpers;
}

// What identifies the caller's own grants: the immutable uid and the
// sign-in email, read fresh from the user row.
async function ownerOf(db, user) {
  const row = await first(db, "SELECT uid, email FROM core_users WHERE id = ?", user.id);
  return { uid: row?.uid ?? null, email: row?.email ?? null };
}

export function grantBelongsTo(grant, owner) {
  const metadata = grant?.metadata;
  if (!metadata || typeof metadata !== "object") return false;
  if (typeof metadata.uid === "string" && metadata.uid.length > 0) {
    return typeof owner.uid === "string" && metadata.uid === owner.uid;
  }
  return typeof metadata.email === "string" && metadata.email.length > 0
    && typeof owner.email === "string" && owner.email.length > 0
    && metadata.email.toLowerCase() === owner.email.toLowerCase();
}

function isoFromUnix(seconds) {
  return typeof seconds === "number" && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : null;
}

// The client's display name, or null. lookupClient reads the DCR record
// from KV, or resolves a Client ID Metadata Document (a fetch the
// library caches); it throws when a CIMD document cannot be resolved.
// A name is a nicety: no failure here may fail the list.
async function clientName(helpers, clientId) {
  if (typeof helpers.lookupClient !== "function") return null;
  try {
    const client = await helpers.lookupClient(clientId);
    return typeof client?.clientName === "string" && client.clientName.length > 0 ? client.clientName : null;
  } catch {
    return null;
  }
}

// GET /api/v1/account/connections. Returns { connections, next_cursor }.
// The cursor is the KV list cursor, passed back verbatim; next_cursor is
// null only when the listing is exhausted (the library filters keys
// after the KV page is cut, so a short page does not mean the end).
// Only display fields leave this function: never the grant metadata
// (it carries the email at grant time) and never token material.
/** @param {{ limit?: string | number, cursor?: string }} [options] */
export async function listConnections(db, env, user, options = {}) {
  const { limit, cursor } = options;
  const page = pageParams({ limit });
  if (cursor !== undefined && cursor !== null && cursor !== ""
    && (typeof cursor !== "string" || cursor.length > MAX_CURSOR_LENGTH)) {
    throw badRequest("cursor is not valid");
  }
  const helpers = oauthHelpers(env);
  if (!helpers) return { connections: [], next_cursor: null };
  const owner = await ownerOf(db, user);
  const result = await helpers.listUserGrants(String(user.id), {
    limit: page.limit,
    ...(cursor ? { cursor } : {}),
  });
  const grants = (result?.items ?? []).filter((g) => grantBelongsTo(g, owner));
  const names = new Map();
  for (const g of grants) {
    if (!names.has(g.clientId)) names.set(g.clientId, clientName(helpers, g.clientId));
  }
  const connections = await Promise.all(grants.map(async (g) => ({
    id: g.id,
    client_id: g.clientId,
    client_name: await names.get(g.clientId),
    scopes: Array.isArray(g.scope) ? g.scope.filter((s) => typeof s === "string") : [],
    created_at: isoFromUnix(g.createdAt),
    expires_at: isoFromUnix(g.expiresAt),
  })));
  // Newest first, like tokens and sessions (KV lists in key order,
  // which is random for grant ids).
  connections.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id));
  return { connections, next_cursor: typeof result?.cursor === "string" && result.cursor ? result.cursor : null };
}

// Every grant summary under this user's id, all pages, collected before
// anything is revoked (revoking while paging the same prefix would move
// the cursor under the listing). `complete` is false when the page
// bound stopped the sweep before the listing ended.
async function allGrants(helpers, userId) {
  const grants = [];
  let cursor;
  for (let pages = 0; pages < MAX_SWEEP_PAGES; pages += 1) {
    const result = await helpers.listUserGrants(userId, { limit: SWEEP_PAGE, ...(cursor ? { cursor } : {}) });
    grants.push(...(result?.items ?? []));
    cursor = typeof result?.cursor === "string" && result.cursor ? result.cursor : undefined;
    if (!cursor) return { grants, complete: true };
  }
  return { grants, complete: false };
}

// DELETE /api/v1/account/connections/<grantId>. Revokes the grant and
// all of its tokens. Returns true when a grant of the caller's was
// revoked, false when the id names no grant of theirs: malformed,
// missing, another account's (under a reused id) — all the same answer,
// so a probe learns nothing. The library's revokeGrant confirms nothing
// itself (it deletes whatever keys exist), hence the lookup first.
export async function revokeConnection(db, env, user, grantId) {
  if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) return false;
  const helpers = oauthHelpers(env);
  if (!helpers) return false;
  const userId = String(user.id);
  const owner = await ownerOf(db, user);
  const grant = (await allGrants(helpers, userId)).grants.find((g) => g.id === grantId);
  if (!grant || !grantBelongsTo(grant, owner)) return false;
  await helpers.revokeGrant(grantId, userId);
  return true;
}

// Sign out everywhere (POST /api/v1/account/sessions/revoke-all) also
// disconnects every assistant: revoke every grant under this user's
// id. Returns { revoked, complete }: complete is false when listing or
// a revocation failed part way (KV has no transactions), so the caller
// never reports a clean sweep that did not happen. Errors are logged by
// class only; key names embed grant ids.
export async function revokeAllConnections(env, user) {
  const helpers = oauthHelpers(env);
  if (!helpers) return { revoked: 0, complete: true };
  const userId = String(user.id);
  let revoked = 0;
  try {
    const { grants, complete } = await allGrants(helpers, userId);
    for (const grant of grants) {
      await helpers.revokeGrant(grant.id, userId);
      revoked += 1;
    }
    return { revoked, complete };
  } catch (err) {
    console.error(
      `[account] oauth_revoke_all_failed user_id=${userId} revoked=${revoked} error=${err?.name ?? "Error"}`,
    );
    return { revoked, complete: false };
  }
}
