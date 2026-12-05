// A7 (#77): idempotency lives in ONE shared helper
// (src/core/idempotency.js), and concurrent retries with the same key
// replay the winner's response instead of returning 500.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setup, RITZ } from "./helpers.js";
import { registry } from "../src/index.js";
import { all, run } from "../src/core/db.js";
import { createIdempotency } from "../src/core/idempotency.js";

// ---------- concurrent duplicate-key requests (HTTP level) ----------

test("concurrent log_entry with the same key: one entry, two successful responses, no 500", async () => {
  const { client, tokens } = await setup();
  const body = { ...RITZ, idempotency_key: "race-cal-1" };
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/entries", { token: tokens.a, body }),
    client.req("POST", "/api/v1/entries", { token: tokens.a, body }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201], "one execution (201) and one replay (200)");
  assert.equal(r1.json.entry.id, r2.json.entry.id, "both responses name the same entry");
  assert.deepEqual(
    [r1.json.idempotent_replay, r2.json.idempotent_replay].sort(),
    [false, true],
    "exactly one response is the replay",
  );
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.json.day.entry_count, 1, "exactly one entry was created");
});

test("concurrent create_task with the same key: one task, two successful responses, no 500", async () => {
  const s = await setup();
  await registry.setEnabled(s.db, s.users.a.id, "tasks", true);
  const { client, tokens } = s;
  const body = { title: "Race me", idempotency_key: "race-task-1" };
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/tasks", { token: tokens.a, body }),
    client.req("POST", "/api/v1/tasks", { token: tokens.a, body }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  assert.equal(r1.json.task.id, r2.json.task.id);
  const listed = await client.req("GET", "/api/v1/tasks", { token: tokens.a });
  assert.equal(listed.json.tasks.length, 1, "exactly one task was created");
});

test("concurrent create_asset with the same key: one asset, two successful responses, no 500", async () => {
  const s = await setup();
  await registry.setEnabled(s.db, s.users.a.id, "maintenance", true);
  const { client, tokens } = s;
  const body = { name: "Truck", type: "vehicle", idempotency_key: "race-maint-1" };
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/maintenance/assets", { token: tokens.a, body }),
    client.req("POST", "/api/v1/maintenance/assets", { token: tokens.a, body }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  assert.equal(r1.json.asset.id, r2.json.asset.id);
  const rows = await all(s.db, "SELECT * FROM maint_assets WHERE user_id = ?", s.users.a.id);
  assert.equal(rows.length, 1, "exactly one asset was created");
});

test("concurrent same key with different payloads: one success, one 409, no 500", async () => {
  const { client, tokens } = await setup();
  const key = "race-cal-2";
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/entries", { token: tokens.a, body: { ...RITZ, idempotency_key: key } }),
    client.req("POST", "/api/v1/entries", { token: tokens.a, body: { ...RITZ, description: "Different food", idempotency_key: key } }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 409], "the loser conflicts, it does not 500");
  const conflict = [r1, r2].find((r) => r.status === 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");
  const today = await client.req("GET", "/api/v1/today?date=2026-11-29", { token: tokens.a });
  assert.equal(today.json.day.entry_count, 1, "exactly one entry was created");
});

// ---------- the race itself, deterministically (helper level) ----------

test("commit: a lost race replays the winner and rolls back the loser's entity write", async () => {
  const { db, users } = await setup();
  const idem = createIdempotency("cal_idempotency");
  const payload = { weight_lb: 180, date: "2026-11-29" };
  const probe = await idem.lookup(db, users.a.id, "log_weight", "race-key", payload);
  assert.equal(probe.replay, null);

  // The winner has already committed its record.
  const winnerBody = { weight: { date: "2026-11-29", weight_lb: 180 }, trend_7d_avg_lb: 180 };
  await run(
    db,
    `INSERT INTO cal_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    users.a.id, "log_weight", "race-key", probe.hash, 201, JSON.stringify(winnerBody),
    new Date().toISOString(),
  );

  // The loser's batch: an entity write plus its own idempotency
  // record, which collides with the winner's primary key.
  const now = new Date().toISOString();
  const replay = await idem.commit(db, [
    db.prepare(
      "INSERT INTO cal_weights (user_id, date, weight_lb, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(users.a.id, "2026-11-29", 180, now, now),
    idem.statement(db, users.a.id, "log_weight", "race-key", probe.hash, 201, winnerBody),
  ], probe.claim);

  assert.equal(replay.status, 200);
  assert.equal(replay.body.idempotent_replay, true);
  assert.deepEqual(replay.body.weight, winnerBody.weight);
  const weights = await all(db, "SELECT * FROM cal_weights WHERE user_id = ?", users.a.id);
  assert.equal(weights.length, 0, "the loser's entity write rolled back with its batch");
});

test("commit: a lost race with a different payload is the same 409 as the lookup path", async () => {
  const { db, users } = await setup();
  const idem = createIdempotency("cal_idempotency");
  const probe = await idem.lookup(db, users.a.id, "log_weight", "race-key-2", { weight_lb: 180 });
  await run(
    db,
    `INSERT INTO cal_idempotency (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    users.a.id, "log_weight", "race-key-2", probe.hash, 201, JSON.stringify({ ok: true }),
    new Date().toISOString(),
  );
  await assert.rejects(
    idem.commit(db, [
      idem.statement(db, users.a.id, "log_weight", "race-key-2", "a-different-hash", 201, { ok: true }),
    ], { userId: users.a.id, operation: "log_weight", key: "race-key-2", hash: "a-different-hash" }),
    (err) => err.status === 409 && err.code === "idempotency_conflict",
  );
});

test("commit: a unique violation with no stored row for the key is rethrown, not masked", async () => {
  const { db, users } = await setup();
  const idem = createIdempotency("cal_idempotency");
  const probe = await idem.lookup(db, users.a.id, "log_weight", "unused-key", { weight_lb: 180 });
  const now = new Date().toISOString();
  const dup = () => db.prepare(
    "INSERT INTO cal_weights (user_id, date, weight_lb, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(users.a.id, "2026-11-29", 180, now, now);
  await assert.rejects(
    idem.commit(db, [dup(), dup()], probe.claim),
    /UNIQUE constraint failed/,
  );
});

// ---------- one implementation, no module copies ----------

test("the three modules share core/idempotency.js and keep no copies of their own", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  for (const mod of ["calories", "tasks", "maintenance"]) {
    const src = read(`../src/tools/${mod}/index.js`);
    assert.ok(src.includes('createIdempotency('), `${mod} uses the shared helper`);
    for (const copied of ["function stableStringify", "function idemLookup", "function idemStatement", "function commitWrite"]) {
      assert.ok(!src.includes(copied), `${mod} must not define its own ${copied}`);
    }
  }
  const core = read("../src/core/idempotency.js");
  assert.ok(core.includes("export function stableStringify"), "the one stableStringify lives in core");
});
