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

// Apply every migrations/*.sql file, in filename order.
export async function applyMigrations(db, migrationsDir) {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    db.exec(await readFile(`${migrationsDir}/${f}`, "utf8"));
  }
}
