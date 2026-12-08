// @ts-nocheck — issue #63: module handlers receive untyped arg objects; JSDoc annotation of the module seam is the held-cleanup ratchet.
// Expenses module: accounts, transactions, balance snapshots, and
// recurring streams (uinta issue #176).
//
// Toolbox is the store; an external feed (read elsewhere and bridged
// in by an agent) is just a feed. Manual entries are logged by hand;
// imported entries arrive through the import operations and are
// corrected by re-sync, never by hand edits the next sync would
// fight.
//
// Amount convention, everywhere: amounts are integer cents, signed
// from the account holder's perspective — negative is money out
// (spending, a payment out), positive is money in (income, a
// refund). Balance snapshots store the balance as the source reports
// it: funds in the account, and for a credit card or loan the amount
// owed as a positive number.
//
// Account numbers are never stored: an account carries at most a
// masked last4 label of exactly 4 alphanumeric characters.
//
// Patterns match notes/maintenance exactly: every query scoped by
// user_id with cross-tenant access returning 404, soft deletes via
// deleted_at, the shared idempotency convention on creates, and
// REST/MCP parity over one set of operations.

import { all, batch, first, run } from "../../core/db.js";
import { HttpError, badRequest, notFound } from "../../core/errors.js";
import { createIdempotency } from "../../core/idempotency.js";
import { validateArgs } from "../../core/validate.js";
import { PAGE_SCHEMA_PROPS, pageParams, nextCursor } from "../../core/pagination.js";
import { denverDayRangeUtc } from "../../core/time.js";

// Argument validation lives in the shared kernel (core/validate.js,
// #82): MCP calls are checked against the schemas below in app.js,
// and the REST wrappers at the bottom run the same schemas over the
// arguments they build. Handlers keep the stateful rules: last4's
// exact shape, an imported row's read-only rule, the import batch
// guards.

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const ACCOUNT_TYPES = ["checking", "savings", "credit_card", "loan", "investment", "cash", "other"];
const CADENCES = ["weekly", "biweekly", "monthly", "quarterly", "yearly", "irregular"];
const MAX_IMPORT_ITEMS = 500;

// ---------- semantic field checks ----------

// last4 is a masked label, never an account number: exactly 4
// alphanumeric characters or null. Anything else is a 400 — this
// check is what makes "account numbers are never stored" true
// rather than aspirational (migration 0023 CHECKs it too).
function checkLast4(value) {
  if (value === null || value === undefined) return null;
  if (!/^[A-Za-z0-9]{4}$/.test(value)) {
    throw badRequest("last4 must be exactly 4 alphanumeric characters");
  }
  return value;
}

// captured_at is an ISO 8601 timestamp with an explicit zone; it is
// stored normalized to canonical UTC form so ordering and range
// filters compare cleanly. The shape is checked strictly — anything
// `new Date()` happens to parse (locale strings like "Dec 7 2026",
// a timezone-less string read in the runtime's local zone) is
// rejected, because a feed timestamp that parses differently
// depending on where it runs is quietly wrong.
const CAPTURED_AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

function checkCapturedAt(value) {
  const m = typeof value === "string" ? CAPTURED_AT_RE.exec(value) : null;
  if (!m) throw badRequest("captured_at must be an ISO 8601 timestamp");
  const [, y, mo, da, h, mi, sec = "0", frac = "", zone] = m;
  // The regex admits any [+-]HH:MM digits; the ISO 8601 bound for a
  // zone offset is hours 00-14 (14 only with :00 minutes) and
  // minutes 00-59. Anything wider (+99:00, +05:75) must be refused
  // here: the arithmetic below would happily store it as a
  // different instant, and the wall-clock read-back can't catch it
  // because a bogus offset cancels out of that check.
  if (zone !== "Z") {
    const offH = Number(zone.slice(1, 3));
    const offM = Number(zone.slice(4, 6));
    if (offH > 14 || offM > 59 || (offH === 14 && offM !== 0)) {
      throw badRequest("captured_at must be an ISO 8601 timestamp");
    }
  }
  const offsetMs = zone === "Z" ? 0
    : (zone[0] === "+" ? 1 : -1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * 60_000;
  const utcMs = Date.UTC(+y, +mo - 1, +da, +h, +mi, +sec, Number((frac + "000").slice(0, 3))) - offsetMs;
  // Date.UTC rolls impossible fields over (Feb 30 becomes Mar 2,
  // hour 25 the next day); read the wall-clock components back in
  // the string's own zone and refuse anything that moved.
  const wall = new Date(utcMs + offsetMs);
  if (wall.getUTCFullYear() !== +y || wall.getUTCMonth() !== +mo - 1 || wall.getUTCDate() !== +da
    || wall.getUTCHours() !== +h || wall.getUTCMinutes() !== +mi || wall.getUTCSeconds() !== +sec) {
    throw badRequest("captured_at must be an ISO 8601 timestamp");
  }
  return new Date(utcMs).toISOString();
}

// Imported rows are corrected by re-sync: a hand edit (or delete)
// would fight the next sync, so both refuse with a clear error.
function importedReadOnly(kind, feedName) {
  return new HttpError(
    400,
    "imported_read_only",
    `this ${kind} was imported from feed '${feedName}' and cannot be changed directly; it is corrected by re-sync`,
  );
}

// ---------- row shaping ----------

function accountFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    institution: r.institution,
    last4: r.last4,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

function transactionFromRow(r) {
  return {
    id: r.id,
    account_id: r.account_id,
    date: r.date,
    amount_cents: r.amount_cents,
    description: r.description,
    merchant: r.merchant,
    category: r.category,
    is_transfer: r.is_transfer === 1,
    source: r.source,
    feed_name: r.feed_name,
    external_id: r.external_id,
    notes: r.notes,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

function snapshotFromRow(r) {
  return {
    id: r.id,
    account_id: r.account_id,
    balance_cents: r.balance_cents,
    captured_at: r.captured_at,
    source: r.source,
    feed_name: r.feed_name,
    external_id: r.external_id,
    created_at: r.created_at,
    deleted_at: r.deleted_at,
  };
}

function streamFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    account_id: r.account_id,
    amount_cents: r.amount_cents,
    cadence: r.cadence,
    category: r.category,
    last_seen_date: r.last_seen_date,
    next_expected_date: r.next_expected_date,
    active: r.active === 1,
    source: r.source,
    feed_name: r.feed_name,
    external_id: r.external_id,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

// ---------- row getters (tenant-scoped; foreign rows are 404s) ----------

async function getAccountRow(db, userId, accountId) {
  const row = await first(
    db,
    "SELECT * FROM exp_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    accountId, userId,
  );
  // Another user's account is indistinguishable from a missing one: 404.
  if (!row) throw notFound("account_not_found", "account not found");
  return row;
}

async function getTransactionRow(db, userId, transactionId) {
  const row = await first(
    db,
    "SELECT * FROM exp_transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    transactionId, userId,
  );
  if (!row) throw notFound("transaction_not_found", "transaction not found");
  return row;
}

async function getStreamRow(db, userId, streamId) {
  const row = await first(
    db,
    "SELECT * FROM exp_recurring_streams WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    streamId, userId,
  );
  if (!row) throw notFound("recurring_stream_not_found", "recurring stream not found");
  return row;
}

// The import lookup: by feed key, INCLUDING soft-deleted rows — a
// re-imported row that was removed revives in place rather than
// duplicating (its key still occupies the unique index).
async function findImportedRow(db, table, userId, feedName, externalId) {
  return first(
    db,
    `SELECT * FROM ${table} WHERE user_id = ? AND feed_name = ? AND external_id = ?`,
    userId, feedName, externalId,
  );
}

// D1 and node:sqlite word a unique-index collision the same way
// (the wording core/idempotency.js matches on).
function isUniqueViolation(err) {
  return String(err?.message ?? err).includes("UNIQUE constraint failed");
}

// Bulk-resolve the accounts an import references, in chunked IN
// queries over json_each — one round trip per chunk instead of one
// SELECT per distinct account. Any id that does not resolve is the
// same 404 getAccountRow gives, raised before anything is written.
async function resolveImportAccounts(db, userId, accountIds) {
  const ids = [...new Set(accountIds)];
  const found = new Set();
  for (let i = 0; i < ids.length; i += MAX_IMPORT_ITEMS) {
    const rows = await all(
      db,
      `SELECT id FROM exp_accounts WHERE user_id = ? AND deleted_at IS NULL
        AND id IN (SELECT value FROM json_each(?))`,
      userId, JSON.stringify(ids.slice(i, i + MAX_IMPORT_ITEMS)),
    );
    for (const r of rows) found.add(r.id);
  }
  for (const id of ids) {
    if (!found.has(id)) throw notFound("account_not_found", "account not found");
  }
}

// Bulk-load the existing imported rows for a set of external ids
// into a Map keyed by external_id (INCLUDING soft-deleted rows, like
// findImportedRow). Together with resolveImportAccounts this keeps a
// maximum-size import at a handful of queries: the per-item SELECTs
// it replaces made ~1,000 sequential round trips at the 500-item cap.
async function loadImportedRows(db, table, userId, feedName, externalIds) {
  const byExternalId = new Map();
  const ids = [...new Set(externalIds)];
  for (let i = 0; i < ids.length; i += MAX_IMPORT_ITEMS) {
    const rows = await all(
      db,
      `SELECT * FROM ${table} WHERE user_id = ? AND feed_name = ?
        AND external_id IN (SELECT value FROM json_each(?))`,
      userId, feedName, JSON.stringify(ids.slice(i, i + MAX_IMPORT_ITEMS)),
    );
    for (const r of rows) byExternalId.set(r.external_id, r);
  }
  return byExternalId;
}

// Batch guards shared by both imports: one external id may appear
// at most once in the items, and an id cannot be both imported and
// removed in the same call — either would make the counts lie.
function checkImportBatch(items, removedIds) {
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.external_id)) {
      throw badRequest(`duplicate external_id '${item.external_id}' in the import batch`);
    }
    seen.add(item.external_id);
  }
  const removedSeen = new Set();
  for (const id of removedIds) {
    if (seen.has(id)) {
      throw badRequest(`external_id '${id}' is both imported and removed in the same batch`);
    }
    if (removedSeen.has(id)) {
      throw badRequest(`duplicate external_id '${id}' in removed_external_ids`);
    }
    removedSeen.add(id);
  }
}

