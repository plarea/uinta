// Toolbox app: one Worker, one MCP endpoint, tools as modules.
//
//   REST: /api/v1/...        (module routes, per the module contracts)
//   MCP:  POST /mcp          (JSON-RPC 2.0: initialize, tools/list, tools/call)
//   Core: GET /api/v1/tools  (module list + this user's enablement state)
//   Core: GET|PATCH /api/v1/modules (module catalogue + enable/disable)
//   Core: GET|POST /api/v1/tokens, DELETE /api/v1/tokens/<id>
//         (the caller's own API tokens: list / mint / revoke)
//   Core: GET /api/v1/flags  (the caller's effective feature flags,
//         core/flags.js, issue #22; administration is admin-only)
//   Core: POST /api/v1/feedback + the submit_feedback MCP tool
//         (core/feedback.js, issue #17; gated by the `feedback`
//         feature flag, read by the owner under /api/v1/admin/*)
//   Core: GET|DELETE /api/v1/account, GET /api/v1/account/sessions,
//         DELETE /api/v1/account/sessions/<id>,
//         POST /api/v1/account/sessions/revoke-all,
//         GET /api/v1/account/connections,
//         DELETE /api/v1/account/connections/<id>
//         (account self-service, core/account.js; pages at / and
//         /account, issues #26 and #76)
//   Admin: /api/v1/admin/* + GET /admin (core/admin.js, core/admin-page.js)
//
// This module is the application only. The deployed Worker entry
// (src/worker.js) wraps it with the OAuth 2.1 provider
// (@cloudflare/workers-oauth-provider, see src/oauth.js), which fronts
// /mcp and injects env.OAUTH_PROVIDER for the rest.
//
// ROUTING AND AUTH (issue #56, #39): every route is one entry in the
// route table built in createApp(), and each entry DECLARES its auth
// class (core/routes.js): public | session | data | admin. A request is
// matched to its route, and the declared class alone decides which
// credentials may reach it; nothing depends on branch order. The
// credential kinds per class (docs/tenancy-and-auth.md):
//
//   public   no credential: GET /health, the magic-link and invite
//            endpoints, POST /auth/logout, the page shells (/, /account,
//            /tools, /connect, /admin, /docs, /llms.txt; pages that
//            show user data render per session or gate inside their own
//            handler), and GET /__test__/outbox ONLY when TEST_OUTBOX=1.
//   session  the browser session cookie only (+ X-Toolbox-Page on
//            writes): token mint/list/revoke, PATCH /api/v1/modules,
//            and all of /api/v1/account*.
//   data     a tb_ token, or an OAuth access token whose scope includes
//            `toolbox` and whose audience is this deployment: /mcp, the
//            module REST routes, GET /api/v1/tools. GET /api/v1/modules
//            and GET /api/v1/flags accept this OR a session (the pages
//            read them with the cookie, assistants with a token).
//   admin    session + is_admin: /api/v1/admin/*. Never a bearer.
//
//   Bearer and OAuth credentials are DATA-PLANE ONLY. They can never
//   mint tokens, touch the account, change module enablement, or reach
//   the admin API, so a connected assistant (or a client the user
//   approved once) cannot persist itself, delete the account, or take
//   over the owner's admin plane.
//
// Only a user's ENABLED modules expose routes or MCP tools.
//
// Observability (issue #20, core/observability.js): every authenticated
// API/MCP request — and every failed-auth attempt on the API surface —
// is logged to core_request_log (metadata only, never bodies) through
// the observe() pipeline below, which also enforces the two kill
// switches (service_paused, daily_call_cap). Every error response
// carries its request_id so a failure can be quoted and found.

