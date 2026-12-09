// Magic-link sign-in: the product's auth UX. No passwords anywhere.
//
//   POST /auth/magic-link { email }  -> always the same generic 200 for
//      any well-formed email (no account enumeration). Creates a
//      single-use link (15-minute expiry, only its SHA-256 hash stored
//      in core_magic_links) and emails it. Rate limits: 5 links per
//      email per hour, 20 per request IP per hour; over the limit the
//      response is still the generic 200, but nothing is created/sent.
//   GET /auth/verify?token=...       -> VALIDATES the link WITHOUT claiming
//      it and renders a "Continue signing in as <email>" page with a POST
//      form (JSON clients get {ok, email} instead). Any number of GETs
//      leave the link redeemable: mail scanners (Outlook Safe Links,
//      Mimecast, ...) pre-fetch GET links, so GET must never consume
//      the link or hand out a session. Mirrors GET /invite/<token>.
//   POST /auth/verify { token }      -> claims the link atomically (single
//      use), find-or-creates the user by email, and issues a normal API
//      token (core/auth.js issueToken, label "magic-link") shown exactly
//      once: an HTML page by default, or JSON when the request asks for
//      JSON (Accept: application/json). The token is read from a form
//      field (application/x-www-form-urlencoded, what the GET page
//      posts) or a JSON body ({"token": "ml_..."}). authenticate() is
//      unchanged: it only ever resolves token -> user, no matter how the
//      token was issued. POST ALSO creates a browser session
//      (core/sessions.js) and sets its cookie, and — when the link was
//      requested with a valid `next` continuation — redirects there
//      instead of showing the token page.
//   POST /auth/magic-link accepts an optional `next` (same-origin
//      allowlisted path, see sessions.js validateNextPath), stored on
//      the row. It never changes the generic response.
//
// Email goes through the Cloudflare Email Sending binding (env.EMAIL,
// see wrangler.toml). Without the binding the link is logged to the
// console instead, but ONLY in local dev (mayLogSignInLinks below);
// anywhere else a loud error without the link is logged. The token
// NEVER appears in an API response.

import { first, run, all } from "./db.js";
import { findOrCreateUserByEmail, findUserByEmail, mintToken, sha256Hex } from "./auth.js";
import { createSession, sessionCookieHeader, validateNextPath } from "./sessions.js";
import { getSettings, promoteAdminIfMatches } from "./observability.js";
import { flowIdFromNext, logAuthFlowStep } from "./auth-flow-log.js";
import { recordOutboxMessage, testOutboxEnabled } from "./test-outbox.js";
import { DEFAULT_AUTH_SENDER_EMAIL, readAppBaseUrl, readAuthSenderEmail, readClientIp, readEmailConfigured, readMayLogSignInLinks } from "./config.js";
import { badRequest, jsonResponse } from "./errors.js";
import { isCrossOrigin } from "./origin.js";
import { pageShell } from "./page-style.js";

export const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;
export const MAGIC_LINK_PER_EMAIL_PER_HOUR = 5;
export const MAGIC_LINK_PER_IP_PER_HOUR = 20;
// Tokens issued at sign-in (only ever when the token is displayed) are
// not forever: they expire after this long.
export const MAGIC_LINK_TOKEN_TTL_DAYS = 90;

// Default sender address for sign-in mail; overridable via the
// AUTH_SENDER_EMAIL var (read through core/config.js).
export const FROM_EMAIL = DEFAULT_AUTH_SENDER_EMAIL;

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function htmlResponse(status, body) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

// This deployment's own origin, for absolute links. APP_BASE_URL is
// required (core/config.js): there is no production fallback (#80).
export function baseUrl(env) {
  return readAppBaseUrl(env);
}

// Whether a sign-in or invite link may be written to the console when
// the EMAIL binding is missing (issue #79). Only for a local
// APP_BASE_URL, or with the explicit ALLOW_LOG_SIGNIN_LINKS=1 opt-in:
// deployed Workers ship console output to Workers Logs, and a missing
// binding there must not turn the logs into a store of live links.
export function mayLogSignInLinks(env) {
  return readMayLogSignInLinks(env);
}

// Whether the EMAIL send_email binding is present (the same test the
// senders use). Surfaced on the admin overview so a missing binding is
// visible instead of mail silently not arriving (issue #79).
export function emailDeliveryConfigured(env) {
  return readEmailConfigured(env);
}