// ---------- idempotency (shared helper, A7 #77) ----------

const idempotency = createIdempotency("exp_idempotency");

// ---------- accounts ----------

async function createAccount(ctx, args = {}) {
  const { db, user } = ctx;
  // Validate last4 BEFORE the idempotency lookup, as notes does with
  // tags: an invalid retry against a used key surfaces the 400 here
  // rather than a conflict.
  checkLast4(args.last4);
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_account", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const now = new Date().toISOString();
  const account = {
    id: crypto.randomUUID(),
    name: args.name,
    type: args.type,
    institution: args.institution ?? null,
    last4: args.last4 ?? null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { account, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO exp_accounts (id, user_id, name, type, institution, last4, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(account.id, user.id, account.name, account.type, account.institution, account.last4,
      account.created_at, account.updated_at),
    idempotency.statement(db, user.id, "create_account", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function listAccounts(ctx, args = {}) {
  const { db, user } = ctx;
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM exp_accounts WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY name ASC, created_at ASC, rowid ASC
      LIMIT ? OFFSET ?`,
    user.id, page.limit, page.offset,
  );
  return { status: 200, body: { accounts: rows.map(accountFromRow), next_cursor: nextCursor(rows.length, page) } };
}

async function getAccount(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getAccountRow(db, user.id, args.id);
  return { status: 200, body: { account: accountFromRow(row) } };
}

async function updateAccount(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getAccountRow(db, user.id, args.id);
  if (has(args, "last4")) checkLast4(args.last4);
  const next = { name: row.name, type: row.type, institution: row.institution, last4: row.last4 };
  if (has(args, "name")) next.name = args.name;
  if (has(args, "type")) next.type = args.type;
  if (has(args, "institution")) next.institution = args.institution;
  if (has(args, "last4")) next.last4 = args.last4;

  const now = new Date().toISOString();
  await run(
    db,
    "UPDATE exp_accounts SET name = ?, type = ?, institution = ?, last4 = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    next.name, next.type, next.institution, next.last4, now, row.id, user.id,
  );
  return { status: 200, body: { account: accountFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteAccount(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getAccountRow(db, user.id, args.id);
  const now = new Date().toISOString();
  // The account and everything recorded against it are soft-deleted
  // together, atomically (the maintenance delete_asset precedent).
  await batch(db, [
    db.prepare("UPDATE exp_accounts SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, now, row.id, user.id),
    db.prepare("UPDATE exp_transactions SET deleted_at = ?, updated_at = ? WHERE account_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, now, row.id, user.id),
    db.prepare("UPDATE exp_balance_snapshots SET deleted_at = ? WHERE account_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, row.id, user.id),
    db.prepare("UPDATE exp_recurring_streams SET deleted_at = ?, updated_at = ? WHERE account_id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, now, row.id, user.id),
  ]);
  return { status: 200, body: { deleted: accountFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

// ---------- transactions (manual) ----------

async function createTransaction(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_transaction", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  // Manual only: the source is set here, never by the caller (the
  // schema does not admit source/feed fields at all).
  const account = await getAccountRow(db, user.id, args.account_id);
  const now = new Date().toISOString();
  const transaction = {
    id: crypto.randomUUID(),
    account_id: account.id,
    date: args.date,
    amount_cents: args.amount_cents,
    description: args.description,
    merchant: args.merchant ?? null,
    category: args.category,
    is_transfer: args.is_transfer ?? false,
    source: "manual",
    feed_name: null,
    external_id: null,
    notes: args.notes ?? null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { transaction, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO exp_transactions (id, user_id, account_id, date, amount_cents, description, merchant,
         category, is_transfer, source, feed_name, external_id, notes, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', NULL, NULL, ?, ?, ?, NULL)`,
    ).bind(transaction.id, user.id, transaction.account_id, transaction.date, transaction.amount_cents,
      transaction.description, transaction.merchant, transaction.category, transaction.is_transfer ? 1 : 0,
      transaction.notes, transaction.created_at, transaction.updated_at),
    idempotency.statement(db, user.id, "create_transaction", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function listTransactions(ctx, args = {}) {
  const { db, user } = ctx;
  // A filter that names an account resolves it first: a foreign or
  // missing account is a 404, not an empty page (the maintenance
  // get_asset_maintenance precedent).
  if (args.account_id !== undefined) await getAccountRow(db, user.id, args.account_id);
  const clauses = ["user_id = ?", "deleted_at IS NULL"];
  const binds = [user.id];
  if (args.account_id !== undefined) { clauses.push("account_id = ?"); binds.push(args.account_id); }
  if (args.category !== undefined) { clauses.push("category = ?"); binds.push(args.category); }
  if (args.source !== undefined) { clauses.push("source = ?"); binds.push(args.source); }
  if (args.from !== undefined) { clauses.push("date >= ?"); binds.push(args.from); }
  if (args.to !== undefined) { clauses.push("date <= ?"); binds.push(args.to); }
  if (args.is_transfer !== undefined) { clauses.push("is_transfer = ?"); binds.push(args.is_transfer ? 1 : 0); }
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM exp_transactions WHERE ${clauses.join(" AND ")}
      ORDER BY date DESC, created_at DESC, rowid DESC
      LIMIT ? OFFSET ?`,
    ...binds, page.limit, page.offset,
  );
  return { status: 200, body: { transactions: rows.map(transactionFromRow), next_cursor: nextCursor(rows.length, page) } };
}

async function getTransaction(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getTransactionRow(db, user.id, args.id);
  return { status: 200, body: { transaction: transactionFromRow(row) } };
}

async function updateTransaction(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getTransactionRow(db, user.id, args.id);
  if (row.source === "import") throw importedReadOnly("transaction", row.feed_name);
  const next = {
    account_id: row.account_id,
    date: row.date,
    amount_cents: row.amount_cents,
    description: row.description,
    merchant: row.merchant,
    category: row.category,
    is_transfer: row.is_transfer,
    notes: row.notes,
  };
  if (has(args, "account_id")) {
    const account = await getAccountRow(db, user.id, args.account_id);
    next.account_id = account.id;
  }
  if (has(args, "date")) next.date = args.date;
  if (has(args, "amount_cents")) next.amount_cents = args.amount_cents;
  if (has(args, "description")) next.description = args.description;
  if (has(args, "merchant")) next.merchant = args.merchant;
  if (has(args, "category")) next.category = args.category;
  if (has(args, "is_transfer")) next.is_transfer = args.is_transfer ? 1 : 0;
  if (has(args, "notes")) next.notes = args.notes;

  const now = new Date().toISOString();
  await run(
    db,
    `UPDATE exp_transactions SET account_id = ?, date = ?, amount_cents = ?, description = ?, merchant = ?,
       category = ?, is_transfer = ?, notes = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    next.account_id, next.date, next.amount_cents, next.description, next.merchant,
    next.category, next.is_transfer, next.notes, now, row.id, user.id,
  );
  return { status: 200, body: { transaction: transactionFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteTransaction(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getTransactionRow(db, user.id, args.id);
  if (row.source === "import") throw importedReadOnly("transaction", row.feed_name);
  const now = new Date().toISOString();
  await run(db, "UPDATE exp_transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    now, now, row.id, user.id);
  return { status: 200, body: { deleted: transactionFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

// ---------- transaction import (feed sync) ----------

const IMPORT_BATCH_CHUNK = 100;

// Import write statements run in bounded chunks instead of one
// batch() call: a max-size import builds up to ~1,000 statements,
// and a single D1 batch that large can hit per-invocation query
// limits in production (the node:sqlite test adapter has no such
// limit, so tests alone would never show it). Chunking sits inside
// the attempt, below the callers' unique-conflict retry: if a chunk
// dies on the feed-key unique index, the whole attempt re-runs once
// and its fresh read sees any already-committed chunks as existing
// rows, so the created/updated/unchanged counts stay honest. A
// mid-import failure is likewise safe to retry: imports are
// idempotent, so re-syncing the same feed converges to the same
// final rows.
async function batchImportStatements(db, statements) {
  for (let i = 0; i < statements.length; i += IMPORT_BATCH_CHUNK) {
    await batch(db, statements.slice(i, i + IMPORT_BATCH_CHUNK));
  }
}

// The mutable columns an import upserts, normalized from an import
// item the way they are stored, so "unchanged" compares like with
// like.
function importedTransactionFields(item) {
  return {
    account_id: item.account_id,
    date: item.date,
    amount_cents: item.amount_cents,
    description: item.description,
    merchant: item.merchant ?? null,
    category: item.category,
    is_transfer: (item.is_transfer ?? false) ? 1 : 0,
    notes: item.notes ?? null,
  };
}

function transactionFieldsDiffer(row, f) {
  return row.account_id !== f.account_id
    || row.date !== f.date
    || row.amount_cents !== f.amount_cents
    || row.description !== f.description
    || row.merchant !== f.merchant
    || row.category !== f.category
    || row.is_transfer !== f.is_transfer
    || row.notes !== f.notes;
}

async function importTransactions(ctx, args = {}) {
  const { db, user } = ctx;
  const feedName = args.feed_name;
  const items = args.transactions ?? [];
  const removedIds = args.removed_external_ids ?? [];
  checkImportBatch(items, removedIds);
  // Every referenced account is resolved before anything is written:
  // the import applies atomically or not at all, and a foreign or
  // missing account is the same 404 as everywhere else.
  await resolveImportAccounts(db, user.id, items.map((t) => t.account_id));

  const attempt = async () => {
    const existing = await loadImportedRows(db, "exp_transactions", user.id, feedName,
      [...items.map((t) => t.external_id), ...removedIds]);
    const now = new Date().toISOString();
    const counts = { created: 0, updated: 0, removed: 0, unchanged: 0 };
    const statements = [];
    for (const item of items) {
      const fields = importedTransactionFields(item);
      const row = existing.get(item.external_id);
      if (!row) {
        statements.push(db.prepare(
          `INSERT INTO exp_transactions (id, user_id, account_id, date, amount_cents, description, merchant,
             category, is_transfer, source, feed_name, external_id, notes, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?, ?, ?, NULL)`,
        ).bind(crypto.randomUUID(), user.id, fields.account_id, fields.date, fields.amount_cents,
          fields.description, fields.merchant, fields.category, fields.is_transfer,
          feedName, item.external_id, fields.notes, now, now));
        counts.created += 1;
      } else if (row.deleted_at !== null || transactionFieldsDiffer(row, fields)) {
        // Changed rows update in place; a row the feed reports again
        // after removing it revives (deleted_at cleared) and counts
        // as updated.
        statements.push(db.prepare(
          `UPDATE exp_transactions SET account_id = ?, date = ?, amount_cents = ?, description = ?, merchant = ?,
             category = ?, is_transfer = ?, notes = ?, deleted_at = NULL, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        ).bind(fields.account_id, fields.date, fields.amount_cents, fields.description, fields.merchant,
          fields.category, fields.is_transfer, fields.notes, now, row.id, user.id));
        counts.updated += 1;
      } else {
        counts.unchanged += 1;
      }
    }
    for (const externalId of removedIds) {
      const row = existing.get(externalId);
      if (row && row.deleted_at === null) {
        statements.push(db.prepare(
          "UPDATE exp_transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        ).bind(now, now, row.id, user.id));
        counts.removed += 1;
      }
      // An id the feed never sent, or one already removed, changed
      // nothing and is counted nowhere.
    }
    await batchImportStatements(db, statements);
    return counts;
  };

  let counts;
  try {
    counts = await attempt();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // A concurrent import of the same feed won the insert race: both
    // attempts read "no row" and both queued INSERTs, and this
    // attempt died on the feed-key unique index. Re-run once and the
    // fresh read counts the winner's rows (and any chunk of this
    // attempt that already landed) as unchanged or updated, which is
    // exactly what the sequential retry would have reported (the
    // A6/#59 rule: a lost race is never a 500).
    counts = await attempt();
  }
  return { status: 200, body: { feed_name: feedName, ...counts } };
}

// ---------- balance snapshots ----------

async function recordBalanceSnapshot(ctx, args = {}) {
  const { db, user } = ctx;
  const hasFeed = args.feed_name !== undefined && args.feed_name !== null;
  const hasExternal = args.external_id !== undefined && args.external_id !== null;
  if (hasFeed !== hasExternal) {
    throw badRequest("feed_name and external_id must be given together");
  }
  const capturedAt = args.captured_at === undefined
    ? new Date().toISOString()
    : checkCapturedAt(args.captured_at);
  const now = new Date().toISOString();

  if (!hasFeed) {
    // Manual form: a plain create under the shared idempotency
    // convention. The payload hashed is the caller's arguments as
    // given, so a retry with the same key replays even though the
    // default captured_at is read from the clock here. The lookup
    // runs BEFORE the account is resolved, as in create_transaction:
    // a replay must not depend on the account still existing, so a
    // retry after the account was deleted replays the stored
    // response instead of 404ing.
    const payload = { ...args };
    delete payload.idempotency_key;
    const idem = await idempotency.lookup(db, user.id, "record_balance_snapshot", args.idempotency_key, payload);
    if (idem?.replay) return idem.replay;
    const account = await getAccountRow(db, user.id, args.account_id);
    const snapshot = {
      id: crypto.randomUUID(),
      account_id: account.id,
      balance_cents: args.balance_cents,
      captured_at: capturedAt,
      source: "manual",
      feed_name: null,
      external_id: null,
      created_at: now,
      deleted_at: null,
    };
    const body = { snapshot, idempotent_replay: false };
    const replay = await idempotency.commit(db, [
      db.prepare(
        `INSERT INTO exp_balance_snapshots (id, user_id, account_id, balance_cents, captured_at,
           source, feed_name, external_id, created_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, 'manual', NULL, NULL, ?, NULL)`,
      ).bind(snapshot.id, user.id, snapshot.account_id, snapshot.balance_cents, snapshot.captured_at,
        snapshot.created_at),
      idempotency.statement(db, user.id, "record_balance_snapshot", args.idempotency_key, idem?.hash, 201, body),
    ], idem?.claim);
    if (replay) return replay;
    return { status: 201, body };
  }

  // Import form: an upsert keyed on (feed_name, external_id), with
  // the import operations' counts shape — exactly one of created /
  // updated / unchanged is 1.
  const account = await getAccountRow(db, user.id, args.account_id);
  let existing = await findImportedRow(db, "exp_balance_snapshots", user.id, args.feed_name, args.external_id);
  if (!existing) {
    const snapshot = {
      id: crypto.randomUUID(),
      account_id: account.id,
      balance_cents: args.balance_cents,
      captured_at: capturedAt,
      source: "import",
      feed_name: args.feed_name,
      external_id: args.external_id,
      created_at: now,
      deleted_at: null,
    };
    try {
      await run(
        db,
        `INSERT INTO exp_balance_snapshots (id, user_id, account_id, balance_cents, captured_at,
           source, feed_name, external_id, created_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, 'import', ?, ?, ?, NULL)`,
        snapshot.id, user.id, snapshot.account_id, snapshot.balance_cents, snapshot.captured_at,
        snapshot.feed_name, snapshot.external_id, snapshot.created_at,
      );
      return { status: 201, body: { snapshot, created: 1, updated: 0, removed: 0, unchanged: 0 } };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent import of the same snapshot won the insert
      // race; its row is now the existing row, and the comparison
      // below reports this call against it (never a 500).
      existing = await findImportedRow(db, "exp_balance_snapshots", user.id, args.feed_name, args.external_id);
      if (!existing) throw err;
    }
  }
  // An omitted captured_at keeps the stored value: the feed is
  // re-reporting the same snapshot, and stamping "now" would move
  // captured_at forward on every re-send and report an update that
  // did not happen.
  const effectiveCapturedAt = args.captured_at === undefined ? existing.captured_at : capturedAt;
  if (existing.deleted_at === null
    && existing.account_id === account.id
    && existing.balance_cents === args.balance_cents
    && existing.captured_at === effectiveCapturedAt) {
    return { status: 200, body: { snapshot: snapshotFromRow(existing), created: 0, updated: 0, removed: 0, unchanged: 1 } };
  }
  await run(
    db,
    `UPDATE exp_balance_snapshots SET account_id = ?, balance_cents = ?, captured_at = ?, deleted_at = NULL
     WHERE id = ? AND user_id = ?`,
    account.id, args.balance_cents, effectiveCapturedAt, existing.id, user.id,
  );
  const updated = snapshotFromRow({
    ...existing, account_id: account.id, balance_cents: args.balance_cents, captured_at: effectiveCapturedAt, deleted_at: null,
  });
  return { status: 200, body: { snapshot: updated, created: 0, updated: 1, removed: 0, unchanged: 0 } };
}

async function getBalances(ctx, args = {}) {
  const { db, user } = ctx;
  // The latest live snapshot per live account. Accounts with no
  // snapshot yet appear with null balance fields, so a caller can
  // see which accounts a feed has never reported. One row per
  // account (personal-scale), so this is a whole-result read like
  // get_due, not a paginated list.
  const rows = await all(
    db,
    `SELECT a.id AS account_id, s.balance_cents AS balance_cents,
       s.captured_at AS captured_at, s.source AS source
     FROM exp_accounts a
     LEFT JOIN exp_balance_snapshots s ON s.id = (
       SELECT id FROM exp_balance_snapshots
       WHERE account_id = a.id AND user_id = ? AND deleted_at IS NULL
       ORDER BY captured_at DESC, created_at DESC, rowid DESC
       LIMIT 1
     )
     WHERE a.user_id = ? AND a.deleted_at IS NULL
     ORDER BY a.name ASC, a.created_at ASC, a.rowid ASC`,
    user.id, user.id,
  );
  return {
    status: 200,
    body: {
      balances: rows.map((r) => ({
        account_id: r.account_id,
        balance_cents: r.balance_cents,
        captured_at: r.captured_at,
        source: r.source,
      })),
    },
  };
}

async function listBalanceSnapshots(ctx, args = {}) {
  const { db, user } = ctx;
  const account = await getAccountRow(db, user.id, args.account_id);
  const clauses = ["user_id = ?", "account_id = ?", "deleted_at IS NULL"];
  const binds = [user.id, account.id];
  // from/to bound the capture day in America/Denver, like every other
  // day boundary in the repo (contracts invariant 12). captured_at is
  // a UTC timestamp, so the bounds are the Denver days' UTC ranges —
  // date(captured_at) would compare UTC calendar days and put a
  // late-evening Denver capture on the wrong day.
  if (args.from !== undefined) { clauses.push("captured_at >= ?"); binds.push(denverDayRangeUtc(args.from).start); }
  if (args.to !== undefined) { clauses.push("captured_at < ?"); binds.push(denverDayRangeUtc(args.to).end); }
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM exp_balance_snapshots WHERE ${clauses.join(" AND ")}
      ORDER BY captured_at DESC, created_at DESC, rowid DESC
      LIMIT ? OFFSET ?`,
    ...binds, page.limit, page.offset,
  );
  return { status: 200, body: { snapshots: rows.map(snapshotFromRow), next_cursor: nextCursor(rows.length, page) } };
}

// ---------- recurring streams ----------

async function createRecurringStream(ctx, args = {}) {
  const { db, user } = ctx;
  const payload = { ...args };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_recurring_stream", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const account = args.account_id === undefined || args.account_id === null
    ? null
    : await getAccountRow(db, user.id, args.account_id);
  const now = new Date().toISOString();
  const stream = {
    id: crypto.randomUUID(),
    name: args.name,
    account_id: account ? account.id : null,
    amount_cents: args.amount_cents,
    cadence: args.cadence,
    category: args.category,
    last_seen_date: args.last_seen_date ?? null,
    next_expected_date: args.next_expected_date ?? null,
    active: args.active ?? true,
    source: "manual",
    feed_name: null,
    external_id: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { stream, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO exp_recurring_streams (id, user_id, name, account_id, amount_cents, cadence, category,
         last_seen_date, next_expected_date, active, source, feed_name, external_id,
         created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', NULL, NULL, ?, ?, NULL)`,
    ).bind(stream.id, user.id, stream.name, stream.account_id, stream.amount_cents, stream.cadence,
      stream.category, stream.last_seen_date, stream.next_expected_date, stream.active ? 1 : 0,
      stream.created_at, stream.updated_at),
    idempotency.statement(db, user.id, "create_recurring_stream", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function listRecurringStreams(ctx, args = {}) {
  const { db, user } = ctx;
  if (args.account_id !== undefined && args.account_id !== null) {
    await getAccountRow(db, user.id, args.account_id);
  }
  const clauses = ["user_id = ?", "deleted_at IS NULL"];
  const binds = [user.id];
  if (args.account_id !== undefined && args.account_id !== null) { clauses.push("account_id = ?"); binds.push(args.account_id); }
  if (args.category !== undefined) { clauses.push("category = ?"); binds.push(args.category); }
  if (args.active !== undefined) { clauses.push("active = ?"); binds.push(args.active ? 1 : 0); }
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM exp_recurring_streams WHERE ${clauses.join(" AND ")}
      ORDER BY name ASC, created_at ASC, rowid ASC
      LIMIT ? OFFSET ?`,
    ...binds, page.limit, page.offset,
  );
  return { status: 200, body: { streams: rows.map(streamFromRow), next_cursor: nextCursor(rows.length, page) } };
}

async function updateRecurringStream(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getStreamRow(db, user.id, args.id);
  if (row.source === "import") throw importedReadOnly("recurring stream", row.feed_name);
  const next = {
    name: row.name,
    account_id: row.account_id,
    amount_cents: row.amount_cents,
    cadence: row.cadence,
    category: row.category,
    last_seen_date: row.last_seen_date,
    next_expected_date: row.next_expected_date,
    active: row.active,
  };
  if (has(args, "name")) next.name = args.name;
  if (has(args, "account_id")) {
    next.account_id = args.account_id === null
      ? null
      : (await getAccountRow(db, user.id, args.account_id)).id;
  }
  if (has(args, "amount_cents")) next.amount_cents = args.amount_cents;
  if (has(args, "cadence")) next.cadence = args.cadence;
  if (has(args, "category")) next.category = args.category;
  if (has(args, "last_seen_date")) next.last_seen_date = args.last_seen_date;
  if (has(args, "next_expected_date")) next.next_expected_date = args.next_expected_date;
  if (has(args, "active")) next.active = args.active ? 1 : 0;

  const now = new Date().toISOString();
  await run(
    db,
    `UPDATE exp_recurring_streams SET name = ?, account_id = ?, amount_cents = ?, cadence = ?, category = ?,
       last_seen_date = ?, next_expected_date = ?, active = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    next.name, next.account_id, next.amount_cents, next.cadence, next.category,
    next.last_seen_date, next.next_expected_date, next.active, now, row.id, user.id,
  );
  return { status: 200, body: { stream: streamFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteRecurringStream(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getStreamRow(db, user.id, args.id);
  if (row.source === "import") throw importedReadOnly("recurring stream", row.feed_name);
  const now = new Date().toISOString();
  await run(db, "UPDATE exp_recurring_streams SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    now, now, row.id, user.id);
  return { status: 200, body: { deleted: streamFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

// ---------- recurring stream import (feed sync) ----------

function importedStreamFields(item) {
  return {
    name: item.name,
    account_id: item.account_id ?? null,
    amount_cents: item.amount_cents,
    cadence: item.cadence,
    category: item.category,
    last_seen_date: item.last_seen_date ?? null,
    next_expected_date: item.next_expected_date ?? null,
    active: (item.active ?? true) ? 1 : 0,
  };
}

function streamFieldsDiffer(row, f) {
  return row.name !== f.name
    || row.account_id !== f.account_id
    || row.amount_cents !== f.amount_cents
    || row.cadence !== f.cadence
    || row.category !== f.category
    || row.last_seen_date !== f.last_seen_date
    || row.next_expected_date !== f.next_expected_date
    || row.active !== f.active;
}

async function importRecurringStreams(ctx, args = {}) {
  const { db, user } = ctx;
  const feedName = args.feed_name;
  const items = args.streams ?? [];
  const removedIds = args.removed_external_ids ?? [];
  checkImportBatch(items, removedIds);
  await resolveImportAccounts(db, user.id,
    items.map((s) => s.account_id).filter((id) => id !== undefined && id !== null));

  const attempt = async () => {
    const existing = await loadImportedRows(db, "exp_recurring_streams", user.id, feedName,
      [...items.map((s) => s.external_id), ...removedIds]);
    const now = new Date().toISOString();
    const counts = { created: 0, updated: 0, removed: 0, unchanged: 0 };
    const statements = [];
    for (const item of items) {
      const fields = importedStreamFields(item);
      const row = existing.get(item.external_id);
      if (!row) {
        statements.push(db.prepare(
          `INSERT INTO exp_recurring_streams (id, user_id, name, account_id, amount_cents, cadence, category,
             last_seen_date, next_expected_date, active, source, feed_name, external_id,
             created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?, ?, NULL)`,
        ).bind(crypto.randomUUID(), user.id, fields.name, fields.account_id, fields.amount_cents,
          fields.cadence, fields.category, fields.last_seen_date, fields.next_expected_date, fields.active,
          feedName, item.external_id, now, now));
        counts.created += 1;
      } else if (row.deleted_at !== null || streamFieldsDiffer(row, fields)) {
        statements.push(db.prepare(
          `UPDATE exp_recurring_streams SET name = ?, account_id = ?, amount_cents = ?, cadence = ?, category = ?,
             last_seen_date = ?, next_expected_date = ?, active = ?, deleted_at = NULL, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        ).bind(fields.name, fields.account_id, fields.amount_cents, fields.cadence, fields.category,
          fields.last_seen_date, fields.next_expected_date, fields.active, now, row.id, user.id));
        counts.updated += 1;
      } else {
        counts.unchanged += 1;
      }
    }
    for (const externalId of removedIds) {
      const row = existing.get(externalId);
      if (row && row.deleted_at === null) {
        statements.push(db.prepare(
          "UPDATE exp_recurring_streams SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        ).bind(now, now, row.id, user.id));
        counts.removed += 1;
      }
    }
    await batchImportStatements(db, statements);
    return counts;
  };

  let counts;
  try {
    counts = await attempt();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Lost insert race against a concurrent import of the same feed:
    // re-run once against a fresh read, where the winner's rows
    // count as unchanged or updated (see importTransactions).
    counts = await attempt();
  }
  return { status: 200, body: { feed_name: feedName, ...counts } };
}

// ---------- spending summary ----------

async function getSpendingSummary(ctx, args = {}) {
  const { db, user } = ctx;
  if (args.account_id !== undefined) await getAccountRow(db, user.id, args.account_id);
  const includeTransfers = args.include_transfers ?? false;
  const clauses = ["user_id = ?", "deleted_at IS NULL", "date >= ?", "date <= ?"];
  const binds = [user.id, args.from, args.to];
  if (args.account_id !== undefined) { clauses.push("account_id = ?"); binds.push(args.account_id); }
  if (!includeTransfers) clauses.push("is_transfer = 0");
  const rows = await all(
    db,
    `SELECT category,
       SUM(CASE WHEN amount_cents < 0 THEN -amount_cents ELSE 0 END) AS spending_cents,
       SUM(CASE WHEN amount_cents > 0 THEN amount_cents ELSE 0 END) AS income_cents,
       COUNT(*) AS transaction_count
     FROM exp_transactions WHERE ${clauses.join(" AND ")}
     GROUP BY category
     ORDER BY category ASC`,
    ...binds,
  );
  const categories = rows.map((r) => ({
    category: r.category,
    spending_cents: r.spending_cents,
    income_cents: r.income_cents,
    net_cents: r.income_cents - r.spending_cents,
    transaction_count: r.transaction_count,
  }));
  const totals = { spending_cents: 0, income_cents: 0, net_cents: 0, transaction_count: 0 };
  for (const c of categories) {
    totals.spending_cents += c.spending_cents;
    totals.income_cents += c.income_cents;
    totals.transaction_count += c.transaction_count;
  }
  totals.net_cents = totals.income_cents - totals.spending_cents;
  return {
    status: 200,
    body: {
      from: args.from,
      to: args.to,
      account_id: args.account_id ?? null,
      include_transfers: includeTransfers,
      categories,
      totals,
    },
  };
}

// ---------- MCP tool definitions (terse on purpose: token-minimal) ----------

const ID_PROP = { type: "string", maxLength: 128 };
const DATE_PROP = { type: "string", format: "date" };
const CATEGORY_PROP = { type: "string", minLength: 1, maxLength: 100 };
const AMOUNT_DESC = "integer cents, signed: negative = money out, positive = money in";

const IMPORT_TXN_ITEM = {
  type: "object",
  properties: {
    external_id: { type: "string", minLength: 1, maxLength: 200 },
    account_id: ID_PROP,
    date: DATE_PROP,
    amount_cents: { type: "integer" },
    description: { type: "string", minLength: 1, maxLength: 500 },
    merchant: { type: ["string", "null"], maxLength: 200 },
    category: CATEGORY_PROP,
    is_transfer: { type: "boolean" },
    notes: { type: ["string", "null"], maxLength: 5000 },
  },
  required: ["external_id", "account_id", "date", "amount_cents", "description", "category"],
};

const IMPORT_STREAM_ITEM = {
  type: "object",
  properties: {
    external_id: { type: "string", minLength: 1, maxLength: 200 },
    name: { type: "string", minLength: 1, maxLength: 200 },
    account_id: { type: ["string", "null"], maxLength: 128 },
    amount_cents: { type: "integer" },
    cadence: { type: "string", enum: CADENCES },
    category: CATEGORY_PROP,
    last_seen_date: { type: ["string", "null"], format: "date" },
    next_expected_date: { type: ["string", "null"], format: "date" },
    active: { type: "boolean" },
  },
  required: ["external_id", "name", "amount_cents", "cadence", "category"],
};

const REMOVED_IDS_PROP = {
  type: "array",
  maxItems: MAX_IMPORT_ITEMS,
  items: { type: "string", minLength: 1, maxLength: 200 },
};

const TOOLS = [
  {
    def: {
      name: "create_account",
      description: "Create a money account. last4 is a masked label of exactly 4 alphanumeric characters; account numbers are never stored.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          name: { type: "string", minLength: 1, maxLength: 200 },
          type: { type: "string", enum: ACCOUNT_TYPES },
          institution: { type: ["string", "null"], maxLength: 200 },
          last4: { type: ["string", "null"], maxLength: 4 },
        },
        required: ["name", "type"],
      },
    },
    handler: createAccount,
  },
  {
    def: { name: "list_accounts", description: "List accounts by name (paginated: limit/cursor, see next_cursor).", inputSchema: { type: "object", properties: { ...PAGE_SCHEMA_PROPS } } },
    handler: listAccounts,
  },
  {
    def: { name: "get_account", description: "Get one account by id.", inputSchema: { type: "object", properties: { id: ID_PROP }, required: ["id"] } },
    handler: getAccount,
  },
  {
    def: {
      name: "update_account",
      description: "Partially update an account. Null clears institution or last4.",
      inputSchema: {
        type: "object",
        properties: {
          id: ID_PROP,
          name: { type: "string", minLength: 1, maxLength: 200 },
          type: { type: "string", enum: ACCOUNT_TYPES },
          institution: { type: ["string", "null"], maxLength: 200 },
          last4: { type: ["string", "null"], maxLength: 4 },
        },
        required: ["id"],
      },
    },
    handler: updateAccount,
  },
  {
    def: { name: "delete_account", description: "Soft-delete an account and its transactions, balance snapshots, and recurring streams.", inputSchema: { type: "object", properties: { id: ID_PROP }, required: ["id"] } },
    handler: deleteAccount,
  },
  {
    def: {
      name: "create_transaction",
      description: `Log a manual transaction on an account. amount_cents is ${AMOUNT_DESC}. Manual entries only; feed data arrives via import_transactions.`,
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          account_id: ID_PROP,
          date: DATE_PROP,
          amount_cents: { type: "integer" },
          description: { type: "string", minLength: 1, maxLength: 500 },
          merchant: { type: ["string", "null"], maxLength: 200 },
          category: CATEGORY_PROP,
          is_transfer: { type: "boolean" },
          notes: { type: ["string", "null"], maxLength: 5000 },
        },
        required: ["account_id", "date", "amount_cents", "description", "category"],
      },
    },
    handler: createTransaction,
  },
  {
    def: {
      name: "list_transactions",
      description: "List transactions, newest first, with optional account, category, source, transfer, and date-range filters (paginated: limit/cursor, see next_cursor).",
      inputSchema: {
        type: "object",
        properties: {
          account_id: ID_PROP,
          category: { type: "string", maxLength: 100 },
          source: { type: "string", enum: ["manual", "import"] },
          from: DATE_PROP,
          to: DATE_PROP,
          is_transfer: { type: "boolean" },
          ...PAGE_SCHEMA_PROPS,
        },
      },
    },
    handler: listTransactions,
  },
  {
    def: { name: "get_transaction", description: "Get one transaction by id.", inputSchema: { type: "object", properties: { id: ID_PROP }, required: ["id"] } },
    handler: getTransaction,
  },
  {
    def: {
      name: "update_transaction",
      description: "Partially update a manual transaction (it can also move to another account). Imported transactions refuse: they are corrected by re-sync.",
      inputSchema: {
        type: "object",
        properties: {
          id: ID_PROP,
          account_id: ID_PROP,
          date: DATE_PROP,
          amount_cents: { type: "integer" },
          description: { type: "string", minLength: 1, maxLength: 500 },
          merchant: { type: ["string", "null"], maxLength: 200 },
          category: CATEGORY_PROP,
          is_transfer: { type: "boolean" },
          notes: { type: ["string", "null"], maxLength: 5000 },
        },
        required: ["id"],
      },
    },
    handler: updateTransaction,
  },
  {
    def: { name: "delete_transaction", description: "Soft-delete a manual transaction by id. Imported transactions refuse: they are corrected by re-sync.", inputSchema: { type: "object", properties: { id: ID_PROP }, required: ["id"] } },
    handler: deleteTransaction,
  },
  {
    def: {
      name: "import_transactions",
      description: "Sync a batch of feed transactions, upserted on (feed_name, external_id): new rows are created, changed rows updated in place (revived if removed), identical rows untouched; removed_external_ids soft-deletes rows the feed no longer reports. Re-running the same import changes nothing. Returns created/updated/removed/unchanged counts.",
      inputSchema: {
        type: "object",
        properties: {
          feed_name: { type: "string", minLength: 1, maxLength: 100 },
          transactions: { type: "array", maxItems: MAX_IMPORT_ITEMS, items: IMPORT_TXN_ITEM },
          removed_external_ids: REMOVED_IDS_PROP,
        },
        required: ["feed_name"],
      },
    },
    handler: importTransactions,
  },
  {
    def: {
      name: "record_balance_snapshot",
      description: "Record an account's balance as of captured_at (default: now). balance_cents is the balance as the source reports it: funds in the account; for a credit card or loan, the amount owed as a positive number. With feed_name and external_id this is the import form: an upsert on that key, returning created/updated/unchanged counts.",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          account_id: ID_PROP,
          balance_cents: { type: "integer" },
          captured_at: { type: "string", maxLength: 64 },
          feed_name: { type: ["string", "null"], maxLength: 100 },
          external_id: { type: ["string", "null"], maxLength: 200 },
        },
        required: ["account_id", "balance_cents"],
      },
    },
    handler: recordBalanceSnapshot,
  },
  {
    def: { name: "get_balances", description: "The latest balance snapshot per account; accounts with no snapshot appear with null balance fields.", inputSchema: { type: "object", properties: {} } },
    handler: getBalances,
  },
  {
    def: {
      name: "list_balance_snapshots",
      description: "One account's balance snapshot history, newest first, with an optional date range on the capture date (paginated: limit/cursor, see next_cursor).",
      inputSchema: {
        type: "object",
        properties: {
          account_id: ID_PROP,
          from: DATE_PROP,
          to: DATE_PROP,
          ...PAGE_SCHEMA_PROPS,
        },
        required: ["account_id"],
      },
    },
    handler: listBalanceSnapshots,
  },
  {
    def: {
      name: "create_recurring_stream",
      description: `Create a recurring stream (pay, a bill, a subscription). amount_cents is the typical amount, ${AMOUNT_DESC}. account_id is optional.`,
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          name: { type: "string", minLength: 1, maxLength: 200 },
          account_id: { type: ["string", "null"], maxLength: 128 },
          amount_cents: { type: "integer" },
          cadence: { type: "string", enum: CADENCES },
          category: CATEGORY_PROP,
          last_seen_date: { type: ["string", "null"], format: "date" },
          next_expected_date: { type: ["string", "null"], format: "date" },
          active: { type: "boolean" },
        },
        required: ["name", "amount_cents", "cadence", "category"],
      },
    },
    handler: createRecurringStream,
  },
  {
    def: {
      name: "list_recurring_streams",
      description: "List recurring streams by name, with optional account, category, and active filters (paginated: limit/cursor, see next_cursor).",
      inputSchema: {
        type: "object",
        properties: {
          account_id: { type: ["string", "null"], maxLength: 128 },
          category: { type: "string", maxLength: 100 },
          active: { type: "boolean" },
          ...PAGE_SCHEMA_PROPS,
        },
      },
    },
    handler: listRecurringStreams,
  },
  {
    def: {
      name: "update_recurring_stream",
      description: "Partially update a manual recurring stream. Null clears account_id, last_seen_date, or next_expected_date. Imported streams refuse: they are corrected by re-sync.",
      inputSchema: {
        type: "object",
        properties: {
          id: ID_PROP,
          name: { type: "string", minLength: 1, maxLength: 200 },
          account_id: { type: ["string", "null"], maxLength: 128 },
          amount_cents: { type: "integer" },
          cadence: { type: "string", enum: CADENCES },
          category: CATEGORY_PROP,
          last_seen_date: { type: ["string", "null"], format: "date" },
          next_expected_date: { type: ["string", "null"], format: "date" },
          active: { type: "boolean" },
        },
        required: ["id"],
      },
    },
    handler: updateRecurringStream,
  },
  {
    def: { name: "delete_recurring_stream", description: "Soft-delete a manual recurring stream by id. Imported streams refuse: they are corrected by re-sync.", inputSchema: { type: "object", properties: { id: ID_PROP }, required: ["id"] } },
    handler: deleteRecurringStream,
  },
  {
    def: {
      name: "import_recurring_streams",
      description: "Sync a batch of feed recurring streams, upserted on (feed_name, external_id) exactly like import_transactions; removed_external_ids soft-deletes streams the feed no longer reports. Returns created/updated/removed/unchanged counts.",
      inputSchema: {
        type: "object",
        properties: {
          feed_name: { type: "string", minLength: 1, maxLength: 100 },
          streams: { type: "array", maxItems: MAX_IMPORT_ITEMS, items: IMPORT_STREAM_ITEM },
          removed_external_ids: REMOVED_IDS_PROP,
        },
        required: ["feed_name"],
      },
    },
    handler: importRecurringStreams,
  },
  {
    def: {
      name: "get_spending_summary",
      description: "Totals by category over a date range (one account, or all accounts): spending (money out) and income (money in) in cents, plus a grand total. Transfers between the user's own accounts are excluded unless include_transfers is set.",
      inputSchema: {
        type: "object",
        properties: {
          from: DATE_PROP,
          to: DATE_PROP,
          account_id: ID_PROP,
          include_transfers: { type: "boolean" },
        },
        required: ["from", "to"],
      },
    },
    handler: getSpendingSummary,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

// Every wrapper validates the arguments it builds against the same
// schema the MCP surface enforces (#82), so REST and MCP reject
// identically.
const S = (name) => TOOLS.find((t) => t.def.name === name).def.inputSchema;

// List endpoints take limit/cursor as query parameters; limit is
// coerced with Number(...) and the kernel then applies the same
// integer rule an MCP caller faces (the calories search precedent).
const pageQuery = (url) => ({
  limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
  cursor: url.searchParams.get("cursor") ?? undefined,
});

const strQuery = (url, name) => (url.searchParams.has(name) ? url.searchParams.get(name) : undefined);

// Boolean query parameters: "true"/"false" coerce; anything else is
// passed through so the kernel rejects it exactly as it rejects a
// non-boolean MCP argument.
const boolQuery = (url, name) => {
  if (!url.searchParams.has(name)) return undefined;
  const v = url.searchParams.get(name);
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
};

const ROUTES = [
  { method: "POST", pattern: /^\/api\/v1\/expenses\/accounts$/, run: (ctx, m, body) => createAccount(ctx, validateArgs(S("create_account"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/accounts$/, run: (ctx, m, body, url) => listAccounts(ctx, validateArgs(S("list_accounts"), pageQuery(url))) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/accounts\/([^/]+)$/, run: (ctx, m) => getAccount(ctx, validateArgs(S("get_account"), { id: decodeURIComponent(m[1]) })) },
  { method: "PATCH", pattern: /^\/api\/v1\/expenses\/accounts\/([^/]+)$/, run: (ctx, m, body) => updateAccount(ctx, validateArgs(S("update_account"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/expenses\/accounts\/([^/]+)$/, run: (ctx, m) => deleteAccount(ctx, validateArgs(S("delete_account"), { id: decodeURIComponent(m[1]) })) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/accounts\/([^/]+)\/balance-snapshots$/, run: (ctx, m, body, url) => listBalanceSnapshots(ctx, validateArgs(S("list_balance_snapshots"), { account_id: decodeURIComponent(m[1]), from: strQuery(url, "from"), to: strQuery(url, "to"), ...pageQuery(url) })) },
  { method: "POST", pattern: /^\/api\/v1\/expenses\/transactions$/, run: (ctx, m, body) => createTransaction(ctx, validateArgs(S("create_transaction"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/transactions$/, run: (ctx, m, body, url) => listTransactions(ctx, validateArgs(S("list_transactions"), { account_id: strQuery(url, "account_id"), category: strQuery(url, "category"), source: strQuery(url, "source"), from: strQuery(url, "from"), to: strQuery(url, "to"), is_transfer: boolQuery(url, "is_transfer"), ...pageQuery(url) })) },
  { method: "POST", pattern: /^\/api\/v1\/expenses\/transactions\/import$/, run: (ctx, m, body) => importTransactions(ctx, validateArgs(S("import_transactions"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/transactions\/([^/]+)$/, run: (ctx, m) => getTransaction(ctx, validateArgs(S("get_transaction"), { id: decodeURIComponent(m[1]) })) },
  { method: "PATCH", pattern: /^\/api\/v1\/expenses\/transactions\/([^/]+)$/, run: (ctx, m, body) => updateTransaction(ctx, validateArgs(S("update_transaction"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/expenses\/transactions\/([^/]+)$/, run: (ctx, m) => deleteTransaction(ctx, validateArgs(S("delete_transaction"), { id: decodeURIComponent(m[1]) })) },
  { method: "POST", pattern: /^\/api\/v1\/expenses\/balance-snapshots$/, run: (ctx, m, body) => recordBalanceSnapshot(ctx, validateArgs(S("record_balance_snapshot"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/balances$/, run: (ctx) => getBalances(ctx, validateArgs(S("get_balances"), {})) },
  { method: "POST", pattern: /^\/api\/v1\/expenses\/recurring-streams$/, run: (ctx, m, body) => createRecurringStream(ctx, validateArgs(S("create_recurring_stream"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/recurring-streams$/, run: (ctx, m, body, url) => listRecurringStreams(ctx, validateArgs(S("list_recurring_streams"), { account_id: strQuery(url, "account_id"), category: strQuery(url, "category"), active: boolQuery(url, "active"), ...pageQuery(url) })) },
  { method: "POST", pattern: /^\/api\/v1\/expenses\/recurring-streams\/import$/, run: (ctx, m, body) => importRecurringStreams(ctx, validateArgs(S("import_recurring_streams"), body ?? {})) },
  { method: "PATCH", pattern: /^\/api\/v1\/expenses\/recurring-streams\/([^/]+)$/, run: (ctx, m, body) => updateRecurringStream(ctx, validateArgs(S("update_recurring_stream"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/expenses\/recurring-streams\/([^/]+)$/, run: (ctx, m) => deleteRecurringStream(ctx, validateArgs(S("delete_recurring_stream"), { id: decodeURIComponent(m[1]) })) },
  { method: "GET", pattern: /^\/api\/v1\/expenses\/summary$/, run: (ctx, m, body, url) => getSpendingSummary(ctx, validateArgs(S("get_spending_summary"), { from: strQuery(url, "from"), to: strQuery(url, "to"), account_id: strQuery(url, "account_id"), include_transfers: boolQuery(url, "include_transfers") })) },
];

export const expensesModule = {
  key: "expenses",
  name: "Expenses",
  description: "Accounts, transactions, balances, and recurring bills, with manual logging and feed imports.",
  implemented: true,
  // User-data tables this module owns (A5, #58), CHILD-FIRST:
  // transactions, snapshots, and streams reference accounts;
  // foreign keys are enforced.
  userTables: ["exp_transactions", "exp_balance_snapshots", "exp_recurring_streams", "exp_accounts", "exp_idempotency"],
  mcpTools: TOOLS,
  routes: ROUTES,
};
