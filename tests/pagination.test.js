// A8 (#78): every list operation is bounded by one pagination
// convention (limit default 50 / max 200, opaque offset cursor,
// next_cursor in the response), enforced identically on REST and MCP;
// calories get_range makes a constant number of queries regardless
// of span.

import { test } from "node:test";
import assert from "node:assert/strict";

import { setup } from "./helpers.js";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createApp, registry } from "../src/index.js";
import { createUser, issueToken, mintToken, listUserTokens } from "../src/core/auth.js";
import { createSession, listUserSessions } from "../src/core/sessions.js";
import { listInvites } from "../src/core/invites.js";
import { listFlagsWithTargets } from "../src/core/flags.js";
import { setSetting } from "../src/core/observability.js";
import { all, run } from "../src/core/db.js";
import { encodeCursor } from "../src/core/pagination.js";
import { makeClient, sessionCookie, testEnv } from "./helpers.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const NOW = "2026-12-04T00:00:00.000Z";

async function makeAdmin(db, email = "admin@example.com") {
  const user = await createUser(db, { name: "Admin", email });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  const token = await issueToken(db, user.id, "test");
  return { user, token };
}

// ---------- tasks ----------

async function seedTasks(db, userId, count) {
  const listId = crypto.randomUUID();
  await run(
    db,
    "INSERT INTO task_lists (id, user_id, name, created_at, updated_at, deleted_at) VALUES (?, ?, 'Seed', ?, ?, NULL)",
    listId, userId, NOW, NOW,
  );
  for (let i = 0; i < count; i++) {
    await run(
      db,
      `INSERT INTO task_items (id, user_id, list_id, title, notes, due_date, priority, status,
         completed_at, position, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, NULL, NULL, 'normal', 'open', NULL, ?, ?, ?, NULL)`,
      crypto.randomUUID(), userId, listId, `task ${String(i).padStart(3, "0")}`,
      i + 1, NOW, NOW,
    );
  }
  return listId;
}

test("list_tasks pages with limit/cursor, identically on MCP and REST", async () => {
  const { db, users, tokens, client } = await setup();
  await registry.setEnabled(db, users.a.id, "tasks", true);
  await seedTasks(db, users.a.id, 60);

  // Default page: 50 + a cursor.
  const first = await client.mcpCall(tokens.a, "list_tasks", {});
  assert.equal(first.tasks.length, 50);
  assert.equal(typeof first.next_cursor, "string");

  // Second page: the remaining 10, cursor exhausted, no overlap.
  const second = await client.mcpCall(tokens.a, "list_tasks", { cursor: first.next_cursor });
  assert.equal(second.tasks.length, 10);
  assert.equal(second.next_cursor, null);
  const ids = new Set([...first.tasks, ...second.tasks].map((t) => t.id));
  assert.equal(ids.size, 60);

  // Explicit small pages walk the whole list in order.
  const seen = [];
  let cursor;
  do {
    const page = await client.mcpCall(tokens.a, "list_tasks", { limit: 25, cursor });
    seen.push(...page.tasks.map((t) => t.title));
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(seen.length, 60);
  assert.equal(seen[0], "task 000");
  assert.equal(seen[59], "task 059");

  // REST parity: same paging through query parameters.
  const r1 = await client.req("GET", "/api/v1/tasks?limit=25", { token: tokens.a });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.tasks.length, 25);
  const r2 = await client.req("GET", `/api/v1/tasks?limit=25&cursor=${r1.json.next_cursor}`, { token: tokens.a });
  assert.equal(r2.json.tasks.length, 25);
  assert.equal(r2.json.tasks[0].id, first.tasks[25].id);
});

