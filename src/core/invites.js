// Entitlements v1: invites (issue #15).
//
// An invite is a single-use, 30-day token emailed to one address
// (core_invites, migration 0009). Only the token's SHA-256 hash is
// stored; the plaintext travels only in the emailed link:
//
//   GET  /invite/<token>         public landing page (shared design
//                                system): the invited email and one
//                                "Accept invite and sign in" button.
//   POST /invite/<token>/accept  find-or-create the account for the
//                                invited email, mark the invite
//                                accepted, start a browser session,
//                                land on /account with a notice.
//   POST   /api/v1/admin/invites            batch create/resend
//   GET    /api/v1/admin/invites            list with derived status
//   DELETE /api/v1/admin/invites/<id>       revoke a pending invite
//   POST   /api/v1/admin/invites/<id>/resend
//
// Admin surfaces are REST + the /admin page only — NEVER MCP tools —
// and follow the admin rule (core/admin.js requireAdmin): non-admin
// 404, anonymous 401, session writes need the X-Toolbox-Page header.
//
// An invite is also a signup entitlement: while open signups are off
// (core_settings signups_enabled), magic-link verification may still
// create an account for an email holding a pending invite. That check
// lives in core/magic-links.js (a direct query, to keep this module
// out of an import cycle with it). Invites themselves always work,
// regardless of the signups switch.
//
// The public accept endpoints are rate-limited per source IP
// (in-memory, per isolate — the token is a 256-bit random value, so
// this is defense in depth against scanning, not the primary control;
// magic-link verify, the closest existing surface, is token-only too).

import { all, batch, first, run } from "./db.js";
import { findOrCreateUserByEmail, sha256Hex } from "./auth.js";
import { createSession, sessionCookieHeader } from "./sessions.js";
import { promoteAdminIfMatches } from "./observability.js";
import { badRequest, HttpError, jsonResponse, notFound } from "./errors.js";
import { pageParams, nextCursor } from "./pagination.js";
import { baseUrl, EMAIL_RE, escapeHtml, mayLogSignInLinks } from "./magic-links.js";
import { readAuthSenderEmail } from "./config.js";
import { recordOutboxMessage, testOutboxEnabled } from "./test-outbox.js";
import { htmlPage, pageShell } from "./page-style.js";
import { isCrossOrigin } from "./origin.js";
import { SETUP_LINKS, SETUP_MUSE_LINE, SETUP_MUSE_PAYLOAD } from "./setup-links.js";

export const INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const INVITE_BATCH_MAX = 100;

// ---------- status ----------

// The lifecycle is derived from the row's timestamps; there is no
// status column to drift out of sync.
export function inviteStatus(row, nowIso = new Date().toISOString()) {
  if (row.accepted_at) return "accepted";
  if (row.revoked_at) return "revoked";
  if (row.expires_at <= nowIso) return "expired";
  return "pending";
}

function inviteShape(row) {
  return {
    id: row.id,
    email: row.email,
    note: row.note ?? null,
    status: inviteStatus(row),
    created_by: row.created_by,
    created_at: row.created_at,
    expires_at: row.expires_at,
    accepted_at: row.accepted_at ?? null,
    accepted_user_id: row.accepted_user_id ?? null,
  };
}

// Bounded like every list (A8, #78): pageParams applies the shared
// default 50 / max 200 window.
export async function listInvites(db, page = {}) {
  const { limit, offset } = pageParams(page);
  const rows = await all(
    db,
    "SELECT * FROM core_invites ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
    limit, offset,
  );
  return rows.map(inviteShape);
}

// The pending invite (not accepted, not revoked, not expired) for an
// email, if one exists. Used by the batch "resent" path; the signup
// gate in magic-links.js runs the same predicate inline.
export async function findPendingInviteForEmail(db, email, nowIso = new Date().toISOString()) {
  return first(
    db,
    `SELECT * FROM core_invites
      WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1`,
    email, nowIso,
  );
}

async function findInviteByToken(db, token) {
  if (!token) return null;
  return first(db, "SELECT * FROM core_invites WHERE token_hash = ?", await sha256Hex(token));
}

// ---------- email ----------

