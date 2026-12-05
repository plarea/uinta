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
//   Core: GET|DELETE /api/v1/account, GET /api/v1/account/sessions,
//         DELETE /api/v1/account/sessions/<id>,
//         POST /api/v1/account/sessions/revoke-all
//         (account self-service, core/account.js; pages at / and
//         /account, issue #26)
//   Admin: /api/v1/admin/* + GET /admin (core/admin.js, core/admin-page.js)
//
// This module is the application only. The deployed Worker entry
// (src/worker.js) wraps it with the OAuth 2.1 provider
// (@cloudflare/workers-oauth-provider, see src/oauth.js), which fronts
// /mcp and injects env.OAUTH_PROVIDER for the rest.
//
// Auth (docs/tenancy-and-auth.md):
//   - Everything requires auth, with these public exceptions:
//       GET  /health          uptime/health probe; returns no user data.
//       POST /auth/magic-link request a magic-link sign-in email
//                             (generic response, no enumeration).
//       GET  /auth/verify     redeem a magic link; issues a bearer
//                             token AND a browser session cookie.
//       POST /auth/logout     revoke the browser session.
//       GET  /invite/<token>  invite landing page (public; the token
//                             is the credential).
//       POST /invite/<token>/accept
//                             accept an invite: find-or-create the
//                             account, start a session, land on
//                             /account (core/invites.js, issue #15).
//       GET  /                landing page (sign-in form, or the
//                             signed-in link list; renders per session).
//       GET  /account         account self-service (session-gated;
//                             anonymous visitors redirect to /).
//       GET  /tools           module-enablement page (public shell).
//       GET  /connect         account page (renders per session state).
//       GET  /admin           owner observability page (session-gated,
//                             admin only; everyone else gets 404).
//       GET  /docs            the agent guide (docs/agents.md rendered;
//                             core/docs-page.js, issue #32).
//       GET  /llms.txt        short plain-text summary for agents.
//       GET  /__test__/outbox latest stored email for an address;
//                             registered ONLY when TEST_OUTBOX=1
//                             (staging smoke tests, issue #23).
//   - API requests authenticate with a per-user bearer token
//     (core/auth.js authenticate()). Under the OAuth wrapper, an OAuth
//     access token is also accepted anywhere a bearer token is (it is
//     unwrapped via env.OAUTH_PROVIDER and resolved to the same user).
//   - The account endpoints (/api/v1/modules, /api/v1/tokens) ALSO
//     accept the browser session cookie, so the pages can act without a
//     pasted token; non-GET cookie requests must carry the
//     X-Toolbox-Page header (CSRF guard, core/sessions.js).
//   - Only a user's ENABLED modules expose routes or MCP tools.
//
// Observability (issue #20, core/observability.js): every authenticated
// API/MCP request — and every failed-auth attempt on the API surface —
// is logged to core_request_log (metadata only, never bodies) through
// the observe() pipeline below, which also enforces the two kill
// switches (service_paused, daily_call_cap). Every error response
// carries its request_id so a failure can be quoted and found.

import { authenticate, listUserTokens, mintToken, revokeUserToken } from "./core/auth.js";
import { handleMagicLinkRequest, handleMagicLinkVerify } from "./core/magic-links.js";
import { handleToolsPage } from "./core/tools-page.js";
import { handleConnectPage } from "./core/connect-page.js";
import { handleLandingPage } from "./core/landing-page.js";
import { handleAccountPage } from "./core/account-page.js";
import { handleAccountEndpoints } from "./core/account.js";
import { handleAdminApi } from "./core/admin.js";
import { handleAdminPage } from "./core/admin-page.js";
import { handleInviteAccept, handleInvitePage } from "./core/invites.js";
import { handleDocsPage, handleLlmsTxt } from "./core/docs-page.js";
import { handleTestOutbox, testOutboxEnabled } from "./core/test-outbox.js";
import {
  countUserCallsToday, getSettings, isAdmin, logRequest, parseSettings,
} from "./core/observability.js";
import {
  PAGE_HEADER, clearSessionCookieHeader, resolveSession, revokeSession,
} from "./core/sessions.js";
import { first } from "./core/db.js";
import { validateArgs } from "./core/validate.js";
import { badRequest, errorResponse, jsonResponse, HttpError, notFound, unauthorized } from "./core/errors.js";
import { Registry } from "./core/registry.js";
import { effectiveFlags } from "./core/flags.js";
import { caloriesModule } from "./tools/calories/index.js";
import { defaultProviders } from "./tools/calories/providers.js";
import { tasksModule } from "./tools/tasks/index.js";
import { expensesModule } from "./tools/expenses/index.js";
import { maintenanceModule } from "./tools/maintenance/index.js";

