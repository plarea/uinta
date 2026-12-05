// Local D1 equivalent over node:sqlite (Node >= 22). Exposes the subset of
// the D1 API the app uses: prepare().bind().run()/first()/all(), plus
// exec() for applying migrations in local dev and tests.

import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }
  bind(...args) {
    this.args = args.map((a) => (a === undefined ? null : a));
    return this;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { last_row_id: Number(info.lastInsertRowid), changes: info.changes } };
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.args);
    return row ?? null;
  }
  async all() {
    const results = this.db.prepare(this.sql).all(...this.args);
    return { success: true, results };
  }
}

export function createLocalDb(path = ":memory:") {
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  return {
    prepare: (sql) => new Statement(raw, sql),
    exec: (sql) => raw.exec(sql),
    // D1 batch semantics: every statement runs in a single transaction
    // that rolls back in full if any statement fails.
    batch: async (statements) => {
      raw.exec("BEGIN");
      try {
        const results = [];
        for (const st of statements) {
          const info = raw.prepare(st.sql).run(...st.args);
          results.push({
            success: true,
            meta: { last_row_id: Number(info.lastInsertRowid), changes: info.changes },
          });
        }
        raw.exec("COMMIT");
        return results;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
    close: () => raw.close(),
    _raw: raw,
  };
}

// Apply pending migrations/*.sql files, in filename order, tracking
// applied files in a `_migrations` table (the local mirror of how D1 /
// wrangler tracks them by name). Runs on every local dev start, so an
// existing dev DB picks up migrations added since it was created
// instead of silently keeping its old schema (#92). Each file applies
// in a transaction together with its tracking row: a file that fails
// is rolled back and not recorded, so the next start retries it.
//
// A database created before tracking existed has tables but no
// `_migrations` table. Its exact state is unknowable (the old code
// applied everything present at creation time and nothing after), so
// guessing would risk silently marking unapplied migrations as done —
// the very bug this fixes. Refuse with the remedy instead: dev DBs are
// disposable and re-seedable.
export async function applyMigrations(db, migrationsDir) {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();

  const tracked = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
    .first();
  if (!tracked) {
    const anyTable = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
      .first();
    if (anyTable) {
      throw new Error(
        "This database predates local migration tracking (it has tables but no _migrations table), " +
          "so its applied-migration state is unknowable. Delete the database file and recreate it " +
          "(`npm run seed` for the default dev DB) to pick up migration tracking.",
      );
    }
    db.exec(
      "CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))",
    );
  }

  const { results } = await db.prepare("SELECT name FROM _migrations").all();
  const applied = new Set(results.map((r) => r.name));
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = await readFile(`${migrationsDir}/${f}`, "utf8");
    db.exec("BEGIN");
    try {
      db.exec(sql);
      await db.prepare("INSERT INTO _migrations (name) VALUES (?)").bind(f).run();
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}
