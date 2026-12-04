// OAuth 2.1 wrapper: the deployed Worker entry. Built on Cloudflare's
// official @cloudflare/workers-oauth-provider (pinned in package.json) —
// the protocol itself (discovery, DCR, PKCE S256, token issuance and
// refresh, RFC 9728 resource metadata, KV-backed grants with hashed
// tokens and encrypted props) is the library's, not hand-rolled here.
//
// Topology (chosen against the installed version's behavior, see
// OAUTH_REPORT.md):
//   - The provider fronts ONLY /mcp (apiRoute). Requests there need a
//     bearer token the provider accepts; without one it answers the
//     RFC 9728 401 challenge itself — that is where MCP clients
//     (Claude) start their sign-in.
//   - Everything else goes to defaultHandler: /oauth/authorize (below)
//     and the app (src/app.js). The app accepts OAuth access tokens on
//     the REST surface by unwrapping them via env.OAUTH_PROVIDER, so an
//     OAuth token works for REST and MCP identically — while the
//     session-cookie account endpoints are never shadowed by the
//     provider's bearer challenge.
//   - The canonical resource is the bare origin (https://toolbox.txe.app):
//     the library treats an origin audience as covering every path, so
//     one token audience covers /mcp and /api/v1/* alike. The resource
//     metadata document lives at /.well-known/oauth-protected-resource.
//   - Existing tb_ tokens keep working: they are not in the provider's
//     token format, so the provider passes them to resolveExternalToken,
//     which validates them against core_api_tokens (the same table and
//     hash check as core/auth.js) and returns the grant props.
//
// Sign-in for the authorize endpoint is the product's own: the browser
// session from magic-link verify (core/sessions.js). No session → the
// authorize request is carried through /connect and the magic-link
// `next` continuation, landing back here after the email round trip.