export const registry = new Registry([caloriesModule, tasksModule, expensesModule, maintenanceModule]);

const TOKENS_PATH = /^\/api\/v1\/tokens\/([^/]+)$/;
const ADMIN_PATH = /^\/api\/v1\/admin(\/|$)/;
const INVITE_PATH = /^\/invite\/([^/]+)$/;
const INVITE_ACCEPT_PATH = /^\/invite\/([^/]+)\/accept$/;

function isAccountApi(pathname) {
  return pathname === "/api/v1/modules" || pathname === "/api/v1/tokens" || TOKENS_PATH.test(pathname)
    || pathname === "/api/v1/account" || pathname.startsWith("/api/v1/account/")
    || pathname === "/api/v1/flags";
}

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

export function createApp({ db, foodProviders = null, env = {}, waitUntil = null }) {
  async function handle(request) {
    const url = new URL(request.url);
    const requestId = crypto.randomUUID();
    // Health check: unauthenticated (see header comment). Never logged,
    // never blocked by the kill switches.
    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse(200, { ok: true, service: "toolbox", version: "0.1.0" });
    }
    // Test outbox (issue #23): registered ONLY when TEST_OUTBOX=1
    // (staging). Lets the smoke suite read the sign-in email and
    // complete the real magic-link flow. Without the var this falls
    // through to the normal auth path and 404s like any unknown
    // route. Unauthenticated by design; on staging it sits behind
    // Cloudflare Access like the rest of the host.
    if (url.pathname === "/__test__/outbox" && request.method === "GET" && testOutboxEnabled(env)) {
      try {
        return await handleTestOutbox(db, url);
      } catch (err) {
        return await withRequestId(errorResponse(err), requestId);
      }
    }
    // Magic-link sign-in: unauthenticated by design (see header comment).
    if (url.pathname === "/auth/magic-link" && request.method === "POST") {
      try {
        return await handleMagicLinkRequest(db, env, request);
      } catch (err) {
        return await withRequestId(errorResponse(err), requestId);
      }
    }
    if (url.pathname === "/auth/verify" && request.method === "GET") {
      try {
        return await handleMagicLinkVerify(db, request, registry, env);
      } catch (err) {
        console.error(err);
        return new Response("sign-in failed", { status: 500, headers: { "content-type": "text/plain" } });
      }
    }
    // Invites (issue #15): public landing + acceptance. The invite
    // token is the credential; both endpoints are rate-limited per IP
    // inside core/invites.js.
    const inviteAcceptMatch = INVITE_ACCEPT_PATH.exec(url.pathname);
    if (inviteAcceptMatch && request.method === "POST") {
      try {
        return await handleInviteAccept(db, env, request, registry, decodeURIComponent(inviteAcceptMatch[1]));
      } catch (err) {
        console.error(err);
        return new Response("invite acceptance failed", { status: 500, headers: { "content-type": "text/plain" } });
      }
    }
    const inviteMatch = INVITE_PATH.exec(url.pathname);
    if (inviteMatch && request.method === "GET") {
      return handleInvitePage(db, request, decodeURIComponent(inviteMatch[1]));
    }
    // Logout: revoke the browser session (if any) and clear the cookie.
    // Idempotent and unauthenticated — a stale cookie must always be
    // clearable.
    if (url.pathname === "/auth/logout" && request.method === "POST") {
      await revokeSession(db, request);
      const res = jsonResponse(200, { ok: true });
      res.headers.set("set-cookie", clearSessionCookieHeader());
      return res;
    }
    // Pages: unauthenticated shells (see header comment). /connect
    // renders per the caller's session state, server-side; /admin is
    // session-gated and admin-only inside its handler.
    if (url.pathname === "/" && request.method === "GET") {
      return handleLandingPage(db, request);
    }
    if (url.pathname === "/account" && request.method === "GET") {
      return handleAccountPage(db, request);
    }
    if (url.pathname === "/tools" && request.method === "GET") {
      return handleToolsPage(db, request);
    }
    if (url.pathname === "/connect" && request.method === "GET") {
      return handleConnectPage(db, request, registry);
    }
    if (url.pathname === "/admin" && request.method === "GET") {
      return handleAdminPage(db, request, env);
    }
    // Agent documentation: public, static content (issue #32).
    if (url.pathname === "/docs" && request.method === "GET") {
      return handleDocsPage();
    }
    if (url.pathname === "/llms.txt" && request.method === "GET") {
      return handleLlmsTxt();
    }
    // Admin endpoints: bearer OR session (like the account endpoints),
    // then the admin check inside. Exempt from the kill switches — the
    // owner must be able to reach them precisely when the service is
    // paused (they are how it gets unpaused).
    if (ADMIN_PATH.test(url.pathname)) {
      try {
        const user = await authenticateAny(request);
        return await observe(request, user, { requestId, adminSurface: true },
          (obs) => handleAdminApi(db, env, request, url, user, readJson));
      } catch (err) {
        return await authFailure(request, err, requestId);
      }
    }
    // Account endpoints accept a bearer token OR the session cookie.
    if (isAccountApi(url.pathname)) {
      try {
        const user = await authenticateAny(request);
        return await observe(request, user, { requestId },
          () => handleAccountApi(request, url, user));
      } catch (err) {
        return await authFailure(request, err, requestId);
      }
    }
    try {
      const user = await authenticateBearer(request);
      return await handleAuthed(request, user, { requestId });
    } catch (err) {
      return await authFailure(request, err, requestId);
    }
  }

  // An authentication failure on the API surface: logged with a null
  // user (a rejected token at noon is exactly the kind of failure the
  // log exists to find), answered with the error plus its request_id.
  // Non-API paths just get the error.
  async function authFailure(request, err, requestId) {
    const response = await withRequestId(errorResponse(err), requestId);
    const url = new URL(request.url);
    if (isApiSurface(url.pathname)) {
      const httpErr = err instanceof HttpError ? err : null;
      await scheduleLog({
        request_id: requestId,
        ts: new Date().toISOString(),
        user_id: null,
        surface: url.pathname === "/mcp" ? "mcp" : "rest",
        name: `${request.method} ${routeTemplate(url.pathname)}`,
        module: null,
        status: response.status,
        duration_ms: 0,
        error_code: httpErr?.code ?? "internal_error",
        error_message: httpErr?.message ?? "internal error",
      });
    }
    return response;
  }

  // The observability pipeline around one authenticated request:
  // kill switches first (service_paused, then the daily call cap for
  // non-admins), then dispatch, then the request_id is stamped into
  // any error body and the request is logged. Logging never fails the
  // request (logRequest swallows its own errors; here it is fired via
  // waitUntil where the runtime provides one).
  async function observe(request, user, opts, dispatch) {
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
      response = await dispatch(obs);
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

  // Bearer auth for the API surface: a tb_ token from core_api_tokens,
  // or — when running under the OAuth wrapper — an OAuth access token
  // issued by the provider (unwrapped to the grant's user). The OAuth
  // path only ever ADDS a way in for tokens the provider itself issued;
  // anything else still gets authenticate()'s 401.
  async function authenticateBearer(request) {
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
    const userId = summary?.userId ?? summary?.grant?.props?.userId;
    if (userId === undefined || userId === null) return null;
    return first(db, "SELECT id, name, email, is_admin FROM core_users WHERE id = ?", Number(userId));
  }

  // Account-endpoint auth: bearer token (either kind, as above) when an
  // Authorization header is present; otherwise the session cookie.
  // Cookie-authenticated writes require the page header (CSRF guard).
  async function authenticateAny(request) {
    if (request.headers.get("authorization")) return authenticateBearer(request);
    const resolved = await resolveSession(db, request);
    if (!resolved) throw unauthorized();
    if (request.method !== "GET" && request.headers.get(PAGE_HEADER) !== "1") {
      throw new HttpError(403, "csrf_check_failed", "session-authenticated writes must come from a Toolbox page");
    }
    return resolved.user;
  }

  // The session this caller authenticated with, when it is theirs:
  // used to mark the current session in the account session list.
  // Bearer/OAuth callers have no current session (null).
  async function currentSessionId(request, user) {
    const resolved = await resolveSession(db, request);
    if (!resolved || resolved.user.id !== user.id) return null;
    return resolved.session.id;
  }

  // The account endpoints: module catalogue/toggles, the caller's own
  // API tokens, and the account self-service endpoints (core/account.js).
  // The tenant is always the authenticated user.
  async function handleAccountApi(request, url, user) {
    if (url.pathname === "/api/v1/account" || url.pathname.startsWith("/api/v1/account/")) {
      return handleAccountEndpoints(db, env, request, url, user, await currentSessionId(request, user), registry);
    }
    // Caller read for feature flags (issue #22): the caller's own
    // effective flags. Read-only; flag administration is admin-only
    // and never exposed here or over MCP.
    if (url.pathname === "/api/v1/flags" && request.method === "GET") {
      return jsonResponse(200, { flags: await effectiveFlags(db, user.id) });
    }
    if (url.pathname === "/api/v1/modules" && request.method === "GET") {
      const enabled = new Set(await registry.enabledKeys(db, user.id));
      return jsonResponse(200, {
        modules: registry.list().map((m) => moduleEntry(m, enabled.has(m.key))),
      });
    }
    if (url.pathname === "/api/v1/modules" && request.method === "PATCH") {
      const body = await readJson(request);
      if (!body || typeof body.key !== "string" || typeof body.enabled !== "boolean") {
        throw badRequest("body must be { \"key\": \"<module key>\", \"enabled\": true|false }");
      }
      const mod = registry.get(body.key);
      if (!mod) throw notFound("module_not_found", `unknown module: ${body.key}`);
      await registry.setEnabled(db, user.id, mod.key, body.enabled);
      return jsonResponse(200, { module: moduleEntry(mod, body.enabled) });
    }
    if (url.pathname === "/api/v1/tokens" && request.method === "GET") {
      return jsonResponse(200, { tokens: await listUserTokens(db, user.id) });
    }
    if (url.pathname === "/api/v1/tokens" && request.method === "POST") {
      const body = await readJson(request);
      const label = body?.label === undefined ? "api" : body.label;
      if (typeof label !== "string" || label.length === 0 || label.length > 80) {
        throw badRequest("label must be a string of 1-80 characters");
      }
      const minted = await mintToken(db, user.id, label);
      // The plaintext is returned exactly once, in this response.
      return jsonResponse(201, {
        token: minted.token,
        id: minted.id,
        label: minted.label,
        created_at: minted.createdAt,
      });
    }
    const tokenMatch = TOKENS_PATH.exec(url.pathname);
    if (tokenMatch && request.method === "DELETE") {
      const result = await revokeUserToken(db, user.id, decodeURIComponent(tokenMatch[1]));
      if (result === null) throw notFound("token_not_found", "token not found");
      return jsonResponse(200, { ok: true });
    }
    throw notFound("route_not_found", "route not found");
  }

  // Everything after authentication: MCP, core reads, the account
  // endpoints, and module routes. Called by handle() once the caller is
  // resolved, and directly by the OAuth wrapper's API handler with the
  // grant's user.
  async function handleAuthed(request, user, opts = {}) {
    return observe(request, user, opts, async (obs) => {
      const url = new URL(request.url);
      const ctx = {
        db,
        user,
        env,
        foodProviders: foodProviders ?? defaultProviders(env),
      };

      if (url.pathname === "/mcp") return await handleMcp(ctx, request, obs);
      if (url.pathname === "/api/v1/tools" && request.method === "GET") {
        const enabled = new Set(await registry.enabledKeys(db, user.id));
        return jsonResponse(200, {
          tools: registry.list().map((m) => ({
            key: m.key, name: m.name, implemented: m.implemented, enabled: enabled.has(m.key),
          })),
        });
      }
      if (isAccountApi(url.pathname)) {
        return await handleAccountApi(request, url, user);
      }

      // Module REST routes, gated on the module being enabled for this user.
      const enabled = new Set(await registry.enabledKeys(db, user.id));
      for (const mod of registry.list()) {
        for (const route of mod.routes ?? []) {
          if (route.method !== request.method) continue;
          const match = route.pattern.exec(url.pathname);
          if (!match) continue;
          obs.module = mod.key;
          if (!enabled.has(mod.key)) throw notFound("tool_not_enabled", `tool module '${mod.key}' is not enabled for this user`);
          const body = request.method === "GET" || request.method === "DELETE" ? null : await readJson(request);
          const { status, body: responseBody } = await route.run(ctx, match, body, url);
          return jsonResponse(status, responseBody);
        }
      }
      throw notFound("route_not_found", "route not found");
    });
  }

  return { handle, handleAuthed };
}

// The public shape of one module for /api/v1/modules: catalogue metadata
// from the module definition plus this user's enablement state.
function moduleEntry(m, enabled) {
  return {
    key: m.key,
    name: m.name,
    description: m.description ?? "",
    implemented: m.implemented,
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
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "toolbox", version: "0.1.0" },
        instructions: "Toolbox is an agent-first suite of personal-admin modules (calories, tasks, maintenance) behind this one MCP endpoint. Your tool list contains only the modules your human has enabled; if one you need is missing, ask them to enable it at https://toolbox.txe.app/tools rather than failing silently. Dates are America/Denver calendar days. The full agent guide is at https://toolbox.txe.app/docs.",
      });
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "ping":
      return reply({});
    case "tools/list":
      // Only this user's enabled modules contribute tools.
      return reply({ tools: await registry.mcpToolsFor(ctx.db, ctx.user.id) });
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      const mod = registry.moduleForTool(name);
      if (obs) {
        obs.name = typeof name === "string" ? name : "tools/call";
        obs.module = mod?.key ?? null;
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