import { authenticate, listUserTokens, mintToken, parseTokenExpiry, revokeUserToken, userForGrantProps } from "./core/auth.js";
import { escapeHtml, handleMagicLinkRequest, handleMagicLinkVerify, wantsJsonResponse } from "./core/magic-links.js";
import { htmlPage, pageShell } from "./core/page-style.js";
import { negotiateProtocolVersion, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "./core/version.js";
import { handleToolsPage } from "./core/tools-page.js";
import { handleConnectPage } from "./core/connect-page.js";
import { handleLandingPage } from "./core/landing-page.js";
import { handleAccountPage } from "./core/account-page.js";
import { handleAccountEndpoints } from "./core/account.js";
import { handleAdminApi } from "./core/admin.js";
import { handleAdminPage } from "./core/admin-page.js";
import { handleInviteAccept, handleInvitePage } from "./core/invites.js";
import { handleDocsPage, handleLlmsTxt } from "./core/docs-page.js";
import { handleTestOutbox } from "./core/test-outbox.js";
import { parseConfig } from "./core/config.js";
import { SUMMARY_MESSAGES, isBudgetedPublicPath, isThrottleableCredential, noteFailedAuth, publicOverBudget, rateLimitedError, rateLimitedPage, wantsRateLimitedPage } from "./core/throttle.js";
import { isCrossOrigin } from "./core/origin.js";
import {
  countUserCallsToday, getSettings, isAdmin, logRequest, parseSettings,
} from "./core/observability.js";
import {
  PAGE_HEADER, appendClearSessionCookies, resolveSession, revokeSession,
} from "./core/sessions.js";
import { validateArgs } from "./core/validate.js";
import { badRequest, errorResponse, jsonResponse, HttpError, notFound, unauthorized } from "./core/errors.js";
import { Registry } from "./core/registry.js";
import { effectiveFlags } from "./core/flags.js";
import { SUBMIT_FEEDBACK_TOOL, feedbackEnabled, submitFeedback } from "./core/feedback.js";
import { DATA_SCOPE, audienceIsResource, resourceFromEnv, scopeList } from "./core/resource.js";
import { defineRoutes, describeRoutes, matchRoute } from "./core/routes.js";
import { caloriesModule } from "./tools/calories/index.js";
import { defaultProviders } from "./tools/calories/providers.js";
import { tasksModule } from "./tools/tasks/index.js";
import { expensesModule } from "./tools/expenses/index.js";
import { maintenanceModule } from "./tools/maintenance/index.js";
import { recipesModule } from "./tools/recipes/index.js";
import { notesModule } from "./tools/notes/index.js";

export const registry = new Registry([caloriesModule, tasksModule, expensesModule, maintenanceModule, recipesModule, notesModule]);

function isApiSurface(pathname) {
  return pathname === "/mcp" || pathname.startsWith("/api/v1/");
}

// Route template for the request log: the pathname with id-looking
// segments (UUIDs, long hex, pure numbers) replaced by :id, so log
// names group by route instead of by row.
export function routeTemplate(pathname) {
  return pathname.split("/").map((seg) => {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":id";
    if (/^[0-9a-f]{16,}$/i.test(seg) || /^\d+$/.test(seg)) return ":id";
    return seg;
  }).join("/");
}

// The WWW-Authenticate challenge for a 403 insufficient_scope, in the
// shape MCP clients use to re-authorize with the missing scope.
export function insufficientScopeChallenge(env) {
  const metadata = `${resourceFromEnv(env)}/.well-known/oauth-protected-resource`;
  return `Bearer realm="OAuth", error="insufficient_scope", scope="${DATA_SCOPE}", resource_metadata="${metadata}"`;
}

export function insufficientScopeError() {
  return new HttpError(403, "insufficient_scope",
    `this access token does not include the '${DATA_SCOPE}' scope; re-authorize and approve it`);
}

const PUBLIC = "public";
const SESSION = "session";
const DATA = "data";
const ADMIN = "admin";

// `config` is the parsed, validated config (core/config.js); it is
// parsed from `env` when not given, so constructing an app with a
// missing or invalid APP_BASE_URL throws a ConfigError (issue #80).
// `env` itself stays raw for the binding seams (EMAIL, OAUTH_KV,
// OAUTH_PROVIDER).
// `now` is an injectable clock (a function returning the current
// instant) so tests can pin time-dependent behavior on the real
// surfaces; null keeps the wall clock (see dataContext).
export function createApp({ db, foodProviders = null, env = {}, waitUntil = null, config = parseConfig(env), now = null }) {
  // A failure on a public, browser-facing route (sign-in, invite): the
  // same treatment an API failure gets. A request_id is minted (the
  // dispatch one), the failure is written to core_request_log under a
  // fixed route name (never the URL: it holds a token), and the body is
  // the standard JSON error for clients that ask for JSON, otherwise an
  // HTML page that shows the request_id so support can find the row.
  // 5xx hides the detail; 4xx shows the HttpError's own message.
  async function pageFailure(err, { request, requestId }, name, startedAt) {
    const httpErr = err instanceof HttpError ? err : null;
    const status = httpErr?.status ?? 500;
    const code = httpErr?.code ?? "internal_error";
    const message = httpErr?.message ?? "internal error";
    // The cause of an unexpected failure goes to the Worker log once,
    // for both response shapes (the log row holds only the generic text).
    if (!httpErr) console.error(err);
    await scheduleLog({
      request_id: requestId,
      ts: new Date(startedAt).toISOString(),
      user_id: null,
      surface: "rest",
      name,
      module: null,
      status,
      duration_ms: Date.now() - startedAt,
      error_code: code,
      error_message: message,
    });
    const response = wantsJsonResponse(request)
      ? await withRequestId(jsonResponse(status, { error: { code, message } }), requestId)
      : htmlPage(status, pageShell({
        title: "Toolbox — Error",
        content: `
<h1>Something went wrong</h1>
<p>${escapeHtml(status >= 500 ? "The request could not be completed. Try again in a moment." : message)}</p>
<p class="muted">Reference <code>${escapeHtml(requestId)}</code>: quote it if you ask for help.</p>`,
      }));
    response.headers.set("x-request-id", requestId);
    // These URLs carry a live token: never cache, never send as a Referer
    // (the deployed Worker also adds both via core/security-headers.js).
    response.headers.set("cache-control", "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  }

  // A path segment as the invite token. A malformed %-escape is just a
  // token that matches nothing: it gets the generic invalid-invite page,
  // not a logged 500 (an anonymous caller must not be able to grow the
  // request log with a bad URL).
  function tokenParam(segment) {
    try {
      return decodeURIComponent(segment);
    } catch {
      return "";
    }
  }

  // Wrap a public page handler so every failure goes through pageFailure.
  const publicPage = (name, handler) => async (ctx) => {
    const startedAt = Date.now();
    try {
      return await handler(ctx);
    } catch (err) {
      return await pageFailure(err, ctx, name, startedAt);
    }
  };

  // ---------- the route table ----------
  //
  // Handlers receive one context object:
  //   { request, url, match, requestId }                public routes
  //   { request, url, match, requestId, user, obs }     everything else
  // Unmatched requests are handled by `fallback` below, never by an
  // implicit branch.
  const routes = defineRoutes([
    // -- public: no credential --------------------------------------
    // Health check: never logged, never blocked by the kill switches.
    { method: "GET", path: "/health", auth: PUBLIC,
      handler: () => jsonResponse(200, { ok: true, service: "toolbox", version: SERVER_VERSION }) },
    // Test outbox (issue #23): registered ONLY when TEST_OUTBOX=1
    // (staging). Lets the smoke suite read the sign-in email and
    // complete the real magic-link flow. Without the var the route does
    // not exist and the request 404s/401s like any unknown route. On
    // staging it sits behind Cloudflare Access like the rest of the host.
    ...(config.testOutbox ? [{
      method: "GET", path: "/__test__/outbox", auth: PUBLIC,
      handler: async ({ url, requestId }) => {
        try {
          return await handleTestOutbox(db, url);
        } catch (err) {
          return await withRequestId(errorResponse(err), requestId);
        }
      },
    }] : []),
    // Magic-link sign-in: unauthenticated by design.
    { method: "POST", path: "/auth/magic-link", auth: PUBLIC,
      handler: async ({ request, requestId }) => {
        try {
          return await handleMagicLinkRequest(db, env, request);
        } catch (err) {
          return await withRequestId(errorResponse(err), requestId);
        }
      } },
    // Magic-link verify (#44): GET only shows a confirmation page (link
    // scanners can't burn the token); the POST from that page redeems it.
    ...["GET", "POST"].map((method) => ({ method, path: "/auth/verify", auth: PUBLIC,
      handler: publicPage(`${method} /auth/verify`,
        ({ request }) => handleMagicLinkVerify(db, request, registry, env)) })),
    // Invites (issue #15): public landing + acceptance. The invite token
    // is the credential (256-bit; the endpoints also share the per-client
    // public budget, see core/throttle.js and core/invites.js).
    { method: "POST", path: "/invite/:token/accept", auth: PUBLIC,
      handler: publicPage("POST /invite/:token/accept",
        ({ request, match }) => handleInviteAccept(db, env, request, registry, tokenParam(match[1]))) },
    { method: "GET", path: "/invite/:token", auth: PUBLIC,
      handler: publicPage("GET /invite/:token",
        ({ request, match }) => handleInvitePage(db, request, tokenParam(match[1]))) },
    // Logout: revoke the browser session (if any) and clear the cookie.
    // Idempotent and unauthenticated: a stale cookie must always be
    // clearable.
    { method: "POST", path: "/auth/logout", auth: PUBLIC,
      handler: async ({ request }) => {
        if (isCrossOrigin(request, env)) {
          return jsonResponse(403, { error: { code: "csrf_check_failed", message: "cross-origin requests are not allowed" } });
        }
        await revokeSession(db, request);
        const res = jsonResponse(200, { ok: true });
        appendClearSessionCookies(res.headers);
        return res;
      } },
    // Page shells. They hold no user data themselves: each renders per
    // the caller's session state server-side, or gates inside its own
    // handler (/account redirects anonymous visitors to /; /admin is
    // admin-only and everyone else gets 404). All data flows through the
    // classed API routes below.
    { method: "GET", path: "/", auth: PUBLIC, handler: ({ request }) => handleLandingPage(db, request) },
    { method: "GET", path: "/account", auth: PUBLIC, handler: ({ request }) => handleAccountPage(db, request) },
    { method: "GET", path: "/tools", auth: PUBLIC, handler: ({ request }) => handleToolsPage(db, request) },
    { method: "GET", path: "/connect", auth: PUBLIC, handler: ({ request }) => handleConnectPage(db, request, registry) },
    { method: "GET", path: "/admin", auth: PUBLIC, handler: ({ request }) => handleAdminPage(db, request, env) },
    // Agent documentation: public, static content (issue #32).
    { method: "GET", path: "/docs", auth: PUBLIC, handler: () => handleDocsPage() },
    { method: "GET", path: "/llms.txt", auth: PUBLIC, handler: () => handleLlmsTxt() },

    // -- admin: session + is_admin ----------------------------------
    // Exempt from the kill switches: the owner must be able to reach
    // these precisely when the service is paused (they are how it gets
    // unpaused). handleAdminApi re-checks is_admin (404 for non-admins:
    // the admin surface does not confirm its own existence).
    { method: "*", path: "/api/v1/admin/*", auth: ADMIN,
      handler: ({ request, url, user }) => handleAdminApi(db, env, request, url, user, readJson) },

    // -- session: the browser session cookie only -------------------
    // Account self-service (core/account.js owns the sub-routes).
    { method: "*", path: "/api/v1/account/*", auth: SESSION,
      handler: async ({ request, url, user }) =>
        handleAccountEndpoints(db, env, request, url, user, await currentSessionId(request, user), registry) },
    { method: "PATCH", path: "/api/v1/modules", auth: SESSION,
      handler: async ({ request, user }) => {
        const body = await readJson(request);
        if (!body || typeof body.key !== "string" || typeof body.enabled !== "boolean") {
          throw badRequest("body must be { \"key\": \"<module key>\", \"enabled\": true|false }");
        }
        const mod = registry.get(body.key);
        if (!mod) throw notFound("module_not_found", `unknown module: ${body.key}`);
        const flags = await effectiveFlags(db, user.id);
        if (body.enabled && !moduleAvailable(flags, mod.key)) {
          // A module:<key> flag that resolves OFF for this user makes
          // the module unavailable, not merely ineffective: refuse the
          // enable (400 module_not_available) instead of storing an
          // enabled row that cannot take effect while the gate is
          // closed (PR #167 review, #166). Disabling is always
          // allowed, so an API caller can clear a stored row at any
          // time. A stored enablement is the user's preference: if
          // their gate closes and later reopens, the preference
          // persists and the module returns with it — by design. The
          // catalogue reports the gate (available: false) and the
          // page renders the switch inert while gated, so the page
          // never offers a toggle that can only error.
          throw new HttpError(400, "module_not_available", `module '${mod.key}' is not available yet`);
        }
        await registry.setEnabled(db, user.id, mod.key, body.enabled);
        // Report the EFFECTIVE state, not the requested one: a
        // module:<key> flag can gate the module off even when the
        // user's own toggle is on (PR #167 review, issue #166).
        const enabled = (await registry.enabledKeys(db, user.id)).includes(mod.key);
        return jsonResponse(200, { module: moduleEntry(mod, enabled, moduleAvailable(flags, mod.key)) });
      } },
    { method: "GET", path: "/api/v1/tokens", auth: SESSION,
      handler: async ({ user }) => jsonResponse(200, { tokens: await listUserTokens(db, user.id) }) },
    { method: "POST", path: "/api/v1/tokens", auth: SESSION,
      handler: async ({ request, user }) => {
        const body = await readJson(request);
        const label = body?.label === undefined ? "api" : body.label;
        if (typeof label !== "string" || label.length === 0 || label.length > 80) {
          throw badRequest("label must be a string of 1-80 characters");
        }
        const minted = await mintToken(db, user.id, label, { expiresAt: parseTokenExpiry(body) });
        // The plaintext is returned exactly once, in this response.
        return jsonResponse(201, {
          token: minted.token,
          id: minted.id,
          label: minted.label,
          created_at: minted.createdAt,
          expires_at: minted.expiresAt,
        });
      } },
    { method: "DELETE", path: "/api/v1/tokens/:id", auth: SESSION,
      handler: async ({ user, match }) => {
        const result = await revokeUserToken(db, user.id, decodeURIComponent(match[1]));
        if (result === null) throw notFound("token_not_found", "token not found");
        return jsonResponse(200, { ok: true });
      } },

    // -- session or data: reads both the pages and assistants use ----
    { method: "GET", path: "/api/v1/modules", auth: [SESSION, DATA],
      handler: async ({ user }) => {
        const enabled = new Set(await registry.enabledKeys(db, user.id));
        const flags = await effectiveFlags(db, user.id);
        return jsonResponse(200, {
          modules: registry.list().map((m) => moduleEntry(m, enabled.has(m.key), moduleAvailable(flags, m.key))),
        });
      } },
    // Caller read for feature flags (issue #22): the caller's own
    // effective flags. Read-only; flag administration is admin-only and
    // never exposed here or over MCP.
    { method: "GET", path: "/api/v1/flags", auth: [SESSION, DATA],
      handler: async ({ user }) => jsonResponse(200, { flags: await effectiveFlags(db, user.id) }) },

    // -- data: tb_ token or OAuth token with the toolbox scope -------
    { method: "*", path: "/mcp", auth: DATA,
      handler: ({ request, user, obs }) => handleMcp(dataContext(user), request, obs) },
    { method: "GET", path: "/api/v1/tools", auth: DATA,
      handler: async ({ user }) => {
        const enabled = new Set(await registry.enabledKeys(db, user.id));
        return jsonResponse(200, {
          tools: registry.list().map((m) => ({
            key: m.key, name: m.name, implemented: m.implemented, enabled: enabled.has(m.key),
          })),
        });
      } },
    // In-product feedback (issue #17, core/feedback.js): a core
    // feature, not a module — no enablement row, gated by the
    // `feedback` feature flag inside submitFeedback (404
    // feature_not_available while off for this user).
    { method: "POST", path: "/api/v1/feedback", auth: DATA,
      handler: async ({ request, user }) => {
        const body = await readJson(request);
        const { status, body: responseBody } = await submitFeedback(dataContext(user), body ?? {});
        return jsonResponse(status, responseBody);
      } },
    // Module REST routes register through the same table, gated on the
    // module being enabled for this user.
    ...registry.list().flatMap((mod) => (mod.routes ?? []).map((route) => ({
      method: route.method,
      pattern: route.pattern,
      auth: DATA,
      module: mod.key,
      handler: async ({ request, url, match, user, obs }) => {
        obs.module = mod.key;
        const enabled = new Set(await registry.enabledKeys(db, user.id));
        if (!enabled.has(mod.key)) throw notFound("tool_not_enabled", `tool module '${mod.key}' is not enabled for this user`);
        const body = request.method === "GET" || request.method === "DELETE" ? null : await readJson(request);
        const { status, body: responseBody } = await route.run(dataContext(user), match, body, url);
        return jsonResponse(status, responseBody);
      },
    }))),
  ]);

  // Anything no route claims: authenticated as the data plane, so an
  // unknown path answers 401 without a credential (it never confirms
  // which paths exist) and a logged 404 route_not_found with one.
  const fallback = {
    method: "*",
    path: "(unmatched)",
    auth: [DATA],
    handler: () => { throw notFound("route_not_found", "route not found"); },
  };

  function dataContext(user) {
    // `now` is the app clock evaluated per context; undefined when
    // no clock was injected, and consumers fall back to `new Date()`.
    return { db, user, env, foodProviders: foodProviders ?? defaultProviders(env), now: now?.() };
  }

  // The table without handlers: what the route-table tests pin.
  function describe() {
    return describeRoutes(routes);
  }

  // Every request, from either entry. `preauth` is set only by the OAuth
  // wrapper's API handler (handleAuthed): the provider has already
  // authenticated the bearer and src/oauth.js has confined its scope, so
  // the caller is a data credential for this user, good for data-class
  // routes and nothing else.
  async function dispatch(request, preauth, opts = {}) {
    const url = new URL(request.url);
    const requestId = opts.requestId ?? crypto.randomUUID();
    const found = matchRoute(routes, request.method, url.pathname);
    const route = found?.route ?? fallback;
    const match = found?.match ?? null;

    if (route.auth.includes(PUBLIC)) {
      // The unauthenticated sign-in and invite pages get a per-client
      // request budget (#89); everything else public is static.
      if (isBudgetedPublicPath(url.pathname) && await publicOverBudget(env, request)) {
        if (wantsRateLimitedPage(request)) {
          const page = rateLimitedPage();
          page.headers.set("x-request-id", requestId);
          return page;
        }
        return tooManyRequests(requestId);
      }
      if (preauth) return authFailure(request, new HttpError(403, "forbidden", "not available to this credential"), requestId);
      return route.handler({ request, url, match, requestId });
    }

    let user;
    try {
      user = preauth
        ? acceptPreauthenticated(route, preauth)
        : await authenticateForRoute(route, request);
    } catch (err) {
      return await authFailure(request, err, requestId);
    }
    const adminSurface = route.auth.includes(ADMIN);
    return observe(request, user, { requestId, adminSurface }, (obs) => {
      if (adminSurface && !isAdmin(user)) throw notFound("not_found", "not found");
      return route.handler({ request, url, match, requestId, user, obs });
    });
  }

  function handle(request) {
    return dispatch(request, null);
  }

  // For the OAuth wrapper's /mcp API handler: the provider (and
  // src/oauth.js's scope check) authenticated the caller already.
  function handleAuthed(request, user, opts = {}) {
    return dispatch(request, { user }, opts);
  }

  function acceptPreauthenticated(route, preauth) {
    if (!route.auth.includes(DATA)) {
      throw new HttpError(403, "forbidden", "this credential cannot reach that endpoint");
    }
    return preauth.user;
  }

  // The one authenticator. What a route accepts is what its declared
  // class(es) say, and only that:
  //   - an Authorization header is a data credential, honored only on
  //     routes that accept `data`;
  //   - otherwise the session cookie, on routes that accept `session`
  //     or `admin`.
  // On a session/admin-only route a bearer or OAuth credential is
  // refused outright, even if it is perfectly valid for the data plane.
  async function authenticateForRoute(route, request) {
    const acceptsData = route.auth.includes(DATA);
    const acceptsSession = route.auth.includes(SESSION) || route.auth.includes(ADMIN);
    const hasBearer = request.headers.has("authorization");
    if (acceptsData && (hasBearer || !acceptsSession)) return authenticateData(request);
    if (acceptsSession) {
      const user = await authenticateSession(request);
      if (user) return user;
      // A bearer here is refused without being looked up, so it is not a
      // failed credential and must not count toward the throttle (#89).
      throw hasBearer ? notLookedUp(unauthorized("this endpoint needs a signed-in browser session; API and OAuth tokens are not accepted here"))
        : unauthorized("authentication required");
    }
    throw hasBearer ? notLookedUp(unauthorized()) : unauthorized();
  }

  // Marks a 401 that did not check the presented credential against
  // anything (the route does not take it), so authFailure does not count
  // it as a failed credential: no lookup was spent and the token may be fine.
  const notLookedUpErrors = new WeakSet();
  function notLookedUp(err) {
    notLookedUpErrors.add(err);
    return err;
  }

  async function tooManyRequests(requestId) {
    const res = await withRequestId(errorResponse(rateLimitedError()), requestId);
    res.headers.set("retry-after", "60");
    return res;
  }

  // An authentication failure on the API surface: logged with a null
  // user (a rejected token at noon is exactly the kind of failure the
  // log exists to find), answered with the error plus its request_id.
  // Non-API paths just get the error.
  async function authFailure(request, err, requestId) {
    const url = new URL(request.url);
    const apiSurface = isApiSurface(url.pathname);
    // Bounded logging and a per-client budget on failed API auth (#89):
    // a client that keeps failing is answered 429, never 200-ing work,
    // and the log gets a bounded number of rows however many it sends.
    // Only a failed CREDENTIAL (401) counts toward the throttle. A valid
    // token with the wrong scope (403 + challenge), a server fault, and a
    // provider-shaped (userId:grantId:secret) OAuth access token keep
    // their own response and are only subject to the log bound: an
    // expired OAuth token needs its 401 to refresh, and connectors share
    // egress IPs. Any other bearer string counts like a bad tb_ token; a request
    // with no Authorization header at all does not count (it guesses
    // nothing, and the /tools page makes one on every anonymous load).
    const credential = err instanceof HttpError && err.status === 401
      && !notLookedUpErrors.has(err)
      && isThrottleableCredential(request.headers.get("authorization"));
    // Counted on every path (an unmatched route runs the same token lookup
    // as /api/v1/*); logged only on the API surface.
    const verdict = apiSurface || credential
      ? await noteFailedAuth(env, request, { credential, logged: apiSurface })
      : { throttled: false, log: null };
    if (verdict.throttled) {
      const throttled = await tooManyRequests(requestId);
      if (apiSurface) await logFailedAuth(request, url, requestId, throttled.status, err, verdict.log);
      return throttled;
    }
    const response = await withRequestId(errorResponse(err), requestId);
    if (err instanceof HttpError && err.code === "insufficient_scope") {
      response.headers.set("www-authenticate", insufficientScopeChallenge(env));
    }
    if (apiSurface) await logFailedAuth(request, url, requestId, response.status, err, verdict.log);
    return response;
  }

  // `kind` is what noteFailedAuth admitted: null (drop), "log", or a
  // summary row ("suppressed", "throttled").
  async function logFailedAuth(request, url, requestId, status, err, kind) {
    if (!kind) return;
    const httpErr = err instanceof HttpError ? err : null;
    const summary = SUMMARY_MESSAGES[kind];
    await scheduleLog({
      request_id: requestId,
      ts: new Date().toISOString(),
      user_id: null,
      surface: url.pathname === "/mcp" ? "mcp" : "rest",
      name: `${request.method} ${routeTemplate(url.pathname)}`,
      module: null,
      status,
      duration_ms: 0,
      error_code: summary ? `auth_${kind}` : (httpErr?.code ?? "internal_error"),
      error_message: summary ?? httpErr?.message ?? "internal error",
    });
  }

  // The observability pipeline around one authenticated request:
  // kill switches first (service_paused, then the daily call cap for
  // non-admins), then dispatch, then the request_id is stamped into
  // any error body and the request is logged. Logging never fails the
  // request (logRequest swallows its own errors; here it is fired via
  // waitUntil where the runtime provides one).
  async function observe(request, user, opts, run) {
    const requestId = opts.requestId ?? crypto.randomUUID();
    const url = new URL(request.url);
    const startedAt = Date.now();
    const obs = {
      requestId,
      surface: url.pathname === "/mcp" ? "mcp" : "rest",
      name: `${request.method} ${routeTemplate(url.pathname)}`,
      module: null,
      errorCode: null,
      errorMessage: null,
    };
    let response;
    try {
      if (!opts.adminSurface) {
        const settings = parseSettings(await getSettings(db));
        if (settings.service_paused) {
          throw new HttpError(503, "service_paused", "service is paused");
        }
        if (!isAdmin(user) && settings.daily_call_cap > 0) {
          const used = await countUserCallsToday(db, user.id);
          if (used >= settings.daily_call_cap) {
            throw new HttpError(429, "daily_cap_exceeded",
              `daily call cap of ${settings.daily_call_cap} requests reached; try again tomorrow`);
          }
        }
      }
      response = await run(obs);
    } catch (err) {
      response = errorResponse(err);
    }
    const finalized = await finalizeError(response, obs);
    await scheduleLog({
      request_id: requestId,
      ts: new Date(startedAt).toISOString(),
      user_id: user.id,
      surface: obs.surface,
      name: obs.name,
      module: obs.module,
      status: finalized.status,
      duration_ms: Date.now() - startedAt,
      error_code: finalized.errorCode,
      error_message: finalized.errorMessage,
    });
    return finalized.response;
  }

  // Fire-and-forget where the runtime supports it (waitUntil), awaited
  // where it does not (local dev, tests) so behavior is identical and
  // deterministic. logRequest never rejects.
  async function scheduleLog(entry) {
    const p = logRequest(db, entry);
    if (typeof waitUntil === "function") {
      try {
        waitUntil(p);
        return;
      } catch {
        // fall through and await instead
      }
    }
    await p;
  }

  // ---------- credentials ----------

  // The `data` credential: a tb_ token from core_api_tokens, or — when
  // running under the OAuth wrapper — an OAuth access token issued by
  // the provider, confined to the data plane: its scope must include
  // `toolbox` (403 insufficient_scope otherwise) and its audience must
  // be this deployment. The OAuth path only ever ADDS a way in for
  // tokens the provider itself issued; anything else still gets
  // authenticate()'s 401.
  async function authenticateData(request) {
    try {
      return await authenticate(db, request);
    } catch (err) {
      const user = await userFromOAuthToken(request);
      if (user) return user;
      throw err;
    }
  }

  async function userFromOAuthToken(request) {
    // @ts-expect-error — issue #63: env is untyped until the Env typedef lands (held cleanup); OAUTH_PROVIDER is injected by src/oauth.js.
    const helpers = env?.OAUTH_PROVIDER;
    if (!helpers || typeof helpers.unwrapToken !== "function") return null;
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
    if (!match) return null;
    const token = match[1].trim();
    if (token.startsWith("tb_")) return null; // ours; authenticate() already ruled
    let summary = null;
    try {
      summary = await helpers.unwrapToken(token);
    } catch {
      return null;
    }
    const props = summary?.grant?.props ?? {};
    const userId = summary?.userId ?? props.userId;
    if (userId === undefined || userId === null) return null;
    // Audience: a token minted for another resource is not ours.
    if (!audienceIsResource(summary.audience, config.appBaseUrl)) return null;
    // Scope: the grant must include `toolbox`. requiredScopes on the
    // provider does not enforce this (issue #39), so it is enforced here.
    if (!scopeList(summary.scope).includes(DATA_SCOPE)) throw insufficientScopeError();
    // The grant's uid must match the user row (#41): ids can be reused.
    return userForGrantProps(db, { ...props, userId });
  }

  // The `session` credential: the browser session cookie, and nothing
  // else. Cookie-authenticated writes require the page header (CSRF
  // guard). Returns the user, or null when there is no live session.
  async function authenticateSession(request) {
    const resolved = await resolveSession(db, request);
    if (!resolved) return null;
    if (request.method !== "GET" && request.headers.get(PAGE_HEADER) !== "1") {
      throw new HttpError(403, "csrf_check_failed", "session-authenticated writes must come from a Toolbox page");
    }
    // Second, independent check (#87): refuse a write that claims another origin.
    if (request.method !== "GET" && isCrossOrigin(request, env)) {
      throw new HttpError(403, "csrf_check_failed", "cross-origin requests are not allowed");
    }
    return resolved.user;
  }

  // The session this caller authenticated with, when it is theirs:
  // used to mark the current session in the account session list.
  async function currentSessionId(request, user) {
    const resolved = await resolveSession(db, request);
    if (!resolved || resolved.user.id !== user.id) return null;
    return resolved.session.id;
  }

  return { handle, handleAuthed, routes: { describe, table: routes } };
}


// Can this user enable module `key` at all right now? A module is
// unavailable only while a module:<key> gate flag exists and resolves
// OFF for the user; with no gate flag defined, or the flag on, the
// module is available and enablement is purely the user's toggle.
function moduleAvailable(flags, key) {
  const gateKey = `module:${key}`;
  return !(gateKey in flags) || Boolean(flags[gateKey]);
}

// The public shape of one module for /api/v1/modules: catalogue metadata
// from the module definition plus this user's enablement state and
// whether the module is available to them at all (see moduleAvailable).
function moduleEntry(m, enabled, available) {
  return {
    key: m.key,
    name: m.name,
    description: m.description ?? "",
    implemented: m.implemented,
    available,
    enabled,
  };
}

// Request bodies are capped at 64 KB (M7, #50): no Toolbox payload
// is legitimately larger, and an uncapped read lets any caller make
// the Worker buffer (and then store) arbitrarily large rows. The
// content-length header is checked first as a fast path; the read
// itself is then enforced chunk by chunk, so a missing or lying
// header cannot slip an oversized body past the cap and the body is
// never fully buffered once it exceeds the cap.
export const MAX_BODY_BYTES = 64 * 1024;

async function readJson(request) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, "payload_too_large", `request body must be at most ${MAX_BODY_BYTES} bytes`);
  }
  let text;
  if (request.body && typeof request.body.getReader === "function") {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "payload_too_large", `request body must be at most ${MAX_BODY_BYTES} bytes`);
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(buf);
  } else {
    text = await request.text();
    if (text.length > MAX_BODY_BYTES) {
      throw new HttpError(413, "payload_too_large", `request body must be at most ${MAX_BODY_BYTES} bytes`);
    }
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "validation_error", "request body must be valid JSON");
  }
}

