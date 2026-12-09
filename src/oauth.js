// OAuth 2.1 wrapper: the deployed Worker entry. Built on Cloudflare's
// official @cloudflare/workers-oauth-provider (pinned in package.json) —
// the protocol itself (discovery, DCR, PKCE S256, token issuance and
// refresh, RFC 9728 resource metadata, KV-backed grants with hashed
// tokens and encrypted props) is the library's, not hand-rolled here.
//
// Topology (chosen against the installed version's behavior, see
// docs/tenancy-and-auth.md, appendix: OAuth topology):
//   - The provider fronts ONLY /mcp (apiRoute). Requests there need a
//     bearer token the provider accepts; without one it answers the
//     RFC 9728 401 challenge itself — that is where MCP clients
//     (Claude) start their sign-in.
//   - Everything else goes to defaultHandler: /oauth/authorize (below)
//     and the app (src/app.js). The app accepts OAuth access tokens on
//     the DATA-PLANE REST routes only (module routes, GET /api/v1/tools,
//     the read endpoints), by unwrapping them via env.OAUTH_PROVIDER and
//     checking scope + audience; the session-cookie account endpoints
//     are never shadowed by the provider's bearer challenge, and an
//     OAuth token is refused on token, account, module-toggle and admin
//     routes (issue #39).
//   - The provider's `requiredScopes` does NOT block /mcp for a grant
//     lacking `toolbox` (reproduced against 1.4.0), so the `toolbox`
//     scope is enforced in apiHandler below and in app.js.
//   - The canonical resource is the deployment's own bare origin:
//     the library treats an origin audience as covering every path, so
//     one token audience covers /mcp and /api/v1/* alike. The resource
//     metadata document lives at /.well-known/oauth-protected-resource.
//     The origin comes from APP_BASE_URL (required, set per deployment
//     in the wrangler templates; no production default, issue #80,
//     see core/config.js). It MUST be the
//     deployment's own origin: the library also checks token audiences
//     against the actual request URL, so pinning the production origin
//     makes every /mcp token check fail on any other host — that is
//     what broke the staging smoke suite (issue #23).
//   - Existing tb_ tokens keep working: they are not in the provider's
//     token format, so the provider passes them to resolveExternalToken,
//     which validates them against core_api_tokens (the same table and
//     hash check as core/auth.js) and returns the grant props.
//
// Sign-in for the authorize endpoint is the product's own: the browser
// session from magic-link verify (core/sessions.js). No session → the
// authorize request is carried through /connect and the magic-link
// `next` continuation, landing back here after the email round trip.
// Each connect attempt carries a flow id for log correlation (#178,
// core/auth-flow-log.js, ADR 0001).

import { isCrossOrigin } from "./core/origin.js";
import { allowFormRedirectTo } from "./core/security-headers.js";
import { OAuthProvider, AuthorizationError, CimdFetchError, OAuthError } from "@cloudflare/workers-oauth-provider";
import { createApp, insufficientScopeChallenge, registry } from "./app.js";
import { DATA_SCOPE, RESOURCE, SCOPES_SUPPORTED, resourceFromEnv, scopeList } from "./core/resource.js";
import { first } from "./core/db.js";
import { ensureUserUid, sha256Hex, userForGrantProps, userRowForGrantProps } from "./core/auth.js";
import { escapeHtml } from "./core/magic-links.js";
import { flowIdForParams, flowIdFromParams, logAuthFlowStep, redirectHostOf, validFlowId } from "./core/auth-flow-log.js";
import { resolveSession } from "./core/sessions.js";
import { pageShell } from "./core/page-style.js";
import { parseConfig } from "./core/config.js";

// The resource identity and scope vocabulary live in core/resource.js
// (importable in plain Node); re-exported for the Worker entry/tests.
export { RESOURCE, SCOPES_SUPPORTED, resourceFromEnv };

// Grant props -> user. Props are { userId, uid, email }; the uid must
// match the user row, because core_users ids can be reused after an
// account is deleted (#41). See userForGrantProps in core/auth.js,
// which REST's OAuth path (app.js) uses too.
async function loadUser(db, props) {
  return userForGrantProps(db, props);
}

