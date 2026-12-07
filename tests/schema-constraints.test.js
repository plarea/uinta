// A13 (#85): migration 0018 rebuilds cal_entries, task_items,
// maint_tasks, maint_mileage_readings and core_flag_targets to add
// CHECK constraints for the enums/ranges that were previously
// validated only in JS, and adds the missing updated_at columns to
// cal_entries and maint_mileage_readings.
//
// Two halves:
//  1. Survival: a database built on the pre-0018 schema, populated
//     with representative valid rows in every affected table
//     (including a maint_records row whose task_id references a
//     rebuilt maint_tasks row), takes the migration with every row,
//     foreign key and index intact, and updated_at backfilled.
//  2. Enforcement: on a fully migrated database, out-of-range enum
//     and percent inserts fail at the database level, not just in
//     the API's JS validation.
//
// The same two halves are repeated for migration 0022 (#174), which
// rebuilds maint_tasks again to make the interval pair nullable and
// add completed_at: survival of pre-0022 rows (again including the
// referencing maint_records row), and DB-level enforcement of the
// both-or-neither interval pair.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";

const REAL_MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const NEW_MIGRATION = "0018_check_constraints.sql";
const TS = "2026-12-01T00:00:00.000Z";

async function run(db, sql, ...args) {
  return db.prepare(sql).bind(...args).run();
}

async function first(db, sql, ...args) {
  return db.prepare(sql).bind(...args).first();
}

async function all(db, sql, ...args) {
  const { results } = await db.prepare(sql).bind(...args).all();
  return results;
}

// A migrations dir holding every real migration EXCEPT 0018, so the
// test can build a genuinely pre-0018 database and then apply 0018
// to it the way the deploy pipeline will.
async function preMigrationDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "uinta-85-migrations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = (await readdir(REAL_MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();
  assert.ok(files.includes(NEW_MIGRATION), "test expects 0018 to exist in the repo");
  for (const f of files) {
    if (f !== NEW_MIGRATION) await copyFile(join(REAL_MIGRATIONS, f), join(dir, f));
  }
  return dir;
}

// Representative valid rows in every table 0018 rebuilds, plus the
// parent rows their foreign keys need. Includes a soft-deleted entry
// and boundary percent values (0 and 100), which must all survive.
async function seedFixtures(db) {
  await run(db, "INSERT INTO core_users (id, name, email, created_at) VALUES (1, 'Tyler', NULL, ?)", TS);
  await run(db, "INSERT INTO core_users (id, name, email, created_at) VALUES (2, 'Other', NULL, ?)", TS);

  await run(db,
    `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description, quantity,
       serving_label, kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note, created_at, deleted_at)
     VALUES ('e1', 1, '2026-12-01', '2026-12-01T15:00:00Z', 'breakfast', 'Eggs', 2, '2 eggs',
       280, 18, 2, 20, 'usda', NULL, NULL, NULL, ?, NULL)`, TS);
  await run(db,
    `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description, quantity,
       serving_label, kcal, protein_g, carbs_g, fat_g, source, upc, food_ref, note, created_at, deleted_at)
     VALUES ('e2', 1, '2026-12-01', '2026-12-01T20:00:00Z', 'snack', 'Chips', 1, '1 bag',
       150, 2, 15, 9, 'manual', NULL, NULL, 'gone', ?, ?)`, TS, TS);

  await run(db,
    "INSERT INTO task_lists (id, user_id, name, created_at, updated_at, deleted_at) VALUES ('l1', 1, 'Inbox', ?, ?, NULL)", TS, TS);
  await run(db,
    `INSERT INTO task_items (id, user_id, list_id, title, notes, due_date, priority, status,
       completed_at, position, created_at, updated_at, deleted_at)
     VALUES ('t1', 1, 'l1', 'Open high', NULL, '2026-12-05', 'high', 'open', NULL, 1, ?, ?, NULL)`, TS, TS);
  await run(db,
    `INSERT INTO task_items (id, user_id, list_id, title, notes, due_date, priority, status,
       completed_at, position, created_at, updated_at, deleted_at)
     VALUES ('t2', 1, 'l1', 'Done low', NULL, NULL, 'low', 'done', ?, 2, ?, ?, NULL)`, TS, TS, TS);

  await run(db,
    "INSERT INTO maint_assets (id, user_id, name, type, details, created_at, updated_at, deleted_at) VALUES ('a1', 1, 'Furnace', 'home', NULL, ?, ?, NULL)", TS, TS);
  await run(db,
    `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
       last_completed_date, next_due, created_at, updated_at, deleted_at)
     VALUES ('mt1', 1, 'a1', 'Replace filter', 3, 'month', '2026-11-01', '2027-02-01', ?, ?, NULL)`, TS, TS);
  // The FK-critical row: references the maint_tasks row being rebuilt.
  await run(db,
    `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at,
       cost_cents, notes, created_at, updated_at, deleted_at)
     VALUES ('r1', 1, 'a1', 'mt1', 'Replaced filter', '2026-11-01', 1200, NULL, ?, ?, NULL)`, TS, TS);
  await run(db,
    `INSERT INTO maint_mileage_readings (id, user_id, asset_id, reading, recorded_on, created_at, deleted_at)
     VALUES ('mr1', 1, 'a1', 45210, '2026-11-15', ?, NULL)`, TS);

  // Flag ids 101/102, not 1/2: migration 0021 seeds the module:notes
  // flag definition, which takes the first core_flags rowid.
  await run(db,
    "INSERT INTO core_flags (id, key, description, default_enabled, created_at, updated_at) VALUES (101, 'flag-a', NULL, 0, ?, ?)", TS, TS);
  await run(db,
    "INSERT INTO core_flags (id, key, description, default_enabled, created_at, updated_at) VALUES (102, 'flag-b', NULL, 0, ?, ?)", TS, TS);
  await run(db,
    "INSERT INTO core_groups (id, name, description, created_at) VALUES (1, 'beta', NULL, ?)", TS);
  await run(db,
    `INSERT INTO core_flag_targets (id, flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (1, 101, 'user', 2, NULL, NULL, 1, ?)`, TS);
  await run(db,
    `INSERT INTO core_flag_targets (id, flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (2, 101, 'group', NULL, 1, NULL, 0, ?)`, TS);
  await run(db,
    `INSERT INTO core_flag_targets (id, flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (3, 101, 'percent', NULL, NULL, 25, 0, ?)`, TS);
  await run(db,
    `INSERT INTO core_flag_targets (id, flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (4, 102, 'percent', NULL, NULL, 100, 0, ?)`, TS);
}

