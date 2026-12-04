// Toolbox app: one Worker, one MCP endpoint, tools as modules.
//
//   REST: /api/v1/...        (module routes, per the module contracts)
//   MCP:  POST /mcp          (JSON-RPC 2.0: initialize, tools/list, tools/call)
//   Core: GET /api/v1/tools  (module list + this user's enablement state)
//   Core: GET|PATCH /api/v1/modules (module catalogue + enable/disable)
//   Core: GET|POST /api/v1/tokens, DELETE /api/v1/tokens/<id>
//         (the caller's own API tokens: list / mint / revoke)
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
//       GET  /tools           module-enablement page (public shell).
//       GET  /connect         account page (renders per session state).
//   - API requests authenticate with a per-user bearer token
//     (core/auth.js authenticate()). Under the OAuth wrapper, an OAuth
//     access token is also accepted anywhere a bearer token is (it is
//     unwrapped via env.OAUTH_PROVIDER and resolved to the same user).
//   - The account endpoints (/api/v1/modules, /api/v1/tokens) ALSO
//     accept the browser session cookie, so the pages can act without a
//     pasted token; non-GET cookie requests must carry the
//     X-Toolbox-Page header (CSRF guard, core/sessions.js).
//   - Only a user's ENABLED modules expose routes or MCP tools.

import { authenticate, listUserTokens, mintToken, revokeUserToken } from "./core/auth.js";
import { handleMagicLinkRequest, handleMagicLinkVerify } from "./core/magic-links.js";
import { handleToolsPage } from "./core/tools-page.js";
import { handleConnectPage } from "./core/connect-page.js";
import {
  PAGE_HEADER, clearSessionCookieHeader, resolveSession, revokeSession,
} from "./core/sessions.js";
import { first } from "./core/db.js";
import { badRequest, errorResponse, jsonResponse, HttpError, notFound, unauthorized } from "./core/errors.js";
import { Registry } from "./core/registry.js";
import { caloriesModule } from "./tools/calories/index.js";
import { defaultProviders } from "./tools/calories/providers.js";
import { tasksModule } from "./tools/tasks/index.js";
import { expensesModule } from "./tools/expenses/index.js";
import { maintenanceModule } from "./tools/maintenance/index.js";

export const registry = new Registry([caloriesModule, tasksModule, expensesModule, maintenanceModule]);

const TOKENS_PATH = /^\/api\/v1\/tokens\/([^/]+)$/;

function isAccountApi(pathname) {
  return pathname === "/api/v1/modules" || pathname === "/api/v1/tokens" || TOKENS_PATH.test(pathname);
}

export function createApp({ db, foodProviders = null, env = {} }) {
  async function handle(request) {
    const url = new URL(request.url);
    // Health check: unauthenticated (see header comment).
    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse(200, { ok: true, service: "toolbox", version: "0.1.0" });
    }
    // Magic-link sign-in: unauthenticated by design (see header comment).
    if (url.pathname === "/auth/magic-link" && request.method === "POST") {
      try {
        return await handleMagicLinkRequest(db, env, request);
      } catch (err) {
        return errorResponse(err);
      }
    }
    if (url.pathname === "/auth/verify" && request.method === "GET") {
      try {
        return await handleMagicLinkVerify(db, request, registry);
      } catch (err) {
        console.error(err);
        return new Response("sign-in failed", { status: 500, headers: { "content-type": "text/plain" } });
      }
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
    // renders per the caller's session state, server-side.
    if (url.pathname === "/tools" && request.method === "GET") {
      return handleToolsPage();
    }
    if (url.pathname === "/connect" && request.method === "GET") {
      return handleConnectPage(db, request, registry);
    }
    // Account endpoints accept a bearer token OR the session cookie.
    if (isAccountApi(url.pathname)) {
      try {
        const user = await authenticateAny(request);
        return await handleAccountApi(request, url, user);
      } catch (err) {
        return errorResponse(err);
      }
    }
    try {
      const user = await authenticateBearer(request);
      return await handleAuthed(request, user);
    } catch (err) {
      return errorResponse(err);
    }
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
    return first(db, "SELECT id, name, email FROM core_users WHERE id = ?", Number(userId));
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

  // The account endpoints: module catalogue/toggles and the caller's
  // own API tokens. The tenant is always the authenticated user.
  async function handleAccountApi(request, url, user) {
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
  async function handleAuthed(request, user) {
    try {
      const url = new URL(request.url);
      const ctx = {
        db,
        user,
        env,
        foodProviders: foodProviders ?? defaultProviders(env),
      };

      if (url.pathname === "/mcp") return await handleMcp(ctx, request);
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
          if (!enabled.has(mod.key)) throw notFound("tool_not_enabled", `tool module '${mod.key}' is not enabled for this user`);
          const body = request.method === "GET" || request.method === "DELETE" ? null : await readJson(request);
          const { status, body: responseBody } = await route.run(ctx, match, body, url);
          return jsonResponse(status, responseBody);
        }
      }
      throw notFound("route_not_found", "route not found");
    } catch (err) {
      return errorResponse(err);
    }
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

async function readJson(request) {
  const text = await request.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "validation_error", "request body must be valid JSON");
  }
}

// ---------- MCP (JSON-RPC 2.0, streamable-HTTP style single POST) ----------

async function handleMcp(ctx, request) {
  if (request.method !== "POST") throw new HttpError(400, "validation_error", "MCP endpoint requires POST");
  const msg = await readJson(request);
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    throw new HttpError(400, "validation_error", "invalid JSON-RPC request");
  }
  const reply = (result) => jsonResponse(200, { jsonrpc: "2.0", id: msg.id ?? null, result });
  const rpcError = (code, message) =>
    jsonResponse(200, { jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });

  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "toolbox", version: "0.1.0" },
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
      if (!mod) return rpcError(-32602, `unknown tool: ${name}`);
      const enabled = await registry.enabledKeys(ctx.db, ctx.user.id);
      if (!enabled.includes(mod.key)) {
        return rpcError(-32602, `tool module '${mod.key}' is not enabled for this user`);
      }
      const tool = mod.mcpTools.find((t) => t.def.name === name);
      try {
        const { body } = await tool.handler(ctx, args);
        return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
      } catch (err) {
        if (err instanceof HttpError) {
          const body = { error: { code: err.code, message: err.message } };
          return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true });
        }
        throw err;
      }
    }
    default:
      return rpcError(-32601, `method not found: ${msg.method}`);
  }
}
