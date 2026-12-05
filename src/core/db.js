// Thin helpers over a D1-style database handle:
//   db.prepare(sql).bind(...args) -> { run(), first(), all() }
// Cloudflare D1 satisfies this directly; src/local/d1-adapter.js provides
// the same shape over node:sqlite for local dev and tests.

export async function run(db, sql, ...args) {
  return db.prepare(sql).bind(...args).run();
}

export async function first(db, sql, ...args) {
  return db.prepare(sql).bind(...args).first();
}

export async function all(db, sql, ...args) {
  const res = await db.prepare(sql).bind(...args).all();
  return res.results ?? res;
}

// Run prepared statements (db.prepare(sql).bind(...args)) as one
// atomic batch: D1 batches are a single transaction, and the local
// adapter wraps BEGIN/COMMIT/ROLLBACK to match. If any statement
// fails, none of them take effect.
export async function batch(db, statements) {
  return db.batch(statements);
}
