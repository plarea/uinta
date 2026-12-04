// Toolbox Worker entry: one Worker, one MCP endpoint, tools as modules.
//
//   REST: /api/v1/...        (module routes, per the module contracts)
//   MCP:  POST /mcp          (JSON-RPC 2.0: initialize, tools/list, tools/call)
//   Core: GET /api/v1/tools  (module list + this user's enablement state)
//
// Everything requires auth (core/auth.js), with three public exceptions:
//   GET  /health          uptime/health probe; returns no user data.
//   POST /auth/magic-link request a magic-link sign-in email (generic
//                         response, no account enumeration).
//   GET  /auth/verify     redeem a magic link; issues a bearer token.
// See core/magic-links.js. Only a user's ENABLED modules expose routes
// or MCP tools to that user.

import { authenticate } from "./core/auth.js";
import { handleMagicLinkRequest, handleMagicLinkVerify } from "./core/magic-links.js";
import { errorResponse, jsonResponse, HttpError, notFound } from "./core/errors.js";
import { Registry } from "./core/registry.js";
import { caloriesModule } from "./tools/calories/index.js";
import { defaultProviders } from "./tools/calories/providers.js";
import { tasksModule } from "./tools/tasks/index.js";
import { expensesModule } from "./tools/expenses/index.js";
import { maintenanceModule } from "./tools/maintenance/index.js";

export const registry = new Registry([caloriesModule, tasksModule, expensesModule, maintenanceModule]);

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
        return await handleMagicLinkVerify(db, request);
      } catch (err) {
        console.error(err);
        return new Response("sign-in failed", { status: 500, headers: { "content-type": "text/plain" } });
      }
    }
    try {
      const user = await authenticate(db, request);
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
  return { handle };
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

// Cloudflare Worker entry point. env.DB is the D1 binding (wrangler.toml).
export default {
  async fetch(request, env) {
    const app = createApp({ db: env.DB, env });
    return app.handle(request);
  },
};
