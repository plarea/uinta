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
import { effectiveFlags } from "./flags.js";

export class Registry {
  constructor(modules) {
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
    const keys = rows.map((r) => r.tool_key).filter((k) => this.modules.has(k));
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