test("0018 survival: pre-0018 rows, foreign keys and indexes survive the rebuilds", async (t) => {
  const dir = await preMigrationDir(t);
  const db = createLocalDb(":memory:");
  await applyMigrations(db, dir);
  await seedFixtures(db);

  // Sanity: the pre-migration schema really has no updated_at here,
  // so the assertions below measure the migration, not the fixture.
  const beforeCols = (await all(db, "PRAGMA table_info(cal_entries)")).map((c) => c.name);
  assert.ok(!beforeCols.includes("updated_at"));

  await copyFile(join(REAL_MIGRATIONS, NEW_MIGRATION), join(dir, NEW_MIGRATION));
  await applyMigrations(db, dir);

  // Every fixture row survives, values intact.
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM cal_entries")).n, 2);
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM task_items")).n, 2);
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM maint_tasks")).n, 1);
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM maint_records")).n, 1);
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM maint_mileage_readings")).n, 1);
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM core_flag_targets")).n, 4);
  const entry = await first(db, "SELECT meal, source, deleted_at FROM cal_entries WHERE id = 'e2'");
  assert.deepEqual([entry.meal, entry.source, entry.deleted_at], ["snack", "manual", TS]);
  const pct = await first(db, "SELECT percent FROM core_flag_targets WHERE id = 4");
  assert.equal(pct.percent, 100);

  // The child row still joins to the rebuilt parent, and SQLite's
  // own FK audit is clean after the deferred-key rebuilds.
  const joined = await first(db,
    "SELECT mt.title AS title FROM maint_records r JOIN maint_tasks mt ON mt.id = r.task_id WHERE r.id = 'r1'");
  assert.equal(joined.title, "Replace filter");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);

  // updated_at exists on both tables and is backfilled from created_at.
  for (const table of ["cal_entries", "maint_mileage_readings"]) {
    const cols = (await all(db, `PRAGMA table_info(${table})`)).map((c) => c.name);
    assert.ok(cols.includes("updated_at"), `${table} gains updated_at`);
    const row = await first(db, `SELECT created_at, updated_at FROM ${table} LIMIT 1`);
    assert.equal(row.updated_at, row.created_at, `${table}.updated_at backfilled`);
  }

  // The rebuilt schema carries the CHECKs.
  for (const table of ["cal_entries", "task_items", "maint_tasks", "core_flag_targets"]) {
    const { sql } = await first(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", table);
    assert.match(sql, /CHECK/, `${table} has CHECK constraints`);
  }

  // Indexes (including the partial unique flag-target indexes) are
  // recreated under their original names.
  const idx = new Set((await all(db, "SELECT name FROM sqlite_master WHERE type = 'index'")).map((r) => r.name));
  for (const name of [
    "idx_cal_entries_user_date",
    "idx_task_items_user_list", "idx_task_items_user_due",
    "idx_maint_tasks_user_asset", "idx_maint_tasks_user_due",
    "idx_maint_records_user_asset",
    "idx_maint_mileage_user_asset",
    "idx_core_flag_targets_flag", "idx_core_flag_targets_user",
    "idx_core_flag_targets_group", "idx_core_flag_targets_percent",
  ]) {
    assert.ok(idx.has(name), `index ${name} recreated`);
  }
  db.close();
});