// Send the sign-in email via the EMAIL send_email binding when present;
// otherwise log the link for copy-paste in local dev only (see
// mayLogSignInLinks), or a loud error without it anywhere else.
// Never throws for a missing binding. Returns whether the email was
// actually handed to the binding (false = not delivered), so the
// caller can log the delivery outcome honestly (#178). When
// TEST_OUTBOX=1 (staging only, issue #23) a copy is also stored in
// core_test_outbox so the smoke suite can complete this real flow
// deterministically.
export async function sendMagicLinkEmail(env, email, link, db = null) {
  const text = [
    "Sign in to Toolbox",
    "",
    "Open this link, then confirm to sign in:",
    "",
    link,
    "",
    "The link expires in 15 minutes and can only be used once.",
    "If you did not request it, you can ignore this email.",
    "",
  ].join("\n");
  const html = `<!doctype html>
<html><body style="font-family: system-ui, sans-serif; line-height: 1.5;">
<h1 style="font-size: 1.25rem;">Sign in to Toolbox</h1>
<p>Open this link, then confirm to sign in:</p>
<p><a href="${escapeHtml(link)}">Sign in to Toolbox</a></p>
<p>The link expires in 15 minutes and can only be used once.<br>
If you did not request it, you can ignore this email.</p>
</body></html>`;
  if (db && testOutboxEnabled(env)) {
    // Staging smoke support: store a copy for /__test__/outbox. A
    // failure here must not affect the real send below.
    try {
      await recordOutboxMessage(db, { to: email, subject: "Your Toolbox sign-in link", body: text });
    } catch (err) {
      console.error(`[magic-link] test outbox write failed: ${err?.message ?? err}`);
    }
  }
  if (env?.EMAIL && typeof env.EMAIL.send === "function") {
    await env.EMAIL.send({
      from: { email: readAuthSenderEmail(env), name: "Toolbox" },
      to: email,
      subject: "Your Toolbox sign-in link",
      text,
      html,
    });
    return true;
  }
  if (mayLogSignInLinks(env)) {
    console.log(`[magic-link] EMAIL binding not configured; sign-in link for ${email}: ${link}`);
  } else {
    console.error("[magic-link] EMAIL binding not configured: sign-in email NOT sent. Configure the send_email binding EMAIL.");
  }
  return false;
}

// Columns countSince may filter on. The column name is interpolated
// into the SQL (identifiers cannot be bound), so it is checked against
// this allowlist and anything else throws (issue #90).
const COUNT_SINCE_COLUMNS = new Set(["email", "request_ip"]);

export async function countSince(db, column, value, sinceIso) {
  if (!COUNT_SINCE_COLUMNS.has(column)) {
    throw new Error(`countSince: column not allowed: ${String(column)}`);
  }
  if (value === null || value === undefined) return 0;
  const rows = await all(
    db,
    `SELECT COUNT(*) AS n FROM core_magic_links WHERE ${column} = ? AND created_at > ?`,
    value, sinceIso,
  );
  return rows[0]?.n ?? 0;
}

// POST /auth/magic-link handler (public, like /health).
export async function handleMagicLinkRequest(db, env, request) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw badRequest("email must be a valid email address");
  }
  // Optional continuation: where the browser should land after verify
  // (e.g. back on /connect, or on an in-flight /oauth/authorize request).
  // Validated against the same-origin allowlist; anything else is
  // silently dropped — it must never change the generic response.
  const next = validateNextPath(typeof body?.next === "string" ? body.next : null);
  // Flow correlation (#178): when this link continues an OAuth
  // authorize flow, the flow id rides inside `next`. The email itself
  // is never logged (core/auth-flow-log.js).
  const flowId = flowIdFromNext(next);

  const ip = readClientIp(request, env);
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();

  const perEmail = await countSince(db, "email", email, hourAgo);
  const perIp = await countSince(db, "request_ip", ip, hourAgo);
  if (perEmail >= MAGIC_LINK_PER_EMAIL_PER_HOUR || perIp >= MAGIC_LINK_PER_IP_PER_HOUR) {
    // Over the limit: same generic response, but create and send nothing.
    if (flowId) logAuthFlowStep("magic_link_requested", { flow_id: flowId, outcome: "rate_limited" });
    return jsonResponse(200, { ok: true });
  }

  const token = `ml_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  await run(
    db,
    `INSERT INTO core_magic_links (id, email, token_hash, created_at, expires_at, used_at, request_ip, next)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    crypto.randomUUID(), email, await sha256Hex(token), now.toISOString(),
    new Date(now.getTime() + MAGIC_LINK_TTL_MS).toISOString(), ip, next,
  );

  const link = `${baseUrl(env)}/auth/verify?token=${token}`;
  let sendOutcome = "sent";
  try {
    // A missing binding does not throw (see sendMagicLinkEmail): it
    // returns false, which is its own outcome — the link exists but
    // no email ever left.
    if (!(await sendMagicLinkEmail(env, email, link, db))) sendOutcome = "not_sent";
  } catch (err) {
    // Delivery failure must not change the response (it would leak
    // account/system state); the user can simply request another link.
    // It MUST change the flow log line, though: a failed delivery
    // followed by silence is the silent-drop case the trace exists to
    // distinguish from "user abandoned the flow" (#178).
    sendOutcome = "send_failed";
    console.error(`[magic-link] failed to send sign-in email: ${err?.message ?? err}`);
  }
  if (flowId) logAuthFlowStep("magic_link_requested", { flow_id: flowId, outcome: sendOutcome });
  return jsonResponse(200, { ok: true });
}