// Send the invite email via the EMAIL send_email binding when present;
// otherwise log the link in local dev only (mayLogSignInLinks), or a
// loud error without it anywhere else. Modeled on sendMagicLinkEmail.
// When TEST_OUTBOX=1 (staging only, issue #23) a copy is also stored
// in core_test_outbox, like the sign-in mail.
export async function sendInviteEmail(env, email, link, db = null) {
  const text = [
    "You're invited to Toolbox",
    "",
    "You've been invited to join Toolbox: a set of small tools — calories,",
    "tasks, and maintenance tracking — that your AI assistant uses on your",
    "behalf, so your data lives in one place whichever assistant you use.",
    "",
    "Accept your invite and create your account:",
    "",
    link,
    "",
    "Fastest way in: let your AI set it up",
    "",
    "Once your account is created, open one of these in the assistant",
    "you use and it will walk you through connecting, step by step:",
    "",
    ...SETUP_LINKS.map((l) => `${l.name}: ${l.url}`),
    "",
    SETUP_MUSE_LINE,
    "",
    `This invite is personal to ${email} and expires in 30 days.`,
    "If you weren't expecting it, you can ignore this email.",
    "",
  ].join("\n");
  const html = `<!doctype html>
<html><body style="font-family: system-ui, sans-serif; line-height: 1.5;">
<h1 style="font-size: 1.25rem;">You're invited to Toolbox</h1>
<p>You've been invited to join Toolbox: a set of small tools — calories,
tasks, and maintenance tracking — that your AI assistant uses on your
behalf, so your data lives in one place whichever assistant you use.</p>
<p><a href="${escapeHtml(link)}">Accept your invite and create your account</a></p>
<p><strong>Fastest way in: let your AI set it up.</strong> Once your
account is created, open one of these in the assistant you use and it
will walk you through connecting, step by step:</p>
<p>${SETUP_LINKS.map((l) => `<a href="${escapeHtml(l.url)}">Set up with ${escapeHtml(l.name)}</a>`).join(" · ")}</p>
<p>On Muse? Copy the line below into it and it will set the
connection up for you:</p>
<div style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background-color: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; padding: 10px 12px;">${escapeHtml(SETUP_MUSE_PAYLOAD)}</div>
<p>This invite is personal to ${escapeHtml(email)} and expires in 30 days.<br>
If you weren't expecting it, you can ignore this email.</p>
</body></html>`;
  if (db && testOutboxEnabled(env)) {
    try {
      await recordOutboxMessage(db, { to: email, subject: "You're invited to Toolbox", body: text });
    } catch (err) {
      console.error(`[invite] test outbox write failed: ${err?.message ?? err}`);
    }
  }
  if (env?.EMAIL && typeof env.EMAIL.send === "function") {
    await env.EMAIL.send({
      from: { email: readAuthSenderEmail(env), name: "Toolbox" },
      to: email,
      subject: "You're invited to Toolbox",
      text,
      html,
    });
  } else {
    if (mayLogSignInLinks(env)) {
      console.log(`[invite] EMAIL binding not configured; invite link for ${email}: ${link}`);
    } else {
      console.error("[invite] EMAIL binding not configured: invite email NOT sent. Configure the send_email binding EMAIL.");
    }
  }
}

// ---------- issuance ----------

// Build a fresh invite row plus its INSERT as a prepared statement
// (A6, #59), so callers can commit the insert in the same atomic
// batch as the revocations it replaces. `deliver` sends the invite
// email; it runs only after the batch commits, and a delivery failure
// never fails the request (the admin can resend; the row stands).
async function prepareInvite(db, env, { email, note, createdBy }) {
  const token = `inv_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const now = new Date();
  const row = {
    id: crypto.randomUUID(),
    email,
    note: note ?? null,
    created_by: createdBy,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
    accepted_at: null,
    accepted_user_id: null,
    revoked_at: null,
  };
  const statement = db.prepare(
    `INSERT INTO core_invites
       (id, email, token_hash, note, created_by, created_at, expires_at, accepted_at, accepted_user_id, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  ).bind(row.id, email, await sha256Hex(token), row.note, row.created_by, row.created_at, row.expires_at);
  const deliver = async () => {
    const link = `${baseUrl(env)}/invite/${token}`;
    try {
      await sendInviteEmail(env, email, link, db);
    } catch (err) {
      // Same rule as magic links: a delivery failure must not fail the
      // request; the admin can resend. The invite row stands.
      console.error(`[invite] failed to send invite email: ${err?.message ?? err}`);
    }
  };
  return { row, statement, deliver };
}

