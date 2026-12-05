// MCP protocol polish (issue #70, L10): protocolVersion negotiation,
// JSON-RPC batches, and one version source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { all } from "../src/core/db.js";
import {
  LATEST_PROTOCOL_VERSION, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS,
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

test("batches are refused with a clear 400 and run nothing", async () => {
  const { client, tokens, db } = await setup();
  await registry.setEnabled(db, 1, "tasks", true);
  const calls = [
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_list", arguments: { name: "x" } } },
  ];
  for (const body of [calls, []]) {
    const r = await client.req("POST", "/mcp", { token: tokens.a, body });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "validation_error");
    assert.match(r.json.error.message, /batches are not supported/);
  }
  const lists = await all(db, "SELECT id FROM task_lists");
  assert.equal(lists.length, 0, "no member of a refused batch ran");
  const control = await client.mcp(tokens.a, "tools/call", { name: "create_list", arguments: { name: "x" } });
  assert.equal(control.status, 200);
  assert.equal((await all(db, "SELECT id FROM task_lists")).length, 1, "the same call alone does run (control)");
  // One message per request still works.
  const one = await client.req("POST", "/mcp", { token: tokens.a, body: calls[0] });
  assert.equal(one.status, 200);
  assert.deepEqual(one.json.result, {});
});

test("a notification is answered 202 with no body, and the version header gate applies to it", async () => {
  const { app, tokens } = await setup();
  const note = (headers = {}) => app.handle(new Request("http://test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.a}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  }));
  const none = await note();
  assert.equal(none.status, 202);
  assert.equal(await none.text(), "");
  assert.equal((await note({ "mcp-protocol-version": LATEST_PROTOCOL_VERSION })).status, 202);
  // The first request after initialize is this notification, so it is
  // gated like any other non-initialize message.
  assert.equal((await note({ "mcp-protocol-version": "1999-01-01" })).status, 400);
});

test("MCP-Protocol-Version header: absent or supported is served; an unsupported value is a 400", async () => {
  const { app, tokens } = await setup();
  const call = (headers) => app.handle(new Request("http://test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.a}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }));
  assert.equal((await call({})).status, 200, "absent");
  for (const v of SUPPORTED_PROTOCOL_VERSIONS) {
    assert.equal((await call({ "mcp-protocol-version": v })).status, 200, v);
  }
  // initialize is where versions are negotiated down, so a header there
  // must not stop it.
  const init = await app.handle(new Request("http://test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.a}`, "content-type": "application/json", "mcp-protocol-version": "2099-01-01" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01" } }),
  }));
  assert.equal(init.status, 200);
  assert.equal((await init.json()).result.protocolVersion, LATEST_PROTOCOL_VERSION);
  for (const bad of ["1999-01-01", "", "latest"]) {
    const res = await call({ "mcp-protocol-version": bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    const body = await res.json();
    assert.equal(body.error.code, "validation_error");
    assert.ok(body.error.request_id, "error carries a request_id");
  }
});