// Token endpoint hook: runs on every code exchange and refresh. A
// grant that no longer resolves to its user (account deleted, or the
// id now belongs to someone else) answers invalid_grant, which makes
// the library revoke the grant and its tokens: this also cleans up any
// grant that survived account deletion, and any grant issued before
// grants carried a uid (migration 0015).
async function tokenExchangeCallback({ userId, props, env }) {
  const db = env?.DB;
  if (!db) return undefined;
  const row = await userRowForGrantProps(db, { ...props, userId: props?.userId ?? userId });
  if (!row) {
    throw new OAuthError("invalid_grant", { description: "this authorization is no longer valid" });
  }
  return undefined;
}

// API handler for /mcp: the provider has already authenticated the
// request (OAuth grant or tb_ token via resolveExternalToken) and put
// the grant props on ctx.props and the grant's scope on ctx.auth.
// Resolve the user and run the app's post-auth surface with them;
// module enablement remains the permission layer, exactly as for a
// direct bearer call.
//
// Scope is enforced HERE (issue #39): requiredScopes on the provider
// did not block a grant approved without `toolbox`. A tb_ token has no
// OAuth scope (the resolver marks its props credential:"tb"); anything
// else is an OAuth grant and must include `toolbox`.
function hasDataScope(ctx) {
  if (ctx?.props?.credential === "tb") return true;
  return scopeList(ctx?.auth?.scope).includes(DATA_SCOPE);
}

