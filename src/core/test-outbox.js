// Test outbox (issue #23): the staging-only seam that makes the real
// email flows deterministically testable.
//
// Real email delivery cannot be asserted in CI, so on staging — and
// ONLY where the TEST_OUTBOX=1 var is set AND APP_BASE_URL is a staging
// or local origin (never production; see testOutboxEnabled) — the mail senders
// (core/magic-links.js, core/invites.js) additionally store a copy of
// each outgoing message in core_test_outbox, and the app registers
// GET /__test__/outbox?email=<addr> returning the latest message for
// that address. The smoke suite (scripts/smoke.mjs) then completes the
// genuine magic-link flow: request a link, read it here, redeem it.
//
// This is NOT an auth bypass and there is no test-only login: the
// production code path is exactly what gets exercised. In production
// the var is never set (the production wrangler template never
// contains TEST_OUTBOX and the deploy pipeline fails if it appears in
// a production render), so the table stays empty and the route is
// never registered — it 404s like any unknown route. On staging the
// route sits behind Cloudflare Access like everything else there.

import { first, run } from "./db.js";
import { badRequest, jsonResponse, notFound } from "./errors.js";

// Origins where the outbox may be enabled: the staging deployment, plus
// loopback hosts for local dev (src/local/server-full.js, the smoke
// suite). Anything else — in particular the production origin, or an
// unset APP_BASE_URL — keeps the outbox off even when TEST_OUTBOX=1.
export const STAGING_ORIGIN = "https://staging.toolbox.txe.app";
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Parse a configured origin, accepting only a bare http(s) origin.
// Credentials in the URL, or anything beyond a bare origin (path other
// than "/", query, fragment), is not a deliberate staging/local config;
// refuse (null) rather than guess.
function parseBareOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url;
}

export function isNonProductionOrigin(value) {
  const url = parseBareOrigin(value);
  if (!url) return false;
  if (url.origin === STAGING_ORIGIN) return true;
  return LOCAL_HOSTNAMES.has(url.hostname);
}

// Loopback-only check (issue #79): true for a bare localhost,
// 127.0.0.1, [::1] or *.localhost origin. Unlike isNonProductionOrigin
// it never matches staging, which has Workers Logs on like production.
export function isLocalOrigin(value) {
  const url = parseBareOrigin(value);
  if (!url) return false;
  return LOCAL_HOSTNAMES.has(url.hostname) || url.hostname.endsWith(".localhost");
}

// Runtime guard (issue #55): the production wrangler template forbids
// TEST_OUTBOX, but a dashboard var or `wrangler secret put` bypasses
// the template. The outbox exposes every magic link, so it is also
// gated on an explicitly non-production APP_BASE_URL (allowlist above).
export function testOutboxEnabled(env) {
  return env?.TEST_OUTBOX === "1" && isNonProductionOrigin(env?.APP_BASE_URL);
}

// Store one outgoing message. Called by the mail senders only when
// testOutboxEnabled(env); a failure here must never break real mail
// delivery, so callers fire-and-forget with a catch.
export async function recordOutboxMessage(db, { to, subject, body }) {
  await run(
    db,
    `INSERT INTO core_test_outbox (id, to_email, subject, body, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    crypto.randomUUID(), to, subject, body, new Date().toISOString(),
  );
}

// GET /__test__/outbox?email=<addr> — the latest stored message for
// that address (registered only when TEST_OUTBOX=1; see src/app.js).
export async function handleTestOutbox(db, url) {
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  if (!email) throw badRequest("email query parameter is required");
  const row = await first(
    db,
    `SELECT to_email, subject, body, created_at FROM core_test_outbox
      WHERE to_email = ? ORDER BY created_at DESC LIMIT 1`,
    email,
  );
  if (!row) throw notFound("outbox_empty", `no message stored for ${email}`);
  return jsonResponse(200, {
    to: row.to_email,
    subject: row.subject,
    body: row.body,
    created_at: row.created_at,
  });
}