function verifyErrorPage(wantsJson) {
  if (wantsJson) {
    return jsonResponse(400, {
      error: { code: "invalid_magic_link", message: "sign-in link is invalid or expired" },
    });
  }
  return htmlResponse(400, pageShell({
    title: "Toolbox sign-in",
    content: `
<h1>Sign-in link invalid or expired</h1>
<p>This sign-in link is invalid or has expired. Sign-in links expire after
15 minutes and can only be used once.</p>
<p>Request a fresh link and try again.</p>`,
  }));
}

function crossOriginPage(wantsJson) {
  if (wantsJson) {
    return jsonResponse(403, {
      error: { code: "csrf_check_failed", message: "cross-origin requests are not allowed" },
    });
  }
  return htmlResponse(403, pageShell({
    title: "Toolbox sign-in",
    content: `
<h1>Request refused</h1>
<p>This request did not come from the Toolbox sign-in page. Open your
sign-in link and use its button.</p>`,
  }));
}

// The signups kill switch (core_settings signups_enabled) is on and
// this email has no account: creation is refused. Existing users are
// never affected — they resolve before this page can be reached.
function signupsDisabledPage(wantsJson) {
  if (wantsJson) {
    return jsonResponse(403, {
      error: { code: "signups_disabled", message: "signups are currently disabled" },
    });
  }
  return htmlResponse(403, pageShell({
    title: "Toolbox sign-in",
    content: `
<h1>Signups are closed</h1>
<p>Toolbox is not accepting new accounts right now. If you already have
an account, sign in with the email address you used before.</p>`,
  }));
}

// The pending (unused, unexpired) link row for a plaintext token, or
// null for every unusable case (unknown, used, expired): the caller
// shows one generic error for all of them (no oracle detail).
async function pendingLinkForToken(db, token) {
  if (!token) return null;
  const row = await first(db, "SELECT * FROM core_magic_links WHERE token_hash = ?", await sha256Hex(token));
  if (!row || row.used_at !== null || row.expires_at <= new Date().toISOString()) return null;
  return row;
}

export function wantsJsonResponse(request) {
  return (request.headers.get("accept") ?? "").includes("application/json");
}

// Verify pages carry a credential in the URL (GET) or mint one (POST):
// never cache them, and never leak the URL as a Referer.
// `referrer` is "same-origin" only for the confirmation page that posts a
// form back (see security-headers.js), so its POST carries a real Origin.
function noStore(res, referrer = "no-referrer") {
  res.headers.set("cache-control", "no-store");
  res.headers.set("referrer-policy", referrer);
  return res;
}

// GET /auth/verify handler (public, like /health). VALIDATES the link
// without claiming it, so a mail scanner's pre-fetch (or any number of
// GETs) leaves it redeemable; the claim happens on POST /auth/verify.
// Renders a confirmation page with a POST form, or JSON ({ ok, email })
// when the request asks for JSON.
async function showMagicLinkConfirm(db, request) {
  const url = new URL(request.url);
  const wantsJson = wantsJsonResponse(request);
  const token = url.searchParams.get("token") ?? "";
  const row = await pendingLinkForToken(db, token);
  if (!row) return noStore(verifyErrorPage(wantsJson));
  if (wantsJson) {
    return noStore(jsonResponse(200, {
      ok: true,
      email: row.email,
      redeem: { method: "POST", path: "/auth/verify" },
    }));
  }
  return noStore(htmlResponse(200, pageShell({
    title: "Toolbox sign-in",
    content: `
<h1>Continue signing in</h1>
<p>Sign in to Toolbox as <strong>${escapeHtml(row.email)}</strong>.</p>
<form method="post" action="/auth/verify">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<p><button class="primary" type="submit">Continue signing in as ${escapeHtml(row.email)}</button></p>
</form>
<p class="muted">This link expires in 15 minutes and can only be used once.
If you did not request it, close this page.</p>`,
  })), "same-origin");
}