import { OAuthProvider, AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { createApp, registry } from "./app.js";
import { first } from "./core/db.js";
import { sha256Hex } from "./core/auth.js";
import { escapeHtml } from "./core/magic-links.js";
import { resolveSession } from "./core/sessions.js";

export const RESOURCE = "https://toolbox.txe.app";
export const SCOPES_SUPPORTED = ["toolbox", "offline_access"];

async function loadUser(db, userId) {
  const id = Number(userId);
  if (!Number.isInteger(id)) return null;
  return first(db, "SELECT id, name, email, is_admin FROM core_users WHERE id = ?", id);
}

// API handler for /mcp: the provider has already authenticated the
// request (OAuth grant or tb_ token via resolveExternalToken) and put
// the grant props on ctx.props. Resolve the user and run the app's
// post-auth surface with them; module enablement remains the
// permission layer, exactly as for a direct bearer call.
const apiHandler = {
  async fetch(request, env, ctx) {
    const userId = ctx?.props?.userId;
    const user = userId !== undefined && userId !== null && env?.DB
      ? await loadUser(env.DB, userId)
      : null;
    if (!user) {
      return new Response(
        JSON.stringify({ error: { code: "unauthorized", message: "authentication required" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    const app = createApp({ db: env.DB, env, waitUntil: ctx?.waitUntil?.bind(ctx) ?? null });
    return app.handleAuthed(request, user);
  },
};

const defaultHandler = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/oauth/authorize") {
      return handleAuthorize(request, env);
    }
    const app = createApp({ db: env.DB, env, waitUntil: ctx?.waitUntil?.bind(ctx) ?? null });
    return app.handle(request);
  },
};

// tb_ bearer tokens predate OAuth and must keep working on /mcp (and,
// via the app, everywhere else). The provider calls this only for
// tokens it did not issue; ours validate against core_api_tokens.
async function resolveExternalToken({ token, env }) {
  if (!token.startsWith("tb_") || !env?.DB) return null;
  const row = await first(
    env.DB,
    `SELECT u.id AS id, u.email AS email
       FROM core_api_tokens t JOIN core_users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
    await sha256Hex(token),
  );
  if (!row) return null;
  return { props: { userId: String(row.id), email: row.email }, audience: RESOURCE };
}

export function createOAuthProvider() {
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: SCOPES_SUPPORTED,
    requiredScopes: ["toolbox"],
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource: RESOURCE, resource_name: "Toolbox" },
    resolveExternalToken,
  });
}

export default createOAuthProvider();

// ---------- /oauth/authorize (owned by defaultHandler) ----------

async function handleAuthorize(request, env) {
  const helpers = env?.OAUTH_PROVIDER;
  if (!helpers) return authorizeErrorPage(500, "OAuth is not configured on this deployment.");
  try {
    if (request.method === "POST") return await handleAuthorizeDecision(request, env, helpers);
    return await handleAuthorizeShow(request, env, helpers);
  } catch (err) {
    if (err instanceof AuthorizationError) {
      // A redirect is only safe once parseAuthRequest validated the
      // client and its redirect URI (the error then carries one).
      if (err.redirectTo) return Response.redirect(err.redirectTo, 302);
      return authorizeErrorPage(400, err.description ?? err.message);
    }
    if (err instanceof CimdFetchError) {
      return authorizeErrorPage(400, "This app could not be verified. Its sign-in metadata could not be fetched.");
    }
    throw err;
  }
}

async function handleAuthorizeShow(request, env, helpers) {
  const authRequest = await helpers.parseAuthRequest(request);
  const resolved = await resolveSession(env.DB, request);
  if (!resolved) {
    // Not signed in: carry the full authorize URL through the sign-in
    // flow as its continuation. /connect's email form passes it to the
    // magic link's `next`, and verify redirects back here with the
    // session cookie set.
    const url = new URL(request.url);
    const next = url.pathname + url.search;
    const to = new URL("/connect", url.origin);
    to.searchParams.set("next", next);
    return Response.redirect(to.toString(), 302);
  }
  const details = await helpers.describeConsent(authRequest);
  const enabledNames = (await registry.enabledKeys(env.DB, resolved.user.id))
    .map((key) => registry.get(key)?.name ?? key);
  const tx = await helpers.beginConsent(authRequest);
  tx.headers.set("content-type", "text/html; charset=utf-8");
  return new Response(consentPageHtml(details, tx.handle, resolved.user, enabledNames), {
    status: 200,
    headers: tx.headers,
  });
}

async function handleAuthorizeDecision(request, env, helpers) {
  const resolved = await resolveSession(env.DB, request);
  if (!resolved) {
    return authorizeErrorPage(400, "Your sign-in session has expired. Start the connection again from your assistant.");
  }
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await helpers.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const scope = form.getAll("scope").map(String);
  const approved = await helpers.approveConsent(request, handle, { scope });
  const { redirectTo } = await helpers.completeAuthorization({
    request: approved.request,
    userId: String(resolved.user.id),
    metadata: { email: resolved.user.email },
    scope: approved.request.scope,
    props: { userId: String(resolved.user.id), email: resolved.user.email },
  });
  const headers = new Headers(approved.headers);
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
}

function consentPageHtml(details, handle, user, enabledNames) {
  // Every client-derived string is escaped: client names and scopes
  // come from DCR/CIMD metadata, which anyone can register.
  const requested = details.scope.length > 0 ? details.scope : ["toolbox"];
  const grantable = requested.filter((s) => SCOPES_SUPPORTED.includes(s));
  const scopes = (grantable.length > 0 ? grantable : ["toolbox"]).map((s) => `
<label style="display: block; margin: 0.5rem 0;">
<input type="checkbox" name="scope" value="${escapeHtml(s)}" checked>
<code>${escapeHtml(s)}</code>${s === "offline_access" ? " — stay signed in (refresh token)" : " — use your enabled Toolbox modules"}
</label>`).join("");
  return `<!doctype html>
<html><head><title>Toolbox — Authorize</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 40rem; margin: 2rem auto; padding: 0 1rem;">
<h1>Connect ${escapeHtml(details.clientName)} to Toolbox?</h1>
<p>${details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified."}
Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? `<p><strong>This sends access to an app on your own computer.</strong>
Continue only if you just started signing in from it.</p>` : ""}
<p>You are signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.
The app will act as you, through the modules you have enabled:
${enabledNames.length > 0 ? escapeHtml(enabledNames.join(", ")) : "(none enabled — enable some at /connect)"}.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
${scopes}
<p><button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button></p>
</form>
</body></html>`;
}

function authorizeErrorPage(status, message) {
  return new Response(`<!doctype html>
<html><head><title>Toolbox — Authorize</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 40rem; margin: 2rem auto; padding: 0 1rem;">
<h1>Could not complete the connection</h1>
<p>${escapeHtml(message)}</p>
<p>Start again from your assistant, or go to <a href="/connect">your Toolbox account</a>.</p>
</body></html>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
