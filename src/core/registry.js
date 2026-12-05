// Tool registry: the single place that decides which modules exist and
// which of them a given user can see. Token-minimal rule: a user's MCP
// tool list contains ONLY the tools of modules they have enabled.
//
// Feature-flag gating (issue #22): if a flag named "module:<key>"
// exists, a module counts as enabled for a user only when the user
// has it enabled AND the flag resolves on for them. With no such flag
// the behavior is exactly the raw enablement rows. Because every
// surface (MCP tools/list + tools/call, module REST routes, the
// module catalogue) reads enablement through enabledKeys() below,
// this one integration point gates them all.

import { all, run } from "./db.js";
import { HttpError, notFound } from "./errors.js";
import { effectiveFlags } from "./flags.js";

// Construction-time validation (A11, #83). Dispatch is first-match-wins
// for both MCP tool names (moduleForTool) and REST routes (app.js), so
// a duplicate key, tool name or route would silently shadow the earlier
// registration and an agent's call would run the wrong operation. The
// registry therefore refuses to boot with a bad module set: required
// fields present and well-typed, keys unique, tool names unique across
// the whole registry, (method, pattern) route pairs unique, and no two
// same-method route patterns overlapping. All checks are O(n) or
// O(routes^2) over a handful of modules at startup, so they cost
// nothing at request time.
function validateModules(modules) {
  const fail = (msg) => {
    throw new Error(`registry: ${msg}`);
  };
  if (!Array.isArray(modules)) fail("modules must be an array");

  modules.forEach((mod, i) => {
    if (mod === null || typeof mod !== "object") fail(`module at index ${i} is not an object`);
    if (typeof mod.key !== "string" || mod.key === "") {
      fail(`module at index ${i} has an invalid key (expected a non-empty string)`);
    }
    if (typeof mod.name !== "string" || mod.name === "") {
      fail(`module "${mod.key}" has an invalid name (expected a non-empty string)`);
    }
    if (typeof mod.implemented !== "boolean") {
      fail(`module "${mod.key}" has an invalid implemented flag (expected a boolean)`);
    }
    if (!Array.isArray(mod.mcpTools)) fail(`module "${mod.key}" has invalid mcpTools (expected an array)`);
    for (const tool of mod.mcpTools) {
      if (tool === null || typeof tool !== "object" || typeof tool.def?.name !== "string" || tool.def.name === "") {
        fail(`module "${mod.key}" declares an MCP tool with no valid def.name`);
      }
    }
    if (!Array.isArray(mod.routes)) fail(`module "${mod.key}" has invalid routes (expected an array)`);
    for (const route of mod.routes) {
      if (
        route === null || typeof route !== "object" ||
        typeof route.method !== "string" || route.method === "" ||
        !(route.pattern instanceof RegExp)
      ) {
        fail(`module "${mod.key}" declares a route with an invalid method or pattern (expected { method: string, pattern: RegExp })`);
      }
    }
  });

  const keyOwner = new Map();
  modules.forEach((mod, i) => {
    if (keyOwner.has(mod.key)) {
      fail(`duplicate module key "${mod.key}" (modules at indexes ${keyOwner.get(mod.key)} and ${i})`);
    }
    keyOwner.set(mod.key, i);
  });

  const toolOwner = new Map();
  for (const mod of modules) {
    for (const tool of mod.mcpTools) {
      const name = tool.def.name;
      if (toolOwner.has(name)) {
        const first = toolOwner.get(name);
        fail(first === mod.key
          ? `duplicate MCP tool name "${name}" declared twice by module "${mod.key}"`
          : `duplicate MCP tool name "${name}" declared by modules "${first}" and "${mod.key}"`);
      }
      toolOwner.set(name, mod.key);
    }
  }

  const routes = [];
  const routeOwner = new Map();
  for (const mod of modules) {
    for (const route of mod.routes) {
      const id = `${route.method} ${route.pattern.source} ${route.pattern.flags}`;
      if (routeOwner.has(id)) {
        const first = routeOwner.get(id);
        fail(first === mod.key
          ? `duplicate route ${route.method} ${route.pattern} declared twice by module "${mod.key}"`
          : `duplicate route ${route.method} ${route.pattern} declared by modules "${first}" and "${mod.key}"`);
      }
      routeOwner.set(id, mod.key);
      routes.push({ moduleKey: mod.key, method: route.method, pattern: route.pattern, sample: samplePath(route.pattern) });
    }
  }

  // Overlap: two different patterns for the same method overlap when
  // either one matches the sample path derived from the other, because
  // dispatch would then pick whichever was registered first.
  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      const a = routes[i];
      const b = routes[j];
      if (a.method !== b.method || a.sample === null || b.sample === null) continue;
      const witness = matches(a.pattern, b.sample) ? b.sample : matches(b.pattern, a.sample) ? a.sample : null;
      if (witness !== null) {
        fail(
          `overlapping routes for ${a.method}: ${a.pattern} (module "${a.moduleKey}") and ` +
          `${b.pattern} (module "${b.moduleKey}") both match "${witness}"`,
        );
      }
    }
  }
}