test("list bounds are enforced identically on REST and MCP", async () => {
  const { db, users, tokens, client } = await setup();
  await registry.setEnabled(db, users.a.id, "tasks", true);
  await seedTasks(db, users.a.id, 3);

  // limit above the max: MCP -32602, REST 400, same message.
  const m = await client.mcp(tokens.a, "tools/call", { name: "list_tasks", arguments: { limit: 201 } });
  assert.equal(m.json.error?.code, -32602);
  const r = await client.req("GET", "/api/v1/tasks?limit=201", { token: tokens.a });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "validation_error");
  assert.match(r.json.error.message, /limit must be <= 200/);

  // limit at the max is fine; a non-numeric REST limit is a 400.
  const ok = await client.req("GET", "/api/v1/tasks?limit=200", { token: tokens.a });
  assert.equal(ok.status, 200);
  const nan = await client.req("GET", "/api/v1/tasks?limit=abc", { token: tokens.a });
  assert.equal(nan.status, 400);

  // A garbage cursor is rejected on both surfaces: REST 400; over
  // MCP it surfaces as a handler error (the cursor's encoding is not
  // schema-expressible, so like occurred_at it is checked in the
  // handler, not by the kernel).
  const mc = await client.mcp(tokens.a, "tools/call", { name: "list_tasks", arguments: { cursor: "!!!" } });
  assert.equal(mc.json.result?.isError, true);
  assert.match(JSON.stringify(mc.json.result?.structuredContent ?? {}), /cursor is not valid/);
  const rc = await client.req("GET", "/api/v1/tasks?cursor=!!!", { token: tokens.a });
  assert.equal(rc.status, 400);
  assert.match(rc.json.error.message, /cursor is not valid/);
});

