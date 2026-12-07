// In-product feedback (issue #17): a core feature gated by the
// `feedback` feature flag (migration 0020, default OFF).
//   - flag off: the MCP tool is not listed, tools/call treats it as
//     unknown, REST answers 404 feature_not_available;
//   - flag on (default or per-user target): submit_feedback and
//     POST /api/v1/feedback file rows tied to the submitting
//     account, with identical validation on both surfaces;
//   - the privacy contract: unknown fields are refused (nothing is
//     attached implicitly), and there is no user-facing read surface;
//   - the per-account daily cap answers 429 feedback_rate_limited;
//   - the owner reads submissions via GET /api/v1/admin/feedback
//     and the /admin Feedback section, regardless of the flag;
//   - account deletion removes the user's feedback rows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, sessionCookie } from "./helpers.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { all, first, run } from "../src/core/db.js";
import { FEEDBACK_DAILY_LIMIT, countFeedbackToday, submitFeedback } from "../src/core/feedback.js";
import { addDays, denverDate, denverDayRangeUtc } from "../src/core/time.js";

const NOW = new Date().toISOString();

// Fixed instants for the rate-limit tests: one hour into the current
// Denver day, and one hour into the previous one. Seeds are stamped
// with these, direct submitFeedback calls pin ctx.now to them, and
// the surface tests inject the same instant as the app clock (the
// `now` setup option), so the cap tests never depend on the wall
// clock — a run straddling Denver midnight used to be able to flake
// the 429 assertions (the seeds and the count each read their own
// `new Date()`).
const TODAY = denverDate();
const NOW_FIXED = new Date(Date.parse(denverDayRangeUtc(TODAY).start) + 3_600_000);
const YESTERDAY_FIXED = new Date(Date.parse(denverDayRangeUtc(addDays(TODAY, -1)).start) + 3_600_000);

async function flagRow(db) {
  return first(db, "SELECT * FROM core_flags WHERE key = 'feedback'");
}

async function setFlagDefault(db, on) {
  await run(db, "UPDATE core_flags SET default_enabled = ? WHERE key = 'feedback'", on ? 1 : 0);
}