test("0018 enforcement: out-of-range enum and percent inserts fail at the database", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, REAL_MIGRATIONS);
  await run(db, "INSERT INTO core_users (id, name, email, created_at) VALUES (1, 'Tyler', NULL, ?)", TS);
  await run(db,
    "INSERT INTO task_lists (id, user_id, name, created_at, updated_at, deleted_at) VALUES ('l1', 1, 'Inbox', ?, ?, NULL)", TS, TS);
  await run(db,
    "INSERT INTO maint_assets (id, user_id, name, type, details, created_at, updated_at, deleted_at) VALUES ('a1', 1, 'Furnace', 'home', NULL, ?, ?, NULL)", TS, TS);
  await run(db,
    "INSERT INTO core_flags (id, key, description, default_enabled, created_at, updated_at) VALUES (101, 'flag-a', NULL, 0, ?, ?)", TS, TS);

  const entrySql =
    `INSERT INTO cal_entries (id, user_id, date, occurred_at, meal, description, quantity,
       serving_label, kcal, protein_g, carbs_g, fat_g, source, created_at)
     VALUES (?, 1, '2026-12-01', '2026-12-01T15:00:00Z', ?, 'x', 1, '1 serving',
       100, 1, 1, 1, ?, ?)`;
  await assert.rejects(run(db, entrySql, "x1", "brunch", "usda", TS), /CHECK constraint failed/);
  await assert.rejects(run(db, entrySql, "x2", "lunch", "guess", TS), /CHECK constraint failed/);
  // Positive control: the same insert with in-range values succeeds.
  await run(db, entrySql, "ok1", "lunch", "usda", TS);

  const itemSql =
    `INSERT INTO task_items (id, user_id, list_id, title, priority, status, position, created_at, updated_at)
     VALUES (?, 1, 'l1', 'x', ?, ?, 1, ?, ?)`;
  await assert.rejects(run(db, itemSql, "x3", "urgent", "open", TS, TS), /CHECK constraint failed/);
  await assert.rejects(run(db, itemSql, "x4", "normal", "doing", TS, TS), /CHECK constraint failed/);
  await run(db, itemSql, "ok2", "normal", "open", TS, TS);

  await assert.rejects(
    run(db,
      `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
         next_due, created_at, updated_at)
       VALUES ('x5', 1, 'a1', 'x', 2, 'fortnight', '2027-01-01', ?, ?)`, TS, TS),
    /CHECK constraint failed/);

  const targetSql =
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (101, ?, NULL, NULL, ?, 0, ?)`;
  await assert.rejects(run(db, targetSql, "cohort", null, TS), /CHECK constraint failed/);
  await assert.rejects(run(db, targetSql, "percent", 101, TS), /CHECK constraint failed/);
  await assert.rejects(run(db, targetSql, "percent", -1, TS), /CHECK constraint failed/);
  // Boundary and NULL percents are accepted.
  await run(db, targetSql, "percent", 0, TS);
  await run(db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (101, 'user', 1, NULL, NULL, 1, ?)`, TS);
  db.close();
});

// ---------- migration 0022 (#174): maint_tasks one-offs ----------

const ONE_OFF_MIGRATION = "0022_maintenance_one_offs.sql";

// A migrations dir holding every real migration EXCEPT 0022, so the
// test can build a genuinely pre-0022 database (0018 applied, in
// production order) and then apply 0022 to it.
async function preOneOffDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "uinta-174-migrations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = (await readdir(REAL_MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort();
  assert.ok(files.includes(ONE_OFF_MIGRATION), "test expects 0022 to exist in the repo");
  for (const f of files) {
    if (f !== ONE_OFF_MIGRATION) await copyFile(join(REAL_MIGRATIONS, f), join(dir, f));
  }
  return dir;
}