test("list_lists is bounded and keeps the Inbox first", async () => {
  const { db, users, tokens, client } = await setup();
  await registry.setEnabled(db, users.a.id, "tasks", true);
  for (const name of ["Alpha", "Beta", "Gamma", "Delta"]) {
    const r = await client.mcpCall(tokens.a, "create_list", { name });
    assert.equal(r.list.name, name);
  }
  // Inbox (auto-created) + 4 = 5 lists; pages of 2 walk all of them.
  const names = [];
  let cursor;
  do {
    const page = await client.mcpCall(tokens.a, "list_lists", { limit: 2, cursor });
    names.push(...page.lists.map((l) => l.name));
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(names.length, 5);
  assert.equal(names[0], "Inbox");
});

// ---------- maintenance ----------

test("list_assets and get_asset_maintenance are bounded on both surfaces", async () => {
  const { db, users, tokens, client } = await setup();
  await registry.setEnabled(db, users.a.id, "maintenance", true);

  let firstAssetId;
  for (let i = 0; i < 55; i++) {
    const r = await client.mcpCall(tokens.a, "create_asset", { name: `asset ${String(i).padStart(2, "0")}` });
    if (i === 0) firstAssetId = r.asset.id;
  }
  const p1 = await client.mcpCall(tokens.a, "list_assets", {});
  assert.equal(p1.assets.length, 50);
  const p2 = await client.mcpCall(tokens.a, "list_assets", { cursor: p1.next_cursor });
  assert.equal(p2.assets.length, 5);
  assert.equal(p2.next_cursor, null);

  const r1 = await client.req("GET", "/api/v1/maintenance/assets?limit=10", { token: tokens.a });
  assert.equal(r1.json.assets.length, 10);
  assert.equal(typeof r1.json.next_cursor, "string");

  // 55 service records on the first asset: the records list pages,
  // the (empty) tasks list stays empty, one shared cursor.
  for (let i = 0; i < 55; i++) {
    await run(
      db,
      `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at, cost_cents,
         notes, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?, NULL)`,
      crypto.randomUUID(), users.a.id, firstAssetId, `service ${i}`,
      `2026-01-${String((i % 28) + 1).padStart(2, "0")}`, NOW, NOW,
    );
  }
  let recordsSeen = 0;
  let cursor;
  do {
    const page = await client.mcpCall(tokens.a, "get_asset_maintenance", { id: firstAssetId, limit: 20, cursor });
    assert.equal(page.tasks.length, 0);
    recordsSeen += page.records.length;
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(recordsSeen, 55);

  const rr = await client.req("GET", `/api/v1/maintenance/assets/${firstAssetId}/maintenance?limit=20`, { token: tokens.a });
  assert.equal(rr.json.records.length, 20);
  assert.equal(typeof rr.json.next_cursor, "string");
});

// ---------- calories get_range: constant query count ----------

test("get_range makes a constant number of queries regardless of span", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  await setSetting(db, "signups_enabled", "true");
  const user = await createUser(db, { name: "Range" });
  await registry.setEnabled(db, user.id, "calories", true);
  const token = await issueToken(db, user.id, "test");
  await run(
    db,
    `INSERT INTO cal_settings (user_id, target_kcal, target_protein_g, goal, timezone)
     VALUES (?, 2000, 100, 'maintain', 'America/Denver')`,
    user.id,
  );
  const entry = async (date, kcal, protein) => {
    await run(
      db,
      `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description, quantity,
         serving_label, kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note, created_at, deleted_at)
       VALUES (?, ?, ?, ?, 'lunch', 'seed', 1, '1 bowl', ?, ?, 10, 5, 'manual', NULL, NULL, NULL, ?, NULL)`,
      crypto.randomUUID(), user.id, date, `${date}T18:00:00.000Z`, kcal, protein, `${date}T18:00:00.000Z`,
    );
  };
  await entry("2026-01-05", 500, 30);
  await entry("2026-01-05", 300, 20);
  await entry("2026-06-15", 700, 40);

  // A counting handle over the same database: every prepare() is a
  // statement the request issues.
  const counter = { total: 0, cal: 0 };
  const countingDb = {
    prepare: (sql) => {
      counter.total++;
      if (/cal_entries|cal_settings/.test(sql)) counter.cal++;
      return db.prepare(sql);
    },
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
  const app = createApp({ db: countingDb, env: testEnv() });
  const client = makeClient(app);

  const measure = async (args) => {
    counter.total = 0;
    counter.cal = 0;
    const res = await client.mcpCall(token, "get_range", args);
    return { res, total: counter.total, cal: counter.cal };
  };

  // Warm-up: the first authenticated request also stamps the token's
  // last_used_at (throttled in authenticate()); that one-off write is
  // pipeline noise, not part of the operation's query shape.
  await client.mcpCall(token, "get_range", { from: "2026-01-01", to: "2026-01-02" });

  const week = await measure({ from: "2026-01-01", to: "2026-01-07" });
  const year = await measure({ from: "2026-01-01", to: "2027-01-01" });

  // The calories statements are exactly the grouped aggregate, the
  // settings read, and the entries scan — for BOTH spans; and the
  // whole request's statement count does not grow with the span.
  assert.equal(week.cal, 3);
  assert.equal(year.cal, 3);
  assert.equal(year.total, week.total);

  // Shape and totals semantics are unchanged.
  assert.equal(week.res.days.length, 7);
  assert.equal(year.res.days.length, 366);
  const jan5 = week.res.days.find((d) => d.date === "2026-01-05");
  assert.equal(jan5.nutrition.kcal, 800);
  assert.equal(jan5.nutrition.protein_g, 50);
  assert.equal(jan5.entry_count, 2);
  assert.equal(jan5.target_kcal, 2000);
  assert.equal(jan5.remaining_kcal, 1200);
  const jan6 = week.res.days.find((d) => d.date === "2026-01-06");
  assert.equal(jan6.entry_count, 0);
  assert.equal(jan6.nutrition.kcal, 0);
  assert.equal(jan6.remaining_kcal, 2000);
  assert.equal(week.res.entries.length, 2);
  assert.equal(year.res.entries.length, 3);

  // The range's day for 2026-01-05 matches get_today's day exactly.
  const today = await client.mcpCall(token, "get_today", { date: "2026-01-05" });
  assert.deepEqual(jan5, today.day);
});

// ---------- core lists ----------

test("core list functions apply the shared bound", async () => {
  const { db } = await setup();
  const user = await createUser(db, { name: "Core" });

  for (let i = 0; i < 55; i++) await mintToken(db, user.id, `t${i}`);
  assert.equal((await listUserTokens(db, user.id)).length, 50);
  assert.equal((await listUserTokens(db, user.id, { cursor: encodeCursor(50) })).length, 5);
  // A limit above the max clamps to the max rather than failing.
  assert.equal((await listUserTokens(db, user.id, { limit: 500 })).length, 55);

  for (let i = 0; i < 55; i++) await createSession(db, user.id);
  assert.equal((await listUserSessions(db, user.id)).length, 50);
  assert.equal((await listUserSessions(db, user.id, { limit: 10 })).length, 10);

  for (let i = 0; i < 55; i++) {
    await run(
      db,
      `INSERT INTO core_invites (id, email, token_hash, note, created_by, created_at, expires_at)
       VALUES (?, ?, ?, NULL, NULL, ?, '2027-01-01T00:00:00.000Z')`,
      crypto.randomUUID(), `inv${i}@example.com`, `hash-${i}`, NOW,
    );
  }
  assert.equal((await listInvites(db)).length, 50);
  assert.equal((await listInvites(db, { cursor: encodeCursor(50) })).length, 5);

  for (let i = 0; i < 55; i++) {
    await run(
      db,
      "INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)",
      `page-flag-${String(i).padStart(2, "0")}`, NOW, NOW,
    );
  }
  // 55 seeded here plus the four flags the migrations seed
  // (`feedback` 0020 #17, `module:recipes` 0019 #166, `module:notes`
  // 0021 #18, `module:expenses` 0023 #176 — they sort first):
  // page 1 is the bound (the four seeds plus page-flag-00..45),
  // page 2 is exactly the remaining nine — pinned by key, so an
  // off-by-N offset cannot pass by returning the wrong page-flag
  // rows.
  const flagsPage1 = await listFlagsWithTargets(db);
  assert.equal(flagsPage1.length, 50);
  const flagsPage2 = await listFlagsWithTargets(db, { cursor: encodeCursor(50) });
  assert.equal(flagsPage2.length, 9);
  assert.deepEqual(flagsPage2.map((f) => f.key), [
    "page-flag-46", "page-flag-47", "page-flag-48", "page-flag-49", "page-flag-50",
    "page-flag-51", "page-flag-52", "page-flag-53", "page-flag-54",
  ]);
});

test("admin invites/flags and account sessions endpoints page via query params", async () => {
  const { db, users, client } = await setup();
  // Admin and account endpoints are session-only (#39): browser sessions, not bearer tokens.
  const { user: admin } = await makeAdmin(db);
  const adminSession = await sessionCookie(db, admin.id);

  for (let i = 0; i < 12; i++) {
    await run(
      db,
      `INSERT INTO core_invites (id, email, token_hash, note, created_by, created_at, expires_at)
       VALUES (?, ?, ?, NULL, NULL, ?, '2027-01-01T00:00:00.000Z')`,
      crypto.randomUUID(), `adm${i}@example.com`, `adm-hash-${i}`, NOW,
    );
    await run(
      db,
      "INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)",
      `adm-flag-${String(i).padStart(2, "0")}`, NOW, NOW,
    );
  }
  const inv = await client.req("GET", "/api/v1/admin/invites?limit=5", { session: adminSession });
  assert.equal(inv.status, 200);
  assert.equal(inv.json.invites.length, 5);
  const inv2 = await client.req("GET", `/api/v1/admin/invites?limit=5&cursor=${inv.json.next_cursor}`, { session: adminSession });
  assert.equal(inv2.json.invites.length, 5);
  assert.notEqual(inv2.json.invites[0].id, inv.json.invites[0].id);

  const fl = await client.req("GET", "/api/v1/admin/flags?limit=5", { session: adminSession });
  assert.equal(fl.json.flags.length, 5);
  assert.equal(typeof fl.json.next_cursor, "string");

  // Sessions for user A: seed 12, page by 5 through the account API.
  for (let i = 0; i < 12; i++) await createSession(db, users.a.id);
  const aSession = await sessionCookie(db, users.a.id);
  const s1 = await client.req("GET", "/api/v1/account/sessions?limit=5", { session: aSession });
  assert.equal(s1.status, 200);
  assert.equal(s1.json.sessions.length, 5);
  const s2 = await client.req("GET", `/api/v1/account/sessions?limit=5&cursor=${s1.json.next_cursor}`, { session: aSession });
  assert.equal(s2.json.sessions.length, 5);
  assert.notEqual(s2.json.sessions[0].id, s1.json.sessions[0].id);
});
