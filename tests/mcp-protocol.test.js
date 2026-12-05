// MCP protocol polish (issue #70, L10): protocolVersion negotiation,
// JSON-RPC batches, and one version source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup } from "./helpers.js";
import { all } from "../src/core/db.js";
import {
  LATEST_PROTOCOL_VERSION, MAX_MCP_BATCH, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
} from "../src/core/version.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("one version source: SERVER_VERSION matches package.json, /health and serverInfo", async () => {
  assert.equal(SERVER_VERSION, pkg.version);
  const { app, client, tokens } = await setup();
  const health = await app.handle(new Request("http://test/health"));
  assert.equal((await health.json()).version, SERVER_VERSION);
  const init = await client.mcp(tokens.a, "initialize", { protocolVersion: LATEST_PROTOCOL_VERSION });
  assert.equal(init.json.result.serverInfo.version, SERVER_VERSION);
});

test("negotiation: a supported version is echoed, anything else gets the latest", async () => {
  const { client, tokens } = await setup();
  for (const v of SUPPORTED_PROTOCOL_VERSIONS) {
    const r = await client.mcp(tokens.a, "initialize", { protocolVersion: v });
    assert.equal(r.json.result.protocolVersion, v, v);
  }
  for (const bad of ["1999-01-01", "", "latest", 7, null, undefined]) {
    const r = await client.mcp(tokens.a, "initialize", { protocolVersion: bad });
    assert.equal(r.json.result.protocolVersion, LATEST_PROTOCOL_VERSION, String(bad));
  }
  const none = await client.mcp(tokens.a, "initialize", undefined);
  assert.equal(none.json.result.protocolVersion, LATEST_PROTOCOL_VERSION, "no params");
  assert.equal(negotiateProtocolVersion("2025-03-26"), "2025-03-26");
  assert.equal(SUPPORTED_PROTOCOL_VERSIONS[0], LATEST_PROTOCOL_VERSION);
});

const post = (client, token, body) => client.req("POST", "/mcp", { token, body });

test("batch: requests answer in order; notifications add no entry", async () => {
  const { client, tokens } = await setup();
  const r = await post(client, tokens.a, [
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: "two", method: "tools/list" },
  ]);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json));
  assert.deepEqual(r.json.map((e) => e.id), [1, "two"]);
  assert.deepEqual(r.json[0].result, {});
  assert.ok(Array.isArray(r.json[1].result.tools));
});

test("batch: all notifications is a bare 202; unknown methods and bad members get their own error entries", async () => {
  const { client, tokens } = await setup();
  const quiet = await post(client, tokens.a, [{ jsonrpc: "2.0", method: "notifications/initialized" }]);
  assert.equal(quiet.status, 202);

  const mixed = await post(client, tokens.a, [
    { jsonrpc: "2.0", id: 1, method: "nope" },
    { id: 2, method: "ping" },
    "junk",
    { jsonrpc: "2.0", id: 3, method: "ping" },
  ]);
  assert.equal(mixed.status, 200);
  assert.equal(mixed.json.length, 4);
  assert.equal(mixed.json[0].error.code, -32601);
  assert.equal(mixed.json[1].error.code, -32600);
  assert.equal(mixed.json[2].error.code, -32600);
  assert.deepEqual(mixed.json[3], { jsonrpc: "2.0", id: 3, result: {} });
});

test("batch: empty and oversized batches are 400s; a batch is one logged request", async () => {
  const { client, tokens, db } = await setup();
  const empty = await post(client, tokens.a, []);
  assert.equal(empty.status, 400);
  const big = await post(client, tokens.a,
    Array.from({ length: MAX_MCP_BATCH + 1 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" })));
  assert.equal(big.status, 400);

  const ok = await post(client, tokens.a, [
    { jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" },
  ]);
  assert.equal(ok.status, 200);
  const rows = await all(db, "SELECT name, surface FROM core_request_log WHERE name = 'batch'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].surface, "mcp");
});

test("batch: tools/call inside a batch keeps module enablement and tenancy", async () => {
  const { client, tokens } = await setup();
  const r = await post(client, tokens.c, [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "log_entry", arguments: {} } },
  ]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json[0].result.tools, [], "user C has no modules enabled");
  assert.equal(r.json[1].error.code, -32602, "disabled module's tool is refused inside a batch too");
});