const apiHandler = {
  async fetch(request, env, ctx) {
    if (!hasDataScope(ctx)) {
      return new Response(
        JSON.stringify({ error: { code: "insufficient_scope", message: `this access token does not include the '${DATA_SCOPE}' scope; re-authorize and approve it` } }),
        {
          status: 403,
          headers: { "content-type": "application/json", "www-authenticate": insufficientScopeChallenge(env) },
        },
      );
    }
    const props = ctx?.props;
    const user = props && env?.DB ? await loadUser(env.DB, props) : null;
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
    `SELECT u.id AS id, u.uid AS uid, u.email AS email
       FROM core_api_tokens t JOIN core_users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    await sha256Hex(token), new Date().toISOString(),
  );
  if (!row) return null;
  const uid = row.uid ?? await ensureUserUid(env.DB, row.id);
  return { props: { userId: String(row.id), uid, email: row.email, credential: "tb" }, audience: resourceFromEnv(env) };
}

// Provider configuration for this deployment. Exported so tests can
// drive the library's helpers (getOAuthApi) with the same options.
export function oauthProviderOptions(env) {
  // The parsed config (core/config.js): throws a ConfigError naming
  // the variable when APP_BASE_URL is missing or invalid (#80).
  const resource = parseConfig(env).appBaseUrl;
  return {
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: SCOPES_SUPPORTED,
    requiredScopes: ["toolbox"],
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource, resource_name: "Toolbox" },
    resolveExternalToken,
    tokenExchangeCallback,
  };
}

export function createOAuthProvider(env) {
  return new OAuthProvider(oauthProviderOptions(env));
}

// The deployed entry (src/worker.js) resolves the provider per
// request from env, cached by resource: the provider's configuration
// is origin-bound (see resourceFromEnv), so a module-level singleton
// built without env would silently pin the production origin on every
// deployment — the staging bug this replaces.
const providersByResource = new Map();
export function providerForEnv(env) {
  const resource = parseConfig(env).appBaseUrl;
  let provider = providersByResource.get(resource);
  if (!provider) {
    provider = createOAuthProvider(env);
    providersByResource.set(resource, provider);
  }
  return provider;
}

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
  const url = new URL(request.url);
  // Flow correlation (#178): the flow id rides on the authorize URL
  // itself, so it can be read before the request is parsed — a parse
  // failure (unknown client, unfetchable CIMD metadata) on a hit that
  // carries an id still gets its line, instead of the trace ending at
  // the previous step. No id is minted for a failed parse: there is no
  // flow yet to correlate.
  const carriedFlowId = flowIdFromParams(url.searchParams);
  let authRequest;
  try {
    authRequest = await helpers.parseAuthRequest(request);
  } catch (err) {
    if (carriedFlowId) logAuthFlowStep("authorize_show", { flow_id: carriedFlowId, outcome: "invalid_request" });
    throw err;
  }
  // Mint a flow id at the first authorize hit and stamp it onto the
  // authorize URL, so it survives the sign-in round trip inside `next`
  // and ties the whole connect attempt together in Workers Logs
  // (core/auth-flow-log.js).
  const flowId = flowIdForParams(url.searchParams);
  url.searchParams.set("flow", flowId);
  const resolved = await resolveSession(env.DB, request);
  if (!resolved) {
    // Not signed in: carry the full authorize URL through the sign-in
    // flow as its continuation. /connect's email form passes it to the
    // magic link's `next`, and verify redirects back here with the
    // session cookie set.
    logAuthFlowStep("authorize_show", { flow_id: flowId, client_id: authRequest.clientId, outcome: "redirected_to_connect" });
    const next = url.pathname + url.search;
    const to = new URL("/connect", url.origin);
    to.searchParams.set("next", next);
    return Response.redirect(to.toString(), 302);
  }
  logAuthFlowStep("authorize_show", { flow_id: flowId, client_id: authRequest.clientId, outcome: "signed_in" });
  const details = await helpers.describeConsent(authRequest);
  // First seen (#88): a dynamically registered client records when it
  // registered. A CIMD client has no registration (its identity is the
  // domain it publishes), and looking it up would refetch its document.
  if (!details.clientDomain) {
    const client = await helpers.lookupClient(authRequest.clientId);
    details.registeredAt = client?.registrationDate ? client.registrationDate * 1000 : null;
  }
  const enabledNames = (await registry.enabledKeys(env.DB, resolved.user.id))
    .map((key) => registry.get(key)?.name ?? key);
  const tx = await helpers.beginConsent(authRequest);
  logAuthFlowStep("consent_shown", { flow_id: flowId, client_id: authRequest.clientId, scopes: details.scope });
  tx.headers.set("content-type", "text/html; charset=utf-8");
  const page = new Response(consentPageHtml(details, tx.handle, resolved.user, enabledNames, flowId), {
    status: 200,
    headers: tx.headers,
  });
  // Approve and Deny both answer 302 to the client's redirect URI, and
  // Chromium enforces form-action on that redirect: without this the
  // browser blocks it and a CLI client (Codex's loopback callback)
  // never hears back. See core/security-headers.js.
  return allowFormRedirectTo(page, details.redirectUri);
}

async function handleAuthorizeDecision(request, env, helpers) {
  // The consent transaction is already bound to the initiating browser
  // by the provider's __Host- cookie; this adds the same-origin check (#87).
  if (isCrossOrigin(request, env)) {
    return authorizeErrorPage(403, "This request did not come from the Toolbox consent page. Start the connection again from your assistant.");
  }
  // The form is parsed before the session check so the flow id it
  // carries is available for every decision-step line below, the
  // expired-session refusal included (#178). Parsed defensively: a
  // body that is not a form at all (scanner traffic, a JSON POST)
  // used to be refused by the session check before formData() ever
  // ran; keep that 400 instead of throwing.
  const form = await request.formData().catch(() => null);
  if (!form) {
    return authorizeErrorPage(400, "Your sign-in session has expired. Start the connection again from your assistant.");
  }
  const handle = String(form.get("handle") ?? "");
  // The consent form carries the flow id as a hidden field (#178): the
  // decision POST goes to the bare authorize URL, so this is the only
  // way the id survives into the decision steps.
  const flowId = validFlowId(String(form.get("flow") ?? ""));
  const resolved = await resolveSession(env.DB, request);
  if (!resolved) {
    if (flowId) logAuthFlowStep("consent_decision", { flow_id: flowId, outcome: "session_expired" });
    return authorizeErrorPage(400, "Your sign-in session has expired. Start the connection again from your assistant.");
  }
  if (form.get("decision") !== "approve") {
    // Logged after denyConsent succeeds: a line written before the
    // call would claim a denial that a throw then un-happens.
    try {
      const denied = await helpers.denyConsent(request, handle);
      if (flowId) logAuthFlowStep("consent_decision", { flow_id: flowId, outcome: "denied" });
      return new Response(null, { status: 302, headers: denied.headers });
    } catch (err) {
      if (flowId) logAuthFlowStep("consent_decision", { flow_id: flowId, outcome: "failed" });
      throw err;
    }
  }
  const scope = form.getAll("scope").map(String);
  // The grant is bound to the user's immutable uid (#41), not just the
  // id, which can be reused after an account is deleted.
  const uid = await ensureUserUid(env.DB, resolved.user.id);
  if (!uid) {
    if (flowId) logAuthFlowStep("consent_decision", { flow_id: flowId, outcome: "failed" });
    return authorizeErrorPage(400, "Your sign-in session has expired. Start the connection again from your assistant.");
  }
  // A throw from the consent transaction (stale handle, provider
  // error) must still close the flow's trace (#178): without the
  // "failed" line it reads as the user simply closing the tab.
  let approved, redirectTo;
  try {
    approved = await helpers.approveConsent(request, handle, { scope });
    ({ redirectTo } = await helpers.completeAuthorization({
      request: approved.request,
      userId: String(resolved.user.id),
      // Metadata is what listUserGrants returns (props are encrypted):
      // the uid lets the account page tell this account's connections
      // from a reused id's leftovers (#76, core/connections.js).
      metadata: { email: resolved.user.email, uid },
      scope: approved.request.scope,
      props: { userId: String(resolved.user.id), uid, email: resolved.user.email },
    }));
  } catch (err) {
    if (flowId) logAuthFlowStep("consent_decision", { flow_id: flowId, outcome: "failed" });
    throw err;
  }
  if (flowId) {
    logAuthFlowStep("consent_decision", { flow_id: flowId, outcome: "approved", scopes: approved.request.scope });
    // Only the redirect HOST is logged: the full URI carries the code.
    logAuthFlowStep("code_redirect_issued", { flow_id: flowId, redirect_host: redirectHostOf(redirectTo) ?? undefined });
  }
  const headers = new Headers(approved.headers);
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
}

// "First seen" line for a self-registered client (#88). Anyone can
// register a client with any name, so how long ago it appeared is a
// useful signal: a brand-new client with a familiar name is the
// social-engineering case. Only the date is shown; nothing is a clock
// read at render time except the "recently" flag.
const NEW_CLIENT_MS = 24 * 60 * 60 * 1000;
export function registrationNotice(registeredAtMs, now = Date.now()) {
  if (!registeredAtMs) return "";
  const date = new Date(registeredAtMs).toISOString().slice(0, 10);
  const recent = now - registeredAtMs < NEW_CLIENT_MS;
  return `<p>This app first registered with Toolbox on <strong>${escapeHtml(date)}</strong> (UTC).${
    recent ? " <strong>That was less than a day ago.</strong> Only continue if you just set it up yourself." : ""}</p>`;
}

function consentPageHtml(details, handle, user, enabledNames, flowId) {
  // Every client-derived string is escaped: client names and scopes
  // come from DCR/CIMD metadata, which anyone can register.
  const requested = details.scope.length > 0 ? details.scope : [DATA_SCOPE];
  const grantable = requested.filter((s) => SCOPES_SUPPORTED.includes(s));
  const scopeCopy = {
    [DATA_SCOPE]: " — read and change the data in the modules you have enabled (listed below), on your behalf. "
      + "It cannot create API tokens, change your account or sign-in, turn modules on or off, or use any admin function. "
      + "Without this, the app can do nothing in Toolbox.",
    offline_access: " — stay connected without asking you again (refresh token). It grants no access on its own.",
  };
  const scopes = (grantable.length > 0 ? grantable : [DATA_SCOPE]).map((s) => `
<label style="display: block; margin: 8px 0;">
<input type="checkbox" name="scope" value="${escapeHtml(s)}" checked>
<code>${escapeHtml(s)}</code>${escapeHtml(scopeCopy[s] ?? "")}
</label>`).join("");
  return pageShell({
    title: "Toolbox — Authorize",
    user,
    content: `
<h1>Connect ${escapeHtml(details.clientName)} to Toolbox?</h1>
<p>${details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified."}
Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
<p>Full redirect address, check it is where you expect:
<code style="overflow-wrap: anywhere;">${escapeHtml(details.redirectUri)}</code></p>
${registrationNotice(details.registeredAt)}
${details.redirectIsLoopback ? `<p><strong>This sends access to an app on your own computer.</strong>
Continue only if you just started signing in from it.</p>` : ""}
<p>You are signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.
If you approve, the app can act as you inside Toolbox, only through the modules you have enabled:
${enabledNames.length > 0 ? escapeHtml(enabledNames.join(", ")) : "(none enabled — enable some at /connect)"}.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<input type="hidden" name="flow" value="${escapeHtml(flowId ?? "")}">
${scopes}
<p><button class="primary" type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button></p>
</form>`,
  });
}

function authorizeErrorPage(status, message) {
  return new Response(pageShell({
    title: "Toolbox — Authorize",
    content: `
<h1>Could not complete the connection</h1>
<p>${escapeHtml(message)}</p>
<p>Start again from your assistant, or go to <a href="/connect">your Toolbox account</a>.</p>`,
  }), { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