function matches(pattern, path) {
  pattern.lastIndex = 0;
  return pattern.test(path);
}

// Derive one concrete path an anchored route pattern matches, for the
// overlap check above. Route patterns in this codebase are anchored
// (/^...$/) and built from literal segments plus single-segment params
// (([^/]+) or ([^/]*)). Returns null for anything richer (alternation,
// character classes, quantifiers over literals, unanchored patterns);
// such patterns still get the exact-duplicate check, just no overlap
// check.
function samplePath(pattern) {
  const src = pattern.source;
  if (!src.startsWith("^") || !src.endsWith("$")) return null;
  let body = src.slice(1, -1);
  body = body.replace(/\(\[\^\/\]\+\)/g, "\u0000"); // ([^/]+) param segment
  body = body.replace(/\(\[\^\/\]\*\)/g, "\u0000"); // ([^/]*) param segment
  body = body.replace(/\\(.)/g, "$1"); // \/ -> /, \. -> ., etc.
  if (/[\\^$.*+?()[\]{}|]/.test(body)) return null;
  return body.replaceAll("\u0000", "x");
}

export class Registry {
  constructor(modules) {
    validateModules(modules);
    this.modules = new Map(modules.map((m) => [m.key, m]));
  }

  get(key) {
    return this.modules.get(key);
  }

  // Every registered module's declared user-data tables (A5, #58),
  // concatenated in registration order; each module's own list is
  // child-first. Account deletion builds its batch from this plus
  // core's own tables, so a module's tables are declared with the
  // module, never hard-coded in core. A module that forgets to
  // declare `userTables` (an array, possibly empty) is a programming
  // error and throws here rather than silently escaping deletion.
  userTables() {
    const tables = [];
    for (const mod of this.modules.values()) {
      if (!Array.isArray(mod.userTables)) {
        throw new Error(`module ${mod.key} does not declare userTables`);
      }
      tables.push(...mod.userTables);
    }
    return tables;
  }

  list() {
    return [...this.modules.values()];
  }

  async enabledKeys(db, userId) {
    const rows = await all(
      db,
      "SELECT tool_key FROM core_user_tools WHERE user_id = ? AND enabled = 1",
      userId,
    );
    const keys = rows
      .map((r) => r.tool_key)
      .filter((k) => this.modules.has(k))
      // A stub module (implemented: false) is never enabled in effect,
      // even if a stale core_user_tools row says otherwise (A14, #86):
      // rows written before setEnabled learned to refuse them must not
      // surface the stub as enabled on any surface.
      .filter((k) => this.modules.get(k).implemented);
    if (keys.length === 0) return keys;
    // Flag gate: effectiveFlags returns only DEFINED flags, so a
    // module is gated only when its "module:<key>" flag exists.
    const flags = await effectiveFlags(db, userId);
    return keys.filter((k) => {
      const flagKey = `module:${k}`;
      return !(flagKey in flags) || flags[flagKey];
    });
  }

  async setEnabled(db, userId, toolKey, enabled) {
    const mod = this.modules.get(toolKey);
    if (!mod) throw notFound("module_not_found", `unknown module: ${toolKey}`);
    // Enabling a stub (implemented: false) is refused (A14, #86): the
    // module has no tools or routes, so an enabled row would advertise
    // a capability that does not exist. Disabling stays allowed so a
    // stale row can always be cleaned up.
    if (enabled && !mod.implemented) {
      throw new HttpError(
        400,
        "module_not_implemented",
        `module '${toolKey}' is not available yet`,
      );
    }
    await run(
      db,
      `INSERT INTO core_user_tools (user_id, tool_key, enabled) VALUES (?, ?, ?)
       ON CONFLICT(user_id, tool_key) DO UPDATE SET enabled = excluded.enabled`,
      userId, toolKey, enabled ? 1 : 0,
    );
  }

  // MCP tool definitions visible to this user: enabled modules only.
  async mcpToolsFor(db, userId) {
    const keys = await this.enabledKeys(db, userId);
    const tools = [];
    for (const key of keys) {
      for (const tool of this.modules.get(key).mcpTools ?? []) tools.push(tool.def);
    }
    return tools;
  }

  // Find the module that owns an MCP tool name (regardless of enablement,
  // so the caller can produce a precise "not enabled" error).
  moduleForTool(toolName) {
    for (const mod of this.modules.values()) {
      if ((mod.mcpTools ?? []).some((t) => t.def.name === toolName)) return mod;
    }
    return null;
  }
}