// Stamp the request_id into a JSON error body ({error: {...}}) so the
// caller can quote it and the exact log row can be found. Non-JSON and
// non-error responses pass through untouched.
async function withRequestId(response, requestId) {
  try {
    const ct = response.headers.get("content-type") ?? "";
    if (response.status < 400 || !ct.includes("application/json")) return response;
    const parsed = await response.clone().json();
    if (parsed && typeof parsed === "object"
      && parsed.error && typeof parsed.error === "object"
      && parsed.error.request_id === undefined) {
      parsed.error.request_id = requestId;
      return new Response(JSON.stringify(parsed), response);
    }
    return response;
  } catch {
    return response;
  }
}

// After dispatch: extract the error code/message for the log row and
// stamp the request_id into the error body. MCP failures arrive as
// HTTP 200 with the error recorded on obs by handleMcp; REST failures
// are read from the JSON error body here.
async function finalizeError(response, obs) {
  if (obs.errorCode) {
    return {
      response,
      status: response.status,
      errorCode: obs.errorCode,
      errorMessage: obs.errorMessage ?? null,
    };
  }
  if (response.status < 400) {
    return { response, status: response.status, errorCode: null, errorMessage: null };
  }
  let parsed = null;
  try {
    parsed = await response.clone().json();
  } catch {
    parsed = null;
  }
  const errObj = parsed && typeof parsed === "object" ? parsed.error : null;
  if (!errObj || typeof errObj !== "object") {
    return {
      response,
      status: response.status,
      errorCode: response.status >= 500 ? "internal_error" : null,
      errorMessage: null,
    };
  }
  let out = response;
  if (errObj.request_id === undefined) {
    errObj.request_id = obs.requestId;
    out = new Response(JSON.stringify(parsed), response);
  }
  return {
    response: out,
    status: response.status,
    errorCode: typeof errObj.code === "string" ? errObj.code : null,
    errorMessage: typeof errObj.message === "string" ? errObj.message : null,
  };
}