test("0022 survival: pre-0022 rows, the referencing record, and indexes survive the rebuild", async (t) => {
  const dir = await preOneOffDir(t);
  const db = createLocalDb(":memory:");
  await applyMigrations(db, dir);

  await run(db, "INSERT INTO core_users (id, name, email, created_at) VALUES (1, 'Tyler', NULL, ?)", TS);
  await run(db,
    "INSERT INTO maint_assets (id, user_id, name, type, details, created_at, updated_at, deleted_at) VALUES ('a1', 1, 'Furnace', 'home', NULL, ?, ?, NULL)", TS, TS);
  await run(db,
    `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
       last_completed_date, next_due, created_at, updated_at, deleted_at)
     VALUES ('mt1', 1, 'a1', 'Replace filter', 3, 'month', '2026-11-01', '2027-02-01', ?, ?, NULL)`, TS, TS);
  // A soft-deleted schedule must survive too.
  await run(db,
    `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
       last_completed_date, next_due, created_at, updated_at, deleted_at)
     VALUES ('mt2', 1, 'a1', 'Old schedule', 1, 'year', NULL, '2026-06-01', ?, ?, ?)`, TS, TS, TS);
  // The FK-critical row: references the maint_tasks row being rebuilt.
  await run(db,
    `INSERT INTO maint_records (id, user_id, asset_id, task_id, title, performed_at,
       cost_cents, notes, created_at, updated_at, deleted_at)
     VALUES ('r1', 1, 'a1', 'mt1', 'Replaced filter', '2026-11-01', 1200, NULL, ?, ?, NULL)`, TS, TS);

  // Sanity: the pre-migration schema really has no completed_at, so
  // the assertions below measure the migration, not the fixture.
  const beforeCols = (await all(db, "PRAGMA table_info(maint_tasks)")).map((c) => c.name);
  assert.ok(!beforeCols.includes("completed_at"));

  await copyFile(join(REAL_MIGRATIONS, ONE_OFF_MIGRATION), join(dir, ONE_OFF_MIGRATION));
  await applyMigrations(db, dir);

  // Every row survives with values intact; completed_at starts NULL.
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM maint_tasks")).n, 2);
  assert.equal((await first(db, "SELECT COUNT(*) AS n FROM maint_records")).n, 1);
  const task = await first(db, "SELECT * FROM maint_tasks WHERE id = 'mt1'");
  assert.equal(task.interval_value, 3);
  assert.equal(task.interval_unit, "month");
  assert.equal(task.next_due, "2027-02-01");
  assert.equal(task.completed_at, null);
  const gone = await first(db, "SELECT deleted_at FROM maint_tasks WHERE id = 'mt2'");
  assert.equal(gone.deleted_at, TS, "the soft-deleted row survives as soft-deleted");

  // The child row still joins to the rebuilt parent, and SQLite's
  // own FK audit is clean after the hold-table rebuild.
  const joined = await first(db,
    "SELECT mt.title AS title FROM maint_records r JOIN maint_tasks mt ON mt.id = r.task_id WHERE r.id = 'r1'");
  assert.equal(joined.title, "Replace filter");
  assert.deepEqual(await all(db, "PRAGMA foreign_key_check"), []);

  // Indexes are recreated under their original names.
  const idx = new Set((await all(db, "SELECT name FROM sqlite_master WHERE type = 'index'")).map((r) => r.name));
  for (const name of ["idx_maint_tasks_user_asset", "idx_maint_tasks_user_due", "idx_maint_records_user_asset"]) {
    assert.ok(idx.has(name), `index ${name} recreated`);
  }
  db.close();
});

test("0022 enforcement: the interval pair is both-or-neither at the database level", async () => {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, REAL_MIGRATIONS);
  await run(db, "INSERT INTO core_users (id, name, email, created_at) VALUES (1, 'Tyler', NULL, ?)", TS);
  await run(db,
    "INSERT INTO maint_assets (id, user_id, name, type, details, created_at, updated_at, deleted_at) VALUES ('a1', 1, 'Furnace', 'home', NULL, ?, ?, NULL)", TS, TS);

  const taskSql =
    `INSERT INTO maint_tasks (id, user_id, asset_id, title, interval_value, interval_unit,
       next_due, created_at, updated_at)
     VALUES (?, 1, 'a1', 'x', ?, ?, '2027-01-01', ?, ?)`;
  // A one-off (both NULL) and a schedule (both set) are accepted.
  await run(db, taskSql, "ok1", null, null, TS, TS);
  await run(db, taskSql, "ok2", 6, "month", TS, TS);
  // Exactly one of the pair fails the pair CHECK.
  await assert.rejects(run(db, taskSql, "x1", 6, null, TS, TS), /CHECK constraint failed/);
  await assert.rejects(run(db, taskSql, "x2", null, "month", TS, TS), /CHECK constraint failed/);
  // An out-of-range unit still fails, with or without a value beside it.
  await assert.rejects(run(db, taskSql, "x3", 2, "fortnight", TS, TS), /CHECK constraint failed/);
  db.close();
});