// The token from a POST /auth/verify body: a form field (the GET page's
// form) or JSON. Anything unreadable is just "no token".
async function tokenFromBody(request) {
  try {
    const type = request.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      const body = await request.json();
      return typeof body?.token === "string" ? body.token : "";
    }
    const value = (await request.formData()).get("token");
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

// Mint the sign-in API token for a response that DISPLAYS it (the JSON
// response and the no-`next` token page). Never call this on a path
// that does not show the plaintext.
async function mintDisplayedToken(db, userId) {
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { token } = await mintToken(db, userId, "magic-link", { expiresAt });
  return { token, expiresAt };
}

// POST /auth/verify handler (public; the link token is the credential).
// Claims the link atomically, then signs the user in. Returns an HTML
// page by default, or JSON when the request asks for JSON. A brand-new
// user gets the calories module enabled by default (registry.setEnabled)
// so their first tools/list is not empty; an existing user's toggles
// are never touched here.
async function handleMagicLinkRedeem(db, request, registry, env) {
  // A form POST from another origin must not sign anyone in (#87): an
  // attacker could otherwise log the victim into the attacker's account.
  // Refused before the token is looked up, so the link stays usable.
  if (isCrossOrigin(request, env, { refuseOpaqueOrigin: true })) return noStore(crossOriginPage(wantsJsonResponse(request)));
  return noStore(await redeemMagicLink(db, request, registry, env));
}

// Entry point for /auth/verify (public): GET validates and shows the
// confirmation page, POST redeems. One export so the router needs only
// a method check, not a second handler.
export async function handleMagicLinkVerify(db, request, registry, env = {}) {
  return request.method === "POST"
    ? handleMagicLinkRedeem(db, request, registry, env)
    : showMagicLinkConfirm(db, request);
}

async function redeemMagicLink(db, request, registry, env) {
  const wantsJson = wantsJsonResponse(request);
  const token = await tokenFromBody(request);
  const row = await pendingLinkForToken(db, token);
  if (!row) {
    // pendingLinkForToken filters out expired and already-used links,
    // which are the two most common verify failures. Recover the dead
    // row by hash so the attempt still closes the flow's trace (#178);
    // without a line it reads as an abandoned flow. The response is
    // the same generic error either way.
    if (token) {
      const dead = await first(db, "SELECT used_at, next FROM core_magic_links WHERE token_hash = ?", await sha256Hex(token));
      const deadFlowId = flowIdFromNext(dead?.next);
      if (deadFlowId) {
        logAuthFlowStep("magic_link_verified", { flow_id: deadFlowId, outcome: dead.used_at ? "already_used" : "expired" });
      }
    }
    return verifyErrorPage(wantsJson);
  }
  const nowIso = new Date().toISOString();
  // Flow correlation (#178): from here the flow id is known (it rides
  // in the link's `next`), so every exit — success or refusal — gets
  // its line. A refusal with no line would read as abandonment. The
  // one gap is a throw past this point, which still surfaces as a
  // platform-level exception under the same request trace.
  const flowId = flowIdFromNext(row.next);

  // Single use: claim the link atomically; if someone else claimed it
  // first, the update touches no rows and the link is dead.
  const claimed = await run(
    db,
    "UPDATE core_magic_links SET used_at = ? WHERE id = ? AND used_at IS NULL",
    nowIso, row.id,
  );
  if ((claimed.meta?.changes ?? 0) !== 1) {
    if (flowId) logAuthFlowStep("magic_link_verified", { flow_id: flowId, outcome: "already_claimed" });
    return verifyErrorPage(wantsJson);
  }

  let user = await findUserByEmail(db, row.email);
  if (!user) {
    // Kill switch: with signups disabled, a magic link for a new email
    // is refused here — the one place accounts come into existence.
    // (The link itself is already claimed; the user can retry once
    // signups reopen, with a fresh link.)
    // Entitlement exception (issue #15): a pending invite for this
    // email is a signup entitlement, so creation is allowed even with
    // open signups off — invites always work; signups_enabled governs
    // only uninvited signups. The predicate matches
    // findPendingInviteForEmail in core/invites.js, inlined here to
    // keep the two modules out of an import cycle.
    const settings = await getSettings(db);
    if (settings.signups_enabled !== "true") {
      const invite = await first(
        db,
        `SELECT id FROM core_invites
          WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
          LIMIT 1`,
        row.email, nowIso,
      );
      if (!invite) {
        if (flowId) logAuthFlowStep("magic_link_verified", { flow_id: flowId, outcome: "signups_disabled" });
        return signupsDisabledPage(wantsJson);
      }
    }
    // Race-safe (#48): a concurrent verify or invite accept for the
    // same email may create the account first; then this resolves to
    // that account and `created` is false.
    const result = await findOrCreateUserByEmail(db, { name: row.email.split("@")[0], email: row.email });
    user = result.user;
    // Brand-new user only: enable calories by default. This runs exactly
    // once per user (for the caller that created it); later verifies
    // skip it, so a module the user has since disabled is never
    // silently re-enabled.
    if (result.created && registry) await registry.setEnabled(db, user.id, "calories", true);
  }
  // The account whose email matches ADMIN_EMAIL is the owner: promote
  // it to admin at sign-in (covers both first creation and later
  // sign-ins after the var is set). No-op when the var is unset.
  user = await promoteAdminIfMatches(db, user, env);

  // Spend any pending invite for this email (#147): the person has just
  // proved they own the address, so the invite has done its job. Left
  // pending, its 30-day token (a URL that Workers Logs records) would
  // keep working as a sign-in credential for this now-real account.
  // One atomic statement; same predicate as findPendingInviteForEmail
  // in core/invites.js, inlined to stay out of an import cycle.
  await run(
    db,
    `UPDATE core_invites SET accepted_at = ?, accepted_user_id = ?
      WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    nowIso, user.id, row.email, nowIso,
  );

  // Sign the browser in: a session cookie lets the account pages
  // (/connect, /tools) recognize this user without a pasted token.
  const session = await createSession(db, user.id);
  const cookie = sessionCookieHeader(session.token);

  if (wantsJson) {
    const { token: apiToken, expiresAt } = await mintDisplayedToken(db, user.id);
    const res = jsonResponse(200, { ok: true, email: row.email, token: apiToken, expires_at: expiresAt });
    res.headers.set("set-cookie", cookie);
    // Flow correlation (#178): the JSON exit is a completed sign-in
    // too — without its line the trace reads as an abandoned flow.
    if (flowId) logAuthFlowStep("magic_link_verified", { flow_id: flowId, outcome: "signed_in_json" });
    return res;
  }
  // Continuation: if this link was requested with a `next`, send the
  // browser there (re-validated now; the session cookie is what the
  // destination uses). NO token is minted in that case: it would never
  // be shown, leaving a live credential nobody holds. The destination
  // page can mint one on demand.
  const next = validateNextPath(row.next);
  if (next) {
    // Flow correlation (#178): the round trip is complete — the
    // browser is heading back to the authorize URL inside `next`.
    if (flowId) logAuthFlowStep("magic_link_verified", { flow_id: flowId, outcome: "redirected_to_next" });
    return new Response(null, {
      status: 302,
      headers: { location: next, "set-cookie": cookie },
    });
  }
  const { token: apiToken, expiresAt } = await mintDisplayedToken(db, user.id);
  // Flow correlation (#178): the plain sign-in page is the last exit;
  // it gets its line like the redirect and JSON exits above.
  if (flowId) logAuthFlowStep("magic_link_verified", { flow_id: flowId, outcome: "signed_in" });
  const page = htmlResponse(200, pageShell({
    title: "Toolbox sign-in",
    content: `
<h1>You are signed in</h1>
<p>Signed in as <strong>${escapeHtml(row.email)}</strong>. Your Toolbox access token is:</p>
<pre class="token-box">${escapeHtml(apiToken)}</pre>
<p><strong>Copy this token now. It will not be shown again.</strong>
It expires on ${escapeHtml(expiresAt.slice(0, 10))}; after that, request a new
sign-in link or create a token on the tools page.</p>
<p><a href="/tools">Choose your tools</a> —
pick which Toolbox modules your assistant can use. The calories module is
enabled for new accounts; you can turn modules on or off at any time.</p>
<p>Add it to your assistant's configuration as the bearer token for the
Toolbox MCP endpoint (<code>https://toolbox.txe.app/mcp</code>), for
example as an <code>Authorization: Bearer &lt;token&gt;</code> header.
If you lose it, just request a new sign-in link.</p>`,
  }));
  page.headers.set("set-cookie", cookie);
  return page;
}