// ---------- MCP (JSON-RPC 2.0, streamable-HTTP style single POST) ----------

async function handleMcp(ctx, request, obs) {
  if (request.method !== "POST") throw new HttpError(400, "validation_error", "MCP endpoint requires POST");
  const msg = await readJson(request);
  // Streamable HTTP (2025-06-18+): after initialize the client sends
  // the negotiated version in MCP-Protocol-Version, and a value the
  // server does not support must be refused with a 400. Absent is
  // allowed (older clients). `initialize` is exempt: it is where an
  // unsupported version gets negotiated down, so a header there must
  // not stop the request.
  const headerVersion = request.headers.get("mcp-protocol-version");
  const isInitialize = !Array.isArray(msg) && msg?.method === "initialize";
  if (!isInitialize && headerVersion !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(headerVersion)) {
    throw new HttpError(400, "validation_error",
      `unsupported MCP-Protocol-Version; supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}`);
  }
  // JSON-RPC batches are deliberately not implemented (issue #70): one
  // HTTP request is one call for the daily cap, the request log and
  // retry safety, and no known client sends them (protocol 2025-06-18
  // removed them). See docs/contracts.md.
  if (Array.isArray(msg)) {
    throw new HttpError(400, "validation_error", "JSON-RPC batches are not supported; send one message per request");
  }
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    throw new HttpError(400, "validation_error", "invalid JSON-RPC request");
  }
  if (obs) obs.name = msg.method;
  const reply = (result) => jsonResponse(200, { jsonrpc: "2.0", id: msg.id ?? null, result });
  const rpcError = (code, message) => {
    // JSON-RPC errors ride an HTTP 200; record them on obs so the
    // request log carries the failure (and its request_id).
    if (obs) {
      obs.errorCode = `jsonrpc_${code}`;
      obs.errorMessage = message;
    }
    return jsonResponse(200, {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code, message, ...(obs ? { request_id: obs.requestId } : {}) },
    });
  };

  switch (msg.method) {
    case "initialize": {
      // Name only the modules this user could actually switch on.
      // A module whose module:<key> flag resolves off for them is
      // dark: enabling it at /tools is refused (module_not_available),
      // so naming it here would send the agent down a path that does
      // not exist (PR #167 review, #166). With no gate flag defined
      // for a module this lists it exactly as the static string did.
      const flags = await effectiveFlags(ctx.db, ctx.user.id);
      const named = registry.list()
        .filter((m) => m.implemented)
        .filter((m) => !(`module:${m.key}` in flags) || flags[`module:${m.key}`])
        .map((m) => m.key);
      return reply({
        protocolVersion: negotiateProtocolVersion(msg.params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: "toolbox", version: SERVER_VERSION },
        instructions: `Toolbox is an agent-first suite of personal-admin modules (${named.join(", ")}) behind this one MCP endpoint. Your tool list contains only the modules your human has enabled; if one you need is missing, ask them to enable it at https://toolbox.txe.app/tools rather than failing silently. Dates are America/Denver calendar days. The full agent guide is at https://toolbox.txe.app/docs.`,
      });
    }
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "ping":
      return reply({});
    case "tools/list": {
      // Only this user's enabled modules contribute tools, plus the
      // core submit_feedback tool (issue #17) while the `feedback`
      // flag resolves on for this user; with the flag off the tool
      // is not registered at all.
      const tools = await registry.mcpToolsFor(ctx.db, ctx.user.id);
      if (await feedbackEnabled(ctx.db, ctx.user.id)) tools.push(SUBMIT_FEEDBACK_TOOL.def);
      return reply({ tools });
    }
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      const mod = registry.moduleForTool(name);
      if (obs) {
        obs.name = typeof name === "string" ? name : "tools/call";
        obs.module = mod?.key ?? null;
      }
      // The core submit_feedback tool (issue #17) is not a module
      // tool: it dispatches here while the `feedback` flag resolves
      // on for this user, with the same schema enforcement and error
      // shape as a module call. With the flag off it falls through to
      // the unknown-tool error below, exactly like a tool that was
      // never registered.
      if (!mod && name === SUBMIT_FEEDBACK_TOOL.def.name
        && await feedbackEnabled(ctx.db, ctx.user.id)) {
        try {
          validateArgs(SUBMIT_FEEDBACK_TOOL.def.inputSchema, args);
        } catch (err) {
          if (err instanceof HttpError && err.code === "validation_error") {
            return rpcError(-32602, err.message);
          }
          throw err;
        }
        try {
          const { body } = await SUBMIT_FEEDBACK_TOOL.handler(ctx, args);
          return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
        } catch (err) {
          if (err instanceof HttpError) {
            const body = {
              error: {
                code: err.code,
                message: err.message,
                ...(obs ? { request_id: obs.requestId } : {}),
              },
            };
            if (obs) {
              obs.errorCode = err.code;
              obs.errorMessage = err.message;
            }
            return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true });
          }
          throw err;
        }
      }
      if (!mod) return rpcError(-32602, `unknown tool: ${name}`);
      const enabled = await registry.enabledKeys(ctx.db, ctx.user.id);
      if (!enabled.includes(mod.key)) {
        return rpcError(-32602, `tool module '${mod.key}' is not enabled for this user`);
      }
      const tool = mod.mcpTools.find((t) => t.def.name === name);
      // A10 (#82): the declared inputSchema is enforced server-side by
      // the shared validation kernel before the handler runs; a schema
      // violation is a JSON-RPC invalid-params error, not a tool error.
      try {
        validateArgs(tool.def.inputSchema, args);
      } catch (err) {
        if (err instanceof HttpError && err.code === "validation_error") {
          return rpcError(-32602, err.message);
        }
        throw err;
      }
      try {
        const { body } = await tool.handler(ctx, args);
        return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
      } catch (err) {
        if (err instanceof HttpError) {
          const body = {
            error: {
              code: err.code,
              message: err.message,
              ...(obs ? { request_id: obs.requestId } : {}),
            },
          };
          if (obs) {
            obs.errorCode = err.code;
            obs.errorMessage = err.message;
          }
          return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true });
        }
        throw err;
      }
    }
    default:
      return rpcError(-32601, `method not found: ${msg.method}`);
  }
}
