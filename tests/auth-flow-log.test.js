// Auth-flow correlation helpers (issue #178, core/auth-flow-log.js):
// flow ids are UUID-shaped correlation labels — validated before they
// are trusted into a log line or a URL — and the step logger emits
// exactly one structured JSON line with undefined fields dropped.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validFlowId,
  flowIdFromParams,
  flowIdForParams,
  flowIdFromNext,
  redirectHostOf,
  logAuthFlowStep,
} from "../src/core/auth-flow-log.js";

const UUID = "123e4567-e89b-42d3-a456-426614174000";

test("validFlowId accepts UUIDs and nothing else", () => {
  assert.equal(validFlowId(UUID), UUID);
  assert.equal(validFlowId(UUID.toUpperCase()), UUID.toUpperCase());
  assert.equal(validFlowId("not-a-uuid"), null);
  assert.equal(validFlowId(`${UUID}extra`), null);
  assert.equal(validFlowId(""), null);
  assert.equal(validFlowId(null), null);
  assert.equal(validFlowId(undefined), null);
  assert.equal(validFlowId(42), null);
});

test("flowIdFromParams / flowIdForParams read or mint", () => {
  const withFlow = new URLSearchParams({ flow: UUID, client_id: "x" });
  assert.equal(flowIdFromParams(withFlow), UUID);
  assert.equal(flowIdForParams(withFlow), UUID);

  const without = new URLSearchParams({ client_id: "x" });
  assert.equal(flowIdFromParams(without), null);
  const minted = flowIdForParams(without);
  assert.ok(validFlowId(minted), "a fresh id is minted when none is carried");

  const bogus = new URLSearchParams({ flow: "javascript:alert(1)" });
  assert.equal(flowIdFromParams(bogus), null);
  assert.ok(validFlowId(flowIdForParams(bogus)), "a bogus carried id is replaced, not trusted");
});

test("flowIdFromNext finds the id inside an authorize continuation only", () => {
  assert.equal(flowIdFromNext(`/oauth/authorize?client_id=a&flow=${UUID}`), UUID);
  assert.equal(flowIdFromNext("/connect"), null);
  // A flow param on a non-authorize continuation is not an authorize
  // flow and must not be read as one.
  assert.equal(flowIdFromNext(`/tools?flow=${UUID}`), null);
  assert.equal(flowIdFromNext(`/connect?flow=${UUID}`), null);
  assert.equal(flowIdFromNext(`/account?flow=${UUID}`), null);
  assert.equal(flowIdFromNext("/oauth/authorize?client_id=a"), null);
  assert.equal(flowIdFromNext("/oauth/authorize?flow=nope"), null);
  assert.equal(flowIdFromNext(null), null);
  assert.equal(flowIdFromNext(""), null);
  assert.equal(flowIdFromNext(undefined), null);
});

test("redirectHostOf returns the host and never the URI", () => {
  assert.equal(redirectHostOf("https://client.example.com/callback?code=secret"), "client.example.com");
  assert.equal(redirectHostOf("http://127.0.0.1:8976/callback"), "127.0.0.1:8976");
  assert.equal(redirectHostOf("not a url"), null);
  assert.equal(redirectHostOf(""), null);
});

test("logAuthFlowStep emits one JSON line, undefined fields dropped", () => {
  const original = console.log;
  const seen = [];
  console.log = (line) => seen.push(line);
  try {
    logAuthFlowStep("authorize_show", { flow_id: UUID, client_id: "abc", outcome: undefined });
  } finally {
    console.log = original;
  }
  assert.equal(seen.length, 1);
  assert.deepEqual(JSON.parse(seen[0]), {
    source: "auth_flow",
    step: "authorize_show",
    flow_id: UUID,
    client_id: "abc",
  });
});
