// Tool registry: the single place that decides which modules exist and
// which of them a given user can see. Token-minimal rule: a user's MCP
// tool list contains ONLY the tools of modules they have enabled.

import { all, run } from "./db.js";

export class Registry {
  constructor(modules) {
    this.modules = new Map(modules.map((m) => [m.key, m]));
  }

  get(key) {
    return this.modules.get(key);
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
    return rows.map((r) => r.tool_key).filter((k) => this.modules.has(k));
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
