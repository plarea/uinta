// Shared idempotency for module create operations (A7, #77).
//
// The convention, formerly copy-pasted into calories, tasks, and
// maintenance: a create may carry an `idempotency_key`. Before the
// write, the payload (args minus the key) is hashed and looked up in
// the module's own idempotency table — the per-module tables stay
// (cal_idempotency, task_idempotency, maint_idempotency); only the
// code is shared, parameterized by table name. A stored row with the
// same hash replays its stored response (status 200, body flagged
// `idempotent_replay: true`); a stored row with a different hash is a
// 409 idempotency_conflict. Without a key, nothing is recorded.
//
// The write itself commits the entity insert and the idempotency
// record in ONE atomic batch (A6, #59). Two concurrent requests with
// the same key can both miss the lookup; the loser's batch then fails
// on the idempotency table's primary key. Because the batch is
// atomic, the loser's entity insert rolls back with it — so commit()
// catches that unique-constraint collision and replays the winner's
// now-visible stored response instead of surfacing a 500. A collision
// whose key turns out to belong to a different payload surfaces the
// same 409 the lookup would have thrown.

import { batch, first } from "./db.js";
import { HttpError } from "./errors.js";
import { sha256Hex } from "./auth.js";

// Deterministic JSON: object keys sorted at every depth, so two
// semantically identical payloads hash identically regardless of the
// key order the client happened to send.
export function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}

function isUniqueViolation(err) {
  // D1 and node:sqlite both word the message this way; the catch in
  // commit() re-checks the idempotency table before replaying, so a
  // coincidental match on some other constraint still rethrows.
  return String(err?.message ?? err).includes("UNIQUE constraint failed");
}

export function createIdempotency(table) {
  async function fetchRow(db, userId, operation, key) {
    return first(
      db,
      `SELECT * FROM ${table} WHERE user_id = ? AND operation = ? AND idem_key = ?`,
      userId, operation, key,
    );
  }

  // The replay for a stored row, or the 409 when the key was used
  // with a different payload. Shared by lookup() and commit() so the
  // race path behaves exactly like the sequential-replay path.
  function replayFromRow(row, hash) {
    if (row.payload_hash !== hash) {
      throw new HttpError(409, "idempotency_conflict", "idempotency_key was already used with a different payload");
    }
    const body = JSON.parse(row.response_json);
    body.idempotent_replay = true;
    return { status: 200, body };
  }

  // Null when no key was supplied. Otherwise { hash, replay, claim }:
  // replay is the stored response to return immediately, or null when
  // the key is unused; claim is the context commit() needs to resolve
  // a lost race for this key.
  async function lookup(db, userId, operation, key, payload) {
    if (!key) return null;
    const hash = await sha256Hex(stableStringify(payload));
    const claim = { userId, operation, key, hash };
    const row = await fetchRow(db, userId, operation, key);
    if (!row) return { hash, replay: null, claim };
    return { hash, replay: replayFromRow(row, hash), claim };
  }

  // The idempotency record as a prepared statement, so the caller can
  // commit it in the same atomic batch as the write it belongs to.
  // Null when no key was supplied.
  function statement(db, userId, operation, key, hash, status, body) {
    if (!key) return null;
    return db.prepare(
      `INSERT INTO ${table} (user_id, operation, idem_key, payload_hash, response_status, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(userId, operation, key, hash, status, JSON.stringify(body), new Date().toISOString());
  }

  // Commit a module write (entity statements plus the idempotency
  // statement) atomically. Returns null on success. When a concurrent
  // request with the same key won the race, returns the winner's
  // replay instead of throwing; pass the claim from lookup() (or null
  // when no key was supplied, in which case any failure rethrows).
  async function commit(db, statements, claim) {
    try {
      await batch(db, statements.filter(Boolean));
      return null;
    } catch (err) {
      if (!claim || !isUniqueViolation(err)) throw err;
      const row = await fetchRow(db, claim.userId, claim.operation, claim.key);
      if (!row) throw err;
      return replayFromRow(row, claim.hash);
    }
  }

  return { lookup, statement, commit };
}
