// Sign-in and invite failures use the standard error treatment (issue
// #84, A12): a request_id in the body (and an x-request-id header), a
// core_request_log row under a fixed route name (never the URL, which
// holds a token), and the standard JSON error shape for JSON clients.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, testEnv } from "./helpers.js";
import { createApp } from "../src/index.js";
import { all } from "../src/core/db.js";
import { HttpError } from "../src/core/errors.js";

// A db whose queries on the sign-in and invite tables throw, so the
// handlers fail with a non-HttpError. The request log table still works.
function faultyDb(db, error = new Error("boom: forced failure")) {
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") {
        return (sql) => {
          if (/core_magic_links|core_invites/.test(sql)) throw error;
          return target.prepare(sql);
        };
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function faultyApp(error) {
  const { db } = await setup();
  return { db, app: createApp({ db: faultyDb(db, error), env: testEnv() }) };
}

const TOKEN = `inv_${"a1".repeat(32)}`;
const logRows = (db) => all(db, "SELECT * FROM core_request_log ORDER BY ts");

test("verify failure, JSON client: standard error with request_id, logged under a fixed name", async (t) => {
  const { app, db } = await faultyApp();
  const errors = t.mock.method(console, "error", () => {});
  const res = await app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ token: "ml_abc" }),
  }));
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error.code, "internal_error");
  assert.ok(body.error.request_id);
  assert.equal(res.headers.get("x-request-id"), body.error.request_id);
  assert.ok(!JSON.stringify(body).includes("boom"), "internal detail is not returned");
  assert.equal(errors.mock.callCount(), 1, "the exception is logged once");

  const rows = await logRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].request_id, body.error.request_id);
  assert.equal(rows[0].name, "POST /auth/verify");
  assert.equal(rows[0].status, 500);
  assert.equal(rows[0].error_code, "internal_error");
  assert.equal(rows[0].user_id, null);
});

test("verify failure, browser: an HTML page showing the request_id; the cause is logged once", async (t) => {
  const { app, db } = await faultyApp();
  const errors = t.mock.method(console, "error", () => {});
  const res = await app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "token=ml_abc",
  }));
  assert.equal(res.status, 500);
  assert.equal(errors.mock.callCount(), 1, "the exception is logged once");
  assert.match(String(errors.mock.calls[0].arguments[0]), /boom: forced failure/);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  const id = res.headers.get("x-request-id");
  assert.ok(id && html.includes(id), "the page shows the request id");
  assert.ok(!html.includes("boom"));
  assert.equal((await logRows(db))[0].request_id, id);
});

test("invite accept and landing failures: request_id, logged by route template (never the token)", async () => {
  const { app, db } = await faultyApp();
  const accept = await app.handle(new Request(`http://test/invite/${TOKEN}/accept`, { method: "POST" }));
  const landing = await app.handle(new Request(`http://test/invite/${TOKEN}`));
  for (const res of [accept, landing]) {
    assert.equal(res.status, 500);
    const id = res.headers.get("x-request-id");
    assert.ok(id && (await res.text()).includes(id));
  }
  const rows = await logRows(db);
  assert.deepEqual(rows.map((r) => r.name).sort(), ["GET /invite/:token", "POST /invite/:token/accept"]);
  assert.ok(!JSON.stringify(rows).includes(TOKEN), "the token is in no log column");
});

test("an HttpError on a sign-in route keeps its own status, code and message, with a request_id", async () => {
  const { app, db } = await faultyApp(new HttpError(409, "conflict_demo", "that is already done"));
  const json = await app.handle(new Request("http://test/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ token: "ml_abc" }),
  }));
  assert.equal(json.status, 409);
  const body = await json.json();
  assert.equal(body.error.code, "conflict_demo");
  assert.ok(body.error.request_id);

  const page = await app.handle(new Request(`http://test/invite/${TOKEN}`));
  assert.equal(page.status, 409);
  assert.match(await page.text(), /that is already done/);

  const rows = await logRows(db);
  assert.deepEqual(rows.map((r) => [r.status, r.error_code]), [[409, "conflict_demo"], [409, "conflict_demo"]]);
});

test("a malformed %-escape in an invite URL is the generic invalid page and writes no log row", async () => {
  const { db } = await setup();
  const app = createApp({ db, env: testEnv() });
  const landing = await app.handle(new Request("http://test/invite/%ZZ"));
  const accept = await app.handle(new Request("http://test/invite/%ZZ/accept", { method: "POST" }));
  for (const res of [landing, accept]) {
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Invite link invalid or expired/);
  }
  assert.equal((await logRows(db)).length, 0);
});

test("failure pages are never cached and send no referrer", async () => {
  const { app } = await faultyApp();
  const res = await app.handle(new Request(`http://test/auth/verify?token=ml_abc`));
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
});
