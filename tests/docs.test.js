// Documentation surfaces (issue #32): /docs renders the agent guide
// from docs/agents.md, /llms.txt serves the short summary, the MCP
// initialize response carries instructions, and the generated guide
// module cannot drift from the markdown source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { setup } from "./helpers.js";
import { AGENTS_GUIDE_MD } from "../src/core/agents-guide-content.js";
import { guideModuleSource } from "../scripts/build-docs.mjs";

async function raw(app, path) {
  const res = await app.handle(new Request(`http://test${path}`));
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test("GET /docs renders the agent guide with its key sections", async () => {
  const { app } = await setup();
  const r = await raw(app, "/docs");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  for (const section of [
    "What Toolbox is", "Connect", "The module model", "Module catalog",
    "Conventions you must know", "Errors and limits", "Advising your human", "Support",
  ]) {
    assert.ok(r.text.includes(section), `missing section: ${section}`);
  }
  // Exact tool names from the registry appear in the catalog.
  for (const tool of ["log_entry", "get_today", "create_task", "get_due", "create_asset", "get_due_maintenance"]) {
    assert.ok(r.text.includes(tool), `missing tool: ${tool}`);
  }
  // The status table rendered as a table, and code spans survived.
  assert.ok(r.text.includes("<table>"), "status table not rendered");
  assert.ok(r.text.includes("daily_cap_exceeded"));
  assert.ok(r.text.includes("request_id"));
});

test("GET /llms.txt is plain text with the required lines", async () => {
  const { app } = await setup();
  const r = await raw(app, "/llms.txt");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/plain/);
  assert.ok(r.text.includes("https://toolbox.txe.app/mcp"));
  assert.ok(r.text.includes("https://toolbox.txe.app/docs"));
  assert.ok(r.text.toLowerCase().includes("oauth"));
});

test("MCP initialize returns the instructions string", async () => {
  const { client, tokens } = await setup();
  const r = await client.mcp(tokens.a, "initialize", { protocolVersion: "2025-03-26" });
  const instructions = r.json?.result?.instructions;
  assert.equal(typeof instructions, "string");
  assert.ok(instructions.includes("https://toolbox.txe.app/docs"));
  assert.ok(instructions.includes("America/Denver"));
  assert.ok(instructions.includes("enabled"));
});

test("the served guide cannot drift from docs/agents.md", async () => {
  const md = await readFile(new URL("../docs/agents.md", import.meta.url), "utf8");
  assert.equal(AGENTS_GUIDE_MD, md);
  const generated = await readFile(new URL("../src/core/agents-guide-content.js", import.meta.url), "utf8");
  assert.equal(generated, guideModuleSource(md));
});

test("landing and connect pages link the agent guide", async () => {
  const { app } = await setup();
  for (const path of ["/", "/connect"]) {
    const r = await raw(app, path);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('href="/docs"'), `${path} does not link /docs`);
  }
});