// Revoke every pending invite for an email (normally at most one can
// exist, but the invariant is enforced here rather than assumed), as
// a prepared statement for batching (A6, #59).
function revokePendingStatement(db, email) {
  return db.prepare(
    `UPDATE core_invites SET revoked_at = ?
      WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
  ).bind(new Date().toISOString(), email);
}

// Issue an invite for an email that has no account: "sent" for a fresh
// invite, "resent" when a pending invite already existed (it is
// revoked and replaced with a fresh token and expiry; the old link
// dies). Returns the new row alongside the outcome.
export async function issueInvite(db, env, { email, note, createdBy }) {
  const pending = await findPendingInviteForEmail(db, email);
  const { row, statement, deliver } = await prepareInvite(db, env, { email, note, createdBy });
  // Revoke-then-replace commits atomically (A6, #59): a failure can
  // no longer leave the email with no live invite (or two).
  if (pending) {
    await batch(db, [revokePendingStatement(db, email), statement]);
  } else {
    await statement.run();
  }
  await deliver();
  return { outcome: pending ? "resent" : "sent", invite: inviteShape(row) };
}

// ---------- admin API ----------

const INVITE_ID_PATH = /^\/api\/v1\/admin\/invites\/([^/]+)$/;
const INVITE_RESEND_PATH = /^\/api\/v1\/admin\/invites\/([^/]+)\/resend$/;

// Dispatch for /api/v1/admin/invites*. The caller (core/admin.js) has
// already applied requireAdmin.
export async function handleAdminInvitesApi(db, env, request, url, user, readJson) {
  if (url.pathname === "/api/v1/admin/invites" && request.method === "POST") {
    const body = await readJson(request);
    if (!body || !Array.isArray(body.emails)) {
      throw badRequest("body must be { \"emails\": [\"...\", ...], \"note\": \"...\" }");
    }
    if (body.emails.length === 0) throw badRequest("emails must not be empty");
    if (body.emails.length > INVITE_BATCH_MAX) {
      throw badRequest(`a batch is at most ${INVITE_BATCH_MAX} emails`);
    }
    let note = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== "string") throw badRequest("note must be a string");
      note = body.note.trim() || null;
      if (note && note.length > 200) throw badRequest("note must be at most 200 characters");
    }
    // Each email is processed independently; a per-email problem is a
    // per-email outcome, never a failed batch. Processing is
    // sequential, so a duplicate inside one batch meets the pending
    // invite its first occurrence just created and takes the "resent"
    // path — the invitee ends with exactly one live link (the latest
    // email's).
    const results = [];
    for (const entry of body.emails) {
      results.push(await inviteOne(db, env, entry, note, user.id));
    }
    return jsonResponse(200, { results });
  }

  if (url.pathname === "/api/v1/admin/invites" && request.method === "GET") {
    const page = pageParams({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const invites = await listInvites(db, page);
    return jsonResponse(200, { invites, next_cursor: nextCursor(invites.length, page) });
  }

  const resendMatch = INVITE_RESEND_PATH.exec(url.pathname);
  if (resendMatch && request.method === "POST") {
    const row = await first(db, "SELECT * FROM core_invites WHERE id = ?", decodeURIComponent(resendMatch[1]));
    if (!row) throw notFound("invite_not_found", "invite not found");
    if (row.accepted_at) {
      throw new HttpError(409, "invite_already_accepted", "an accepted invite cannot be resent");
    }
    const account = await first(db, "SELECT id FROM core_users WHERE email = ?", row.email);
    if (account) {
      throw new HttpError(409, "already_registered", "that email already has an account");
    }
    // Revoke the pending invites (including this row when it is still
    // live) and issue the replacement in ONE atomic batch (A6, #59).
    const { row: fresh, statement, deliver } = await prepareInvite(db, env,
      { email: row.email, note: row.note, createdBy: user.id });
    const statements = [revokePendingStatement(db, row.email)];
    if (!row.revoked_at) {
      statements.push(db.prepare("UPDATE core_invites SET revoked_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), row.id));
    }
    statements.push(statement);
    await batch(db, statements);
    await deliver();
    return jsonResponse(200, { ok: true, outcome: "resent", invite: inviteShape(fresh) });
  }

  const idMatch = INVITE_ID_PATH.exec(url.pathname);
  if (idMatch && request.method === "DELETE") {
    const row = await first(db, "SELECT * FROM core_invites WHERE id = ?", decodeURIComponent(idMatch[1]));
    if (!row) throw notFound("invite_not_found", "invite not found");
    if (row.accepted_at) {
      throw new HttpError(409, "invite_already_accepted", "an accepted invite cannot be revoked");
    }
    if (!row.revoked_at) {
      await run(db, "UPDATE core_invites SET revoked_at = ? WHERE id = ?", new Date().toISOString(), row.id);
    }
    return jsonResponse(200, { ok: true });
  }

  throw notFound("route_not_found", "route not found");
}

async function inviteOne(db, env, entry, note, createdBy) {
  const shown = typeof entry === "string" ? entry.trim() : entry ?? null;
  const email = typeof entry === "string" ? entry.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return { email: shown, outcome: "invalid_email" };
  }
  const account = await first(db, "SELECT id FROM core_users WHERE email = ?", email);
  if (account) return { email, outcome: "already_registered" };
  const { outcome } = await issueInvite(db, env, { email, note, createdBy });
  return { email, outcome };
}

// ---------- public acceptance ----------

// Per-IP attempt budget for the public invite endpoints (see header).
export const INVITE_ATTEMPT_LIMIT = 100;
const ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
const attemptsByIp = new Map();

function attemptAllowed(ip) {
  if (!ip) return true;
  const now = Date.now();
  let rec = attemptsByIp.get(ip);
  if (!rec || now - rec.start >= ATTEMPT_WINDOW_MS) {
    rec = { start: now, count: 0 };
    attemptsByIp.set(ip, rec);
  }
  rec.count += 1;
  return rec.count <= INVITE_ATTEMPT_LIMIT;
}

function requestIp(request) {
  return request.headers.get("cf-connecting-ip")
    ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    ?? null;
}

// One generic error page for every unusable token — unknown, expired,
// revoked, and already accepted are indistinguishable, exactly like
// the magic-link verify error page.
function inviteErrorPage(status = 400) {
  return htmlPage(status, pageShell({
    title: "Toolbox — Invite",
    content: `
<h1>Invite link invalid or expired</h1>
<p>This invite link is invalid or has expired. Invites expire after
30 days and can only be used once.</p>
<p>If you were invited, ask the person who invited you to send a fresh
invite.</p>`,
  }));
}

function tooManyAttemptsPage() {
  return htmlPage(429, pageShell({
    title: "Toolbox — Invite",
    content: `
<h1>Too many attempts</h1>
<p>Too many invite links have been tried from this connection. Wait a
while and try again, or ask for a fresh invite.</p>`,
  }));
}

function crossOriginPage() {
  return htmlPage(403, pageShell({
    title: "Toolbox — Invite",
    content: `
<h1>Request refused</h1>
<p>This request did not come from the Toolbox invite page. Open your
invite link and use its button.</p>`,
  }));
}

// The pending invite for a plaintext token, or null for every unusable
// case (unknown, accepted, revoked, expired).
async function pendingInviteForToken(db, token) {
  const row = await findInviteByToken(db, token);
  if (!row || inviteStatus(row) !== "pending") return null;
  return row;
}

// GET /invite/<token>: the landing page.
export async function handleInvitePage(db, request, token) {
  if (!attemptAllowed(requestIp(request))) return tooManyAttemptsPage();
  const row = await pendingInviteForToken(db, token);
  if (!row) return inviteErrorPage();
  // Same-origin referrer policy (only this page, see security-headers.js):
  // the accept form's POST then carries a real Origin, so accept can
  // refuse Origin "null".
  const page = htmlPage(200, pageShell({
    title: "Toolbox — Invite",
    content: `
<h1>You've been invited to Toolbox</h1>
<p><strong>${escapeHtml(row.email)}</strong> has been invited to
Toolbox: a set of small tools — calories, tasks, and maintenance
tracking — that your AI assistant uses on your behalf, so your data
lives in one place whichever assistant you use.</p>
<p>Accepting creates your account and signs you in. There is no
password; after this, sign-in is by email link.</p>
<form method="post" action="/invite/${escapeHtml(token)}/accept">
<p><button class="primary" type="submit">Accept invite and sign in</button></p>
</form>
<p class="muted">This invite is personal to ${escapeHtml(row.email)},
expires on ${escapeHtml(row.expires_at.slice(0, 10))}, and can only be
used once.</p>`,
  }));
  page.headers.set("referrer-policy", "same-origin");
  return page;
}

// POST /invite/<token>/accept: find-or-create the account, claim the
// invite, start a session, land on /account. Accepted tokens are dead:
// a second accept gets the generic error page (the user signs in with
// a magic link instead).
export async function handleInviteAccept(db, env, request, registry, token) {
  // A form POST from another origin must not sign anyone in (#87).
  if (isCrossOrigin(request, env, { refuseOpaqueOrigin: true })) return crossOriginPage();
  if (!attemptAllowed(requestIp(request))) return tooManyAttemptsPage();
  const row = await pendingInviteForToken(db, token);
  if (!row) return inviteErrorPage();

  // Race-safe find-or-create (#48): a concurrent accept or magic-link
  // verify for the same email resolves to one account.
  const { user: found, created } = await findOrCreateUserByEmail(
    db, { name: row.email.split("@")[0], email: row.email });
  let user = found;
  const existed = !created;
  // Brand-new user only: enable calories by default (same rule as
  // magic-link account creation).
  if (created && registry) await registry.setEnabled(db, user.id, "calories", true);
  user = await promoteAdminIfMatches(db, user, env);

  // Claim the invite atomically; if a racing accept claimed it first,
  // this touches no rows and the token is dead.
  const claimed = await run(
    db,
    `UPDATE core_invites SET accepted_at = ?, accepted_user_id = ?
      WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
    new Date().toISOString(), user.id, row.id,
  );
  if ((claimed.meta?.changes ?? 0) !== 1) return inviteErrorPage();

  const session = await createSession(db, user.id);
  return new Response(null, {
    status: 302,
    headers: {
      location: `/account?notice=${existed ? "invite-existing" : "invite-welcome"}`,
      "set-cookie": sessionCookieHeader(session.token),
    },
  });
}