async function setFlagForUser(db, userId, on) {
  const flag = await flagRow(db);
  await run(
    db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (?, 'user', ?, NULL, NULL, ?, ?)`,
    flag.id, userId, on ? 1 : 0, NOW,
  );
}

async function makeAdmin(db) {
  const user = await createUser(db, { name: "Owner", email: "owner@example.com" });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  return { user, session: await sessionCookie(db, user.id), token: await issueToken(db, user.id, "test") };
}

async function seedFeedback(db, userId, n, { category = "bug", at = NOW_FIXED.toISOString() } = {}) {
  for (let i = 0; i < n; i++) {
    await run(
      db,
      `INSERT INTO core_feedback (user_id, category, summary, detail, context, created_at)
       VALUES (?, ?, ?, NULL, NULL, ?)`,
      userId, category, `seeded ${i}`, at,
    );
  }
}

test("migration 0020 seeds the feedback flag default OFF and the table enforces the category CHECK", async () => {
  const { db, users } = await setup();
  const flag = await flagRow(db);
  assert.ok(flag, "the feedback flag exists after migrations");
  assert.equal(flag.default_enabled, 0);

  await run(
    db,
    "INSERT INTO core_feedback (user_id, category, summary, created_at) VALUES (?, 'praise', 'great', ?)",
    users.a.id, NOW,
  );
  await assert.rejects(
    run(
      db,
      "INSERT INTO core_feedback (user_id, category, summary, created_at) VALUES (?, 'rant', 'bad', ?)",
      users.a.id, NOW,
    ),
    /CHECK constraint failed/,
  );
});

test("flag off: tool unlisted, MCP call is unknown-tool, REST is 404 feature_not_available", async () => {
  const { client, tokens } = await setup();

  const tools = await client.mcpList(tokens.a);
  assert.ok(!tools.some((t) => t.name === "submit_feedback"), "tool absent from tools/list");

  const call = await client.mcp(tokens.a, "tools/call", {
    name: "submit_feedback",
    arguments: { category: "bug", summary: "it broke" },
  });
  assert.equal(call.json.error.code, -32602);
  assert.match(call.json.error.message, /unknown tool/);

  const rest = await client.req("POST", "/api/v1/feedback", {
    token: tokens.a, body: { category: "bug", summary: "it broke" },
  });
  assert.equal(rest.status, 404);
  assert.equal(rest.json.error.code, "feature_not_available");
});

test("flag on: MCP and REST file the same shape, tied to the submitting account", async () => {
  const { db, client, tokens, users } = await setup();
  await setFlagDefault(db, true);

  const tools = await client.mcpList(tokens.a);
  const tool = tools.find((t) => t.name === "submit_feedback");
  assert.ok(tool, "tool listed while the flag is on");
  assert.match(tool.description, /approved sharing/, "the tool description states the privacy contract");

  const viaMcp = await client.mcpCall(tokens.a, "submit_feedback", {
    category: "bug",
    summary: "get_today failed",
    detail: "Said 500 with request_id abc",
    context: "Was logging lunch",
  });
  assert.equal(viaMcp.category, "bug");
  assert.equal(viaMcp.summary, "get_today failed");
  assert.equal(viaMcp.detail, "Said 500 with request_id abc");
  assert.equal(viaMcp.context, "Was logging lunch");
  assert.ok(Number.isInteger(viaMcp.id));
  assert.ok(typeof viaMcp.created_at === "string");

  const viaRest = await client.req("POST", "/api/v1/feedback", {
    token: tokens.b, body: { category: "feature_request", summary: "dark mode" },
  });
  assert.equal(viaRest.status, 201);
  assert.deepEqual(Object.keys(viaRest.json).sort(), Object.keys(viaMcp).sort(), "REST and MCP shapes match");
  assert.equal(viaRest.json.detail, null, "omitted detail is null, not invented");
  assert.equal(viaRest.json.context, null, "omitted context is null, not invented");

  const rows = await all(db, "SELECT user_id, category FROM core_feedback ORDER BY id");
  assert.deepEqual(rows.map((r) => [r.user_id, r.category]), [
    [users.a.id, "bug"],
    [users.b.id, "feature_request"],
  ]);
});

test("flag targeting is per user: a user target turns it on for one account only", async () => {
  const { db, client, tokens, users } = await setup();
  await setFlagForUser(db, users.a.id, true);

  assert.ok((await client.mcpList(tokens.a)).some((t) => t.name === "submit_feedback"));
  assert.ok(!(await client.mcpList(tokens.b)).some((t) => t.name === "submit_feedback"));

  const bRest = await client.req("POST", "/api/v1/feedback", {
    token: tokens.b, body: { category: "praise", summary: "love it" },
  });
  assert.equal(bRest.status, 404);
  assert.equal(bRest.json.error.code, "feature_not_available");

  const aRest = await client.req("POST", "/api/v1/feedback", {
    token: tokens.a, body: { category: "praise", summary: "love it" },
  });
  assert.equal(aRest.status, 201);
});

test("validation is identical on both surfaces, and unknown fields are refused", async () => {
  const { db, client, tokens } = await setup();
  await setFlagDefault(db, true);

  for (const bad of [
    { summary: "no category" },
    { category: "bug" },
    { category: "rant", summary: "bad category" },
    { category: "bug", summary: "   " },
    { category: "bug", summary: "x".repeat(501) },
    // The privacy contract's enforcement: nothing implicit is accepted.
    { category: "bug", summary: "ok", user_agent: "Mozilla/5.0" },
    { category: "bug", summary: "ok", email: "a@example.com" },
  ]) {
    const rest = await client.req("POST", "/api/v1/feedback", { token: tokens.a, body: bad });
    assert.equal(rest.status, 400, `REST ${JSON.stringify(bad).slice(0, 40)}`);
    assert.equal(rest.json.error.code, "validation_error");
    // Over MCP the same schema rejection is a protocol-level
    // invalid-params error (-32602), the suite-wide convention for
    // schema violations (A10, #82) — not a tool result.
    const mcp = await client.mcp(tokens.a, "tools/call", { name: "submit_feedback", arguments: bad });
    assert.equal(mcp.json.error.code, -32602, `MCP ${JSON.stringify(bad).slice(0, 40)}`);
  }
  assert.equal((await all(db, "SELECT id FROM core_feedback")).length, 0, "nothing invalid was stored");
});

test("rate limit: the (cap+1)th submission of the day is 429 on both surfaces; other accounts are unaffected", async () => {
  const { db, client, tokens, users } = await setup({ now: () => NOW_FIXED });
  await setFlagDefault(db, true);
  await seedFeedback(db, users.a.id, FEEDBACK_DAILY_LIMIT);

  const rest = await client.req("POST", "/api/v1/feedback", {
    token: tokens.a, body: { category: "other", summary: "one too many" },
  });
  assert.equal(rest.status, 429);
  assert.equal(rest.json.error.code, "feedback_rate_limited");

  const mcp = await client.mcpCall(tokens.a, "submit_feedback", { category: "other", summary: "one too many" });
  assert.equal(mcp.error.code, "feedback_rate_limited");

  const b = await client.req("POST", "/api/v1/feedback", {
    token: tokens.b, body: { category: "other", summary: "still fine" },
  });
  assert.equal(b.status, 201, "the cap is per account");

  const count = await first(db, "SELECT COUNT(*) AS n FROM core_feedback WHERE user_id = ?", users.a.id);
  assert.equal(count.n, FEEDBACK_DAILY_LIMIT, "the refused submissions stored nothing");
});

test("rate limit: admins are exempt, matching the daily call cap convention", async () => {
  const { db, client } = await setup({ now: () => NOW_FIXED });
  await setFlagDefault(db, true);
  const admin = await makeAdmin(db);
  await seedFeedback(db, admin.user.id, FEEDBACK_DAILY_LIMIT);
  const r = await client.req("POST", "/api/v1/feedback", {
    token: admin.token, body: { category: "other", summary: "owner filing" },
  });
  assert.equal(r.status, 201);
});

test("rate limit: the cap resets on the next Denver day — yesterday's rows do not count", async () => {
  const { db, client, tokens, users } = await setup({ now: () => NOW_FIXED });
  await setFlagDefault(db, true);
  await seedFeedback(db, users.a.id, FEEDBACK_DAILY_LIMIT, { at: YESTERDAY_FIXED.toISOString() });

  // The count covers only the Denver day of the supplied instant.
  assert.equal(await countFeedbackToday(db, users.a.id, YESTERDAY_FIXED), FEEDBACK_DAILY_LIMIT);
  assert.equal(await countFeedbackToday(db, users.a.id, NOW_FIXED), 0);

  // A submission pinned to today succeeds, and its created_at is the
  // same instant the cap counted against (one clock for both).
  const { status, body } = await submitFeedback(
    { db, user: users.a, now: NOW_FIXED },
    { category: "other", summary: "new day, new report" },
  );
  assert.equal(status, 201);
  assert.equal(body.created_at, NOW_FIXED.toISOString());
  assert.equal(await countFeedbackToday(db, users.a.id, NOW_FIXED), 1);

  // Through the real surface too: the app clock is pinned to
  // NOW_FIXED, so the surface counts against the same Denver day.
  const rest = await client.req("POST", "/api/v1/feedback", {
    token: tokens.a, body: { category: "other", summary: "via rest" },
  });
  assert.equal(rest.status, 201);
});

test("rate limit: concurrent submissions at the boundary cannot overshoot the cap", async () => {
  const { db, users } = await setup();
  await setFlagDefault(db, true);
  await seedFeedback(db, users.a.id, FEEDBACK_DAILY_LIMIT - 1);

  // Five submissions race for the one remaining slot, all pinned to
  // the same instant. The cap is a condition on the INSERT itself,
  // so exactly one lands no matter how the calls interleave — a
  // count-then-insert check would let several through.
  const ctx = { db, user: users.a, now: NOW_FIXED };
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) =>
      submitFeedback(ctx, { category: "bug", summary: `racer ${i}` })),
  );
  const landed = results.filter((r) => r.status === "fulfilled");
  const refused = results.filter((r) => r.status === "rejected");
  assert.equal(landed.length, 1);
  assert.equal(refused.length, 4);
  for (const r of refused) {
    assert.equal(r.reason.status, 429);
    assert.equal(r.reason.code, "feedback_rate_limited");
  }
  assert.equal(await countFeedbackToday(db, users.a.id, NOW_FIXED), FEEDBACK_DAILY_LIMIT);
});

test("no user-facing read surface: GET /api/v1/feedback does not exist and no read tool is listed", async () => {
  const { db, client, tokens } = await setup();
  await setFlagDefault(db, true);
  const r = await client.req("GET", "/api/v1/feedback", { token: tokens.a });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "route_not_found");
  const names = (await client.mcpList(tokens.a)).map((t) => t.name).filter((n) => n.includes("feedback"));
  assert.deepEqual(names, ["submit_feedback"]);
});

test("admin read: owner only, newest first, attributed, filterable, paginated — and readable with the flag off", async () => {
  const { db, client, tokens, users, sessions } = await setup({ withSessions: true });
  await setFlagDefault(db, true);
  await client.req("POST", "/api/v1/feedback", {
    token: tokens.a, body: { category: "bug", summary: "first" },
  });
  await client.req("POST", "/api/v1/feedback", {
    token: tokens.b, body: { category: "praise", summary: "second" },
  });

  const anon = await client.req("GET", "/api/v1/admin/feedback");
  assert.equal(anon.status, 401);
  const bearer = await client.req("GET", "/api/v1/admin/feedback", { token: tokens.a });
  assert.equal(bearer.status, 401, "admin is never reachable with a data credential");
  const nonAdmin = await client.req("GET", "/api/v1/admin/feedback", { session: sessions.a });
  assert.equal(nonAdmin.status, 404, "non-admin session: the admin surface does not confirm itself");

  const admin = await makeAdmin(db);
  const list = await client.req("GET", "/api/v1/admin/feedback", { session: admin.session });
  assert.equal(list.status, 200);
  assert.equal(list.json.feedback.length, 2);
  assert.equal(list.json.feedback[0].summary, "second", "newest first");
  assert.equal(list.json.feedback[0].user_id, users.b.id);
  assert.equal(list.json.feedback[1].user_id, users.a.id);

  const bugs = await client.req("GET", "/api/v1/admin/feedback?category=bug", { session: admin.session });
  assert.deepEqual(bugs.json.feedback.map((f) => f.summary), ["first"]);
  const badFilter = await client.req("GET", "/api/v1/admin/feedback?category=rant", { session: admin.session });
  assert.equal(badFilter.status, 400);

  const page1 = await client.req("GET", "/api/v1/admin/feedback?limit=1", { session: admin.session });
  assert.equal(page1.json.feedback.length, 1);
  assert.ok(page1.json.next_cursor, "a full page carries a next cursor");
  const page2 = await client.req("GET",
    `/api/v1/admin/feedback?limit=1&cursor=${encodeURIComponent(page1.json.next_cursor)}`,
    { session: admin.session });
  assert.equal(page2.json.feedback.length, 1);
  assert.notEqual(page2.json.feedback[0].id, page1.json.feedback[0].id);

  // The flag gates submissions, never the owner's read path.
  await setFlagDefault(db, false);
  const afterOff = await client.req("GET", "/api/v1/admin/feedback", { session: admin.session });
  assert.equal(afterOff.status, 200);
  assert.equal(afterOff.json.feedback.length, 2);
});

test("admin page renders the Feedback section with submissions escaped", async () => {
  const { db, app, client, tokens, users } = await setup({ withSessions: true });
  await setFlagDefault(db, true);
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", users.a.id);
  const hostile = "<script>alert(1)</script>";
  await client.req("POST", "/api/v1/feedback", {
    token: tokens.b, body: { category: "other", summary: hostile },
  });
  const res = await app.handle(new Request("http://test/admin", {
    headers: { cookie: await sessionCookie(db, users.a.id) },
  }));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("<h2>Feedback</h2>"));
  assert.ok(!body.includes(hostile), "the raw summary never reaches the page");
  assert.ok(body.includes("&lt;script&gt;"), "the summary renders escaped");
});

test("account deletion removes the user's feedback and leaves everyone else's", async () => {
  const { db, client, tokens, users, sessions } = await setup({ withSessions: true });
  await setFlagDefault(db, true);
  await client.req("POST", "/api/v1/feedback", {
    token: tokens.a, body: { category: "bug", summary: "keep mine" },
  });
  await client.req("POST", "/api/v1/feedback", {
    token: tokens.b, body: { category: "bug", summary: "delete mine" },
  });

  const del = await client.req("DELETE", "/api/v1/account", { session: sessions.b });
  assert.equal(del.status, 200);

  const rows = await all(db, "SELECT user_id, summary FROM core_feedback");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, users.a.id);
  assert.equal(rows[0].summary, "keep mine");
});
