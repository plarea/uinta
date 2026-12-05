// Local dev migration tracking (#92, K9): applyMigrations records each
// applied file in a `_migrations` table and applies only pending files
// on later runs, so an existing dev DB picks up migrations added after
// it was created instead of silently keeping its old schema. Before
// this, server.js/server-full.js only migrated a brand-new DB file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";

const REAL_MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

async function tableNames(db) {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return results.map((r) => r.name);
}

async function appliedNames(db) {
  const { results } = await db.prepare("SELECT name FROM _migrations ORDER BY name").all();
  return results.map((r) => r.name);
}

// A migrations dir the test controls, so it can add a file mid-test the
// way a new migration lands in the repo between two dev-server starts.
async function tempMigrationsDir(t, files) {
  const dir = await mkdtemp(join(tmpdir(), "uinta-92-migrations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, sql] of Object.entries(files)) {
    await writeFile(join(dir, name), sql);
  }
  return dir;
}

async function tempDbPath(t) {
  const dir = await mkdtemp(join(tmpdir(), "uinta-92-db-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "dev.db");
}

test("fresh DB: every real migration applies and is tracked; a re-run is a no-op", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, REAL_MIGRATIONS);

  const files = (await readdir(REAL_MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();
  assert.deepEqual(await appliedNames(db), files);
  // A late migration's table proves the tail of the sequence ran.
  assert.ok((await tableNames(db)).includes("core_usage_counter"));

  // Second start on the same DB: nothing pending, nothing re-applied,
  // no "table already exists" failure.
  await applyMigrations(db, REAL_MIGRATIONS);
  assert.deepEqual(await appliedNames(db), files);
  db.close();
});

test("restart on an existing DB applies only the migration added since", async (t) => {
  const dir = await tempMigrationsDir(t, {
    "0001_one.sql": "CREATE TABLE one_t (id INTEGER PRIMARY KEY, note TEXT);",
  });
  const dbPath = await tempDbPath(t);

  // First start: creates the DB and applies 0001.
  let db = createLocalDb(dbPath);
  await applyMigrations(db, dir);
  await db.prepare("INSERT INTO one_t (note) VALUES (?)").bind("kept across restart").run();
  db.close();

  // A new migration lands; the next start must apply just that one.
  await writeFile(
    join(dir, "0002_two.sql"),
    "CREATE TABLE two_t (id INTEGER PRIMARY KEY);",
  );
  db = createLocalDb(dbPath);
  await applyMigrations(db, dir);

  const tables = await tableNames(db);
  assert.ok(tables.includes("one_t"));
  assert.ok(tables.includes("two_t"));
  assert.deepEqual(await appliedNames(db), ["0001_one.sql", "0002_two.sql"]);
  const row = await db.prepare("SELECT note FROM one_t").first();
  assert.equal(row.note, "kept across restart");
  db.close();
});

test("a failing migration rolls back and is not recorded; the next start retries it", async (t) => {
  const dir = await tempMigrationsDir(t, {
    "0001_ok.sql": "CREATE TABLE ok_t (id INTEGER PRIMARY KEY);",
    "0002_bad.sql": "CREATE TABLE bad_t (id INTEGER PRIMARY KEY);\nTHIS IS NOT SQL;",
  });
  const db = createLocalDb(":memory:");

  await assert.rejects(() => applyMigrations(db, dir));
  // 0001 committed; 0002's CREATE TABLE rolled back with its tracking
  // row, so bad_t must not exist and 0002 must not be recorded.
  assert.deepEqual(await appliedNames(db), ["0001_ok.sql"]);
  assert.ok(!(await tableNames(db)).includes("bad_t"));

  // Fix the file (as a corrected follow-up would) and restart: the
  // pending migration now applies.
  await writeFile(join(dir, "0002_bad.sql"), "CREATE TABLE bad_t (id INTEGER PRIMARY KEY);");
  await applyMigrations(db, dir);
  assert.deepEqual(await appliedNames(db), ["0001_ok.sql", "0002_bad.sql"]);
  assert.ok((await tableNames(db)).includes("bad_t"));
  db.close();
});

test("a pre-tracking DB (tables, no _migrations) is refused with the remedy, not guessed at", async () => {
  const db = createLocalDb(":memory:");
  // Simulate a dev DB created by the old code: schema present, no
  // tracking table. Its applied state is unknowable, so applyMigrations
  // must fail loudly rather than silently mark everything applied.
  db.exec("CREATE TABLE legacy_t (id INTEGER PRIMARY KEY);");
  await assert.rejects(() => applyMigrations(db, REAL_MIGRATIONS), /predates local migration tracking/);
  db.close();
});
