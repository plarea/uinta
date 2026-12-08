// Expenses module: accounts, transactions, balance snapshots,
// recurring streams, the idempotent imports, the manual-vs-
// imported edit rule, tenant isolation, and the module:expenses flag
// gate the module ships behind (migration 0023 seeds the flag
// definition default OFF; a user target turns it on per user).
// All fixture data is neutral and invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { expensesModule } from "../src/tools/expenses/index.js";
import { all, first, run } from "../src/core/db.js";

const importTransactionsHandler = expensesModule.mcpTools.find((t) => t.def.name === "import_transactions").handler;
const importStreamsHandler = expensesModule.mcpTools.find((t) => t.def.name === "import_recurring_streams").handler;
const recordSnapshotHandler = expensesModule.mcpTools.find((t) => t.def.name === "record_balance_snapshot").handler;

// Wrap a db so that just before the first batch() lands, a "winner"
// runs to completion — the deterministic form of two imports racing:
// both sides read "no row", the winner commits, and the loser's
// batch then hits the source-key unique index.
function racingBatchDb(db, winner) {
  let raced = false;
  return {
    ...db,
    batch: async (statements) => {
      if (!raced) {
        raced = true;
        await winner();
      }
      return db.batch(statements);
    },
  };
}

// The same race for record_balance_snapshot, whose import form
// writes with a bare run() instead of a batch: the winner commits
// its INSERT just before the loser's INSERT executes.
function racingInsertDb(db, winner) {
  let raced = false;
  return {
    ...db,
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return {
        bind: (...args) => {
          const bound = stmt.bind(...args);
          return {
            run: async () => {
              if (!raced && sql.includes("INSERT INTO exp_balance_snapshots")) {
                raced = true;
                await winner();
              }
              return bound.run();
            },
            first: () => bound.first(),
            all: () => bound.all(),
          };
        },
      };
    },
  };
}

// Wrap a db to record the size of every batch() call, the same
// spread-wrap shape as racingBatchDb: this is how a test can pin
// that an import's writes go out as one batch() call, however many
// statements it built.
function countingBatchDb(db, sizes) {
  return {
    ...db,
    batch: async (statements) => {
      sizes.push(statements.length);
      return db.batch(statements);
    },
  };
}

// Wrap a db whose batch() always throws the given error, counting
// the calls: the failure-injection form, for pinning that a failed
// import batch writes nothing at all.
function failingBatchDb(db, err, calls) {
  return {
    ...db,
    batch: async () => {
      calls.count += 1;
      throw err;
    },
  };
}

const EXPENSE_TOOLS = [
  "create_account", "list_accounts", "get_account", "update_account", "delete_account",
  "create_transaction", "list_transactions", "get_transaction", "update_transaction", "delete_transaction",
  "import_transactions", "record_balance_snapshot", "get_balances", "list_balance_snapshots",
  "create_recurring_stream", "list_recurring_streams", "update_recurring_stream", "delete_recurring_stream",
  "import_recurring_streams", "get_spending_summary",
];

// Turn the seeded module:expenses flag on for one user, the way an
// owner user-target in /admin would.
async function grantExpensesFlag(db, userId) {
  const flag = await first(db, "SELECT id FROM core_flags WHERE key = 'module:expenses'");
  assert.ok(flag, "migration 0023 seeds the module:expenses flag");
  await run(
    db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (?, 'user', ?, NULL, NULL, 1, ?)`,
    flag.id, userId, new Date().toISOString(),
  );
}

async function setupExpenses() {
  const s = await setup({ withSessions: true });
  for (const u of [s.users.a, s.users.b]) {
    await registry.setEnabled(s.db, u.id, "expenses", true);
    await grantExpensesFlag(s.db, u.id);
  }
  // C: nothing enabled.
  return s;
}

async function createAccount(client, token, body = {}) {
  const r = await client.req("POST", "/api/v1/expenses/accounts", {
    token, body: { name: "Everyday Checking", type: "checking", ...body },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.account;
}

async function createTransaction(client, token, accountId, body = {}) {
  const r = await client.req("POST", "/api/v1/expenses/transactions", {
    token,
    body: {
      account_id: accountId, date: "2026-12-03", amount_cents: -1250,
      description: "Weekly groceries", category: "groceries", ...body,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.transaction;
}

// ---------- accounts ----------

test("expenses: account create, get, update, delete happy path (REST)", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a, { institution: "First Test Bank", last4: "4321" });
  assert.equal(account.name, "Everyday Checking");
  assert.equal(account.type, "checking");
  assert.equal(account.institution, "First Test Bank");
  assert.equal(account.last4, "4321");
  assert.equal(account.deleted_at, null);

  const got = await client.req("GET", `/api/v1/expenses/accounts/${account.id}`, { token: tokens.a });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.account, account);

  const patched = await client.req("PATCH", `/api/v1/expenses/accounts/${account.id}`, {
    token: tokens.a, body: { name: "Household Checking" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.account.name, "Household Checking");
  assert.equal(patched.json.account.last4, "4321", "untouched fields survive a partial update");

  const cleared = await client.req("PATCH", `/api/v1/expenses/accounts/${account.id}`, {
    token: tokens.a, body: { institution: null, last4: null },
  });
  assert.equal(cleared.json.account.institution, null, "null clears institution");
  assert.equal(cleared.json.account.last4, null, "null clears last4");

  const del = await client.req("DELETE", `/api/v1/expenses/accounts/${account.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.ok(del.json.deleted.deleted_at);
  const after = await client.req("GET", `/api/v1/expenses/accounts/${account.id}`, { token: tokens.a });
  assert.equal(after.status, 404);
  assert.equal(after.json.error.code, "account_not_found");
});

test("expenses: last4 must be exactly 4 alphanumeric characters", async () => {
  const { client, tokens } = await setupExpenses();
  for (const bad of ["12345", "123", "12-4", "abcd efgh", "123456789012"]) {
    const r = await client.req("POST", "/api/v1/expenses/accounts", {
      token: tokens.a, body: { name: "Card", type: "credit_card", last4: bad },
    });
    assert.equal(r.status, 400, `last4 ${JSON.stringify(bad)} is rejected`);
    assert.equal(r.json.error.code, "validation_error");
    assert.match(r.json.error.message, /last4/);
  }
  // The update path enforces the same rule.
  const account = await createAccount(client, tokens.a, { type: "credit_card", last4: "9876" });
  const bad = await client.req("PATCH", `/api/v1/expenses/accounts/${account.id}`, {
    token: tokens.a, body: { last4: "98765" },
  });
  assert.equal(bad.status, 400);
  const ok = await client.req("PATCH", `/api/v1/expenses/accounts/${account.id}`, {
    token: tokens.a, body: { last4: "AB12" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.account.last4, "AB12", "letters are fine: it is a label, not a number");
});

test("expenses: MCP tool list is exactly the twenty expense tools, and MCP writes read back over REST", async () => {
  const { client, tokens } = await setupExpenses();
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.deepEqual(names.filter((n) => EXPENSE_TOOLS.includes(n)).sort(), [...EXPENSE_TOOLS].sort());

  const created = await client.mcpCall(tokens.a, "create_account", { name: "Savings Jar", type: "savings" });
  assert.equal(created.account.type, "savings");
  const got = await client.req("GET", `/api/v1/expenses/accounts/${created.account.id}`, { token: tokens.a });
  assert.equal(got.status, 200);
  assert.equal(got.json.account.name, "Savings Jar");
});

test("expenses: deleting an account soft-deletes its transactions, snapshots, and streams", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const txn = await createTransaction(client, tokens.a, account.id);
  const snap = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: 50000, captured_at: "2026-12-01T09:00:00.000Z" },
  });
  assert.equal(snap.status, 201);
  const stream = await client.req("POST", "/api/v1/expenses/recurring-streams", {
    token: tokens.a,
    body: { name: "Power bill", account_id: account.id, amount_cents: -8500, cadence: "monthly", category: "utilities" },
  });
  assert.equal(stream.status, 201);

  const del = await client.req("DELETE", `/api/v1/expenses/accounts/${account.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  const t = await client.req("GET", `/api/v1/expenses/transactions/${txn.id}`, { token: tokens.a });
  assert.equal(t.status, 404, "the transaction went with its account");
  const snaps = await client.req("GET", `/api/v1/expenses/accounts/${account.id}/balance-snapshots`, { token: tokens.a });
  assert.equal(snaps.status, 404, "snapshot history 404s with its account");
  const streams = await client.req("GET", "/api/v1/expenses/recurring-streams", { token: tokens.a });
  assert.deepEqual(streams.json.streams, [], "the stream went with its account");
  const balances = await client.req("GET", "/api/v1/expenses/balances", { token: tokens.a });
  assert.deepEqual(balances.json.balances, [], "no balances remain for the deleted account");
});

// ---------- transactions (manual) ----------

test("expenses: manual transaction create, update, delete; the source is the server's", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const txn = await createTransaction(client, tokens.a, account.id, { merchant: "Market Basket" });
  assert.equal(txn.source, "manual");
  assert.equal(txn.source_name, null);
  assert.equal(txn.external_id, null);
  assert.equal(txn.is_transfer, false);
  assert.equal(txn.amount_cents, -1250);

  // A caller cannot smuggle a source in: the schema does not admit it.
  const smuggled = await client.req("POST", "/api/v1/expenses/transactions", {
    token: tokens.a,
    body: { account_id: account.id, date: "2026-12-03", amount_cents: -100, description: "x", category: "misc", source: "import" },
  });
  assert.equal(smuggled.status, 400, "source is not a caller argument");

  const patched = await client.req("PATCH", `/api/v1/expenses/transactions/${txn.id}`, {
    token: tokens.a, body: { amount_cents: -1399, category: "food" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.transaction.amount_cents, -1399);
  assert.equal(patched.json.transaction.category, "food");
  assert.equal(patched.json.transaction.description, "Weekly groceries", "untouched fields survive");

  const del = await client.req("DELETE", `/api/v1/expenses/transactions/${txn.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  const after = await client.req("GET", `/api/v1/expenses/transactions/${txn.id}`, { token: tokens.a });
  assert.equal(after.status, 404);
  assert.equal(after.json.error.code, "transaction_not_found");
});

test("expenses: list_transactions filters and paginates", async () => {
  const { client, tokens } = await setupExpenses();
  const a = await createAccount(client, tokens.a);
  const b = await createAccount(client, tokens.a, { name: "Travel Fund", type: "savings" });
  await createTransaction(client, tokens.a, a.id, { date: "2026-12-01", amount_cents: -500, description: "one" });
  await createTransaction(client, tokens.a, a.id, { date: "2026-12-02", amount_cents: -600, description: "two", category: "dining" });
  await createTransaction(client, tokens.a, b.id, { date: "2026-12-03", amount_cents: 200000, description: "pay", category: "income" });

  const all = await client.req("GET", "/api/v1/expenses/transactions", { token: tokens.a });
  assert.deepEqual(all.json.transactions.map((t) => t.description), ["pay", "two", "one"], "newest date first");

  const byAccount = await client.req("GET", `/api/v1/expenses/transactions?account_id=${a.id}`, { token: tokens.a });
  assert.equal(byAccount.json.transactions.length, 2);
  const byCategory = await client.req("GET", "/api/v1/expenses/transactions?category=dining", { token: tokens.a });
  assert.deepEqual(byCategory.json.transactions.map((t) => t.description), ["two"]);
  const byRange = await client.req("GET", "/api/v1/expenses/transactions?from=2026-12-02&to=2026-12-02", { token: tokens.a });
  assert.deepEqual(byRange.json.transactions.map((t) => t.description), ["two"]);

  const page1 = await client.req("GET", "/api/v1/expenses/transactions?limit=2", { token: tokens.a });
  assert.equal(page1.json.transactions.length, 2);
  assert.ok(page1.json.next_cursor);
  const page2 = await client.req("GET", `/api/v1/expenses/transactions?limit=2&cursor=${page1.json.next_cursor}`, { token: tokens.a });
  assert.equal(page2.json.transactions.length, 1);
  assert.equal(page2.json.next_cursor, null);
});

// ---------- import ----------

const FEED_BATCH = (accountId) => [
  { external_id: "txn-001", account_id: accountId, date: "2026-12-02", amount_cents: -4599, description: "Hardware store", merchant: "Hardware Store", category: "home" },
  { external_id: "txn-002", account_id: accountId, date: "2026-12-04", amount_cents: 250000, description: "Payroll", category: "income" },
];

test("expenses: the acceptance flow — import twice, the second import changes nothing", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  await createTransaction(client, tokens.a, account.id); // the manual grocery expense

  const first = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: FEED_BATCH(account.id) },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(
    { created: first.json.created, updated: first.json.updated, removed: first.json.removed, unchanged: first.json.unchanged },
    { created: 2, updated: 0, removed: 0, unchanged: 0 },
  );

  const second = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: FEED_BATCH(account.id) },
  });
  assert.deepEqual(
    { created: second.json.created, updated: second.json.updated, removed: second.json.removed, unchanged: second.json.unchanged },
    { created: 0, updated: 0, removed: 0, unchanged: 2 },
    "a re-run reports every row unchanged",
  );
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 3, "the re-run created no rows (2 imported + 1 manual)");

  // Two balance snapshots a week apart; both read back in history.
  for (const [captured_at, balance_cents] of [["2026-12-01T09:00:00.000Z", 100000], ["2026-12-08T09:00:00.000Z", 125000]]) {
    const s = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
      token: tokens.a, body: { account_id: account.id, balance_cents, captured_at },
    });
    assert.equal(s.status, 201);
  }
  const history = await client.req("GET", `/api/v1/expenses/accounts/${account.id}/balance-snapshots`, { token: tokens.a });
  assert.deepEqual(history.json.snapshots.map((s) => s.balance_cents), [125000, 100000], "newest first, both present");
  const balances = await client.req("GET", "/api/v1/expenses/balances", { token: tokens.a });
  assert.equal(balances.json.balances.length, 1);
  assert.equal(balances.json.balances[0].balance_cents, 125000, "get_balances reads the latest snapshot");

  // The month's summary, with an own-account transfer excluded.
  await createTransaction(client, tokens.a, account.id, {
    date: "2026-12-05", amount_cents: -20000, description: "Move to savings", category: "transfer", is_transfer: true,
  });
  const summary = await client.mcpCall(tokens.a, "get_spending_summary", { from: "2026-12-01", to: "2026-12-31" });
  const byCategory = Object.fromEntries(summary.categories.map((c) => [c.category, c]));
  assert.equal(byCategory.groceries.spending_cents, 1250);
  assert.equal(byCategory.home.spending_cents, 4599);
  assert.equal(byCategory.income.income_cents, 250000);
  assert.equal(byCategory.transfer, undefined, "transfers are excluded by default");
  assert.equal(summary.totals.transaction_count, 3);
  const withTransfers = await client.mcpCall(tokens.a, "get_spending_summary", { from: "2026-12-01", to: "2026-12-31", include_transfers: true });
  assert.equal(withTransfers.totals.spending_cents, 1250 + 4599 + 20000, "include_transfers brings the transfer back");
});

test("expenses: a re-sync reflects a source-side edit and a removal, and revives a re-reported row", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: FEED_BATCH(account.id) },
  });

  const edited = FEED_BATCH(account.id);
  edited[0] = { ...edited[0], amount_cents: -5000 };
  const resync = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: edited },
  });
  assert.deepEqual(
    { created: resync.json.created, updated: resync.json.updated, removed: resync.json.removed, unchanged: resync.json.unchanged },
    { created: 0, updated: 1, removed: 0, unchanged: 1 },
  );
  const list = await client.req("GET", "/api/v1/expenses/transactions?source=import", { token: tokens.a });
  const hw = list.json.transactions.find((t) => t.external_id === "txn-001");
  assert.equal(hw.amount_cents, -5000, "the row updated in place, same id");
  const idsBefore = list.json.transactions.map((t) => t.id).sort();

  const removal = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", removed_external_ids: ["txn-001"] },
  });
  assert.equal(removal.json.removed, 1);
  const afterRemoval = await client.req("GET", "/api/v1/expenses/transactions", { token: tokens.a });
  assert.deepEqual(afterRemoval.json.transactions.map((t) => t.external_id), ["txn-002"]);

  const revived = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: [FEED_BATCH(account.id)[0]] },
  });
  assert.equal(revived.json.updated, 1, "a re-reported row revives and counts as updated");
  const final = await client.req("GET", "/api/v1/expenses/transactions?source=import", { token: tokens.a });
  assert.deepEqual(final.json.transactions.map((t) => t.id).sort(), idsBefore, "the revive kept the original row id");
  assert.equal(final.json.transactions.find((t) => t.external_id === "txn-001").amount_cents, -4599);
});

test("expenses: imported rows refuse manual edit and delete; manual rows accept both", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: FEED_BATCH(account.id) },
  });
  const list = await client.req("GET", "/api/v1/expenses/transactions?source=import", { token: tokens.a });
  const imported = list.json.transactions[0];

  const edit = await client.req("PATCH", `/api/v1/expenses/transactions/${imported.id}`, {
    token: tokens.a, body: { amount_cents: -1 },
  });
  assert.equal(edit.status, 400);
  assert.equal(edit.json.error.code, "imported_read_only");
  assert.match(edit.json.error.message, /re-sync/);
  const del = await client.req("DELETE", `/api/v1/expenses/transactions/${imported.id}`, { token: tokens.a });
  assert.equal(del.status, 400);
  assert.equal(del.json.error.code, "imported_read_only");
  const mcpEdit = await client.mcp(tokens.a, "tools/call", { name: "update_transaction", arguments: { id: imported.id, amount_cents: -1 } });
  assert.equal(mcpEdit.json.result.isError, true);
  assert.equal(mcpEdit.json.result.structuredContent.error.code, "imported_read_only");

  const manual = await createTransaction(client, tokens.a, account.id);
  const okEdit = await client.req("PATCH", `/api/v1/expenses/transactions/${manual.id}`, {
    token: tokens.a, body: { amount_cents: -1300 },
  });
  assert.equal(okEdit.status, 200);
  const okDel = await client.req("DELETE", `/api/v1/expenses/transactions/${manual.id}`, { token: tokens.a });
  assert.equal(okDel.status, 200);
});

test("expenses: import batch guards — duplicates and foreign accounts fail before anything is written", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const mine = await createAccount(client, tokens.a);
  const theirs = await createAccount(client, tokens.b);

  const dup = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a,
    body: { source_name: "testsource", transactions: [FEED_BATCH(mine.id)[0], FEED_BATCH(mine.id)[0]] },
  });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error.message, /duplicate external_id/);

  const foreign = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "testsource", transactions: FEED_BATCH(theirs.id) },
  });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.json.error.code, "account_not_found");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 0, "the failed imports wrote nothing");
});

test("expenses: two concurrent identical imports — neither 500s, the rows are created exactly once", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = { source_name: "testsource", transactions: FEED_BATCH(account.id) };
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/expenses/transactions/import", { token: tokens.a, body }),
    client.req("POST", "/api/v1/expenses/transactions/import", { token: tokens.a, body }),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal(r1.json.created + r2.json.created, 2, "exactly one call created the rows");
  assert.equal(r1.json.unchanged + r2.json.unchanged, 2, "the other call counted them unchanged");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ? AND source = 'import'", users.a.id);
  assert.equal(rows[0].n, 2, "exactly the created rows exist");
});

test("expenses: two concurrent identical stream imports — neither 500s, the rows are created exactly once", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = {
    source_name: "testsource",
    streams: [{
      external_id: "str-1", name: "Streaming Service", account_id: account.id, amount_cents: -1599,
      cadence: "monthly", category: "subscriptions", last_seen_date: "2026-12-01", next_expected_date: "2027-01-01",
    }],
  };
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/expenses/recurring-streams/import", { token: tokens.a, body }),
    client.req("POST", "/api/v1/expenses/recurring-streams/import", { token: tokens.a, body }),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal(r1.json.created + r2.json.created, 1, "exactly one call created the stream");
  assert.equal(r1.json.unchanged + r2.json.unchanged, 1, "the other call counted it unchanged");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_recurring_streams WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 1, "exactly the created row exists");
});

test("expenses: an import whose batch loses the insert race re-runs and reports the winner's rows unchanged", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = { source_name: "testsource", transactions: FEED_BATCH(account.id) };
  let winner;
  const loserDb = racingBatchDb(db, async () => {
    winner = await importTransactionsHandler({ db, user: users.a }, body);
  });
  const loser = await importTransactionsHandler({ db: loserDb, user: users.a }, body);
  assert.equal(winner.body.created, 2);
  assert.equal(loser.status, 200, "the lost race is not a 500");
  assert.deepEqual(
    { created: loser.body.created, updated: loser.body.updated, removed: loser.body.removed, unchanged: loser.body.unchanged },
    { created: 0, updated: 0, removed: 0, unchanged: 2 },
    "the re-run counts the winner's rows as unchanged",
  );
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ? AND source = 'import'", users.a.id);
  assert.equal(rows[0].n, 2, "exactly the created rows exist");
});

test("expenses: a stream import whose batch loses the insert race re-runs and reports the winner's rows unchanged", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = {
    source_name: "testsource",
    streams: [{
      external_id: "str-1", name: "Streaming Service", account_id: account.id, amount_cents: -1599,
      cadence: "monthly", category: "subscriptions", last_seen_date: "2026-12-01", next_expected_date: "2027-01-01",
    }],
  };
  let winner;
  const loserDb = racingBatchDb(db, async () => {
    winner = await importStreamsHandler({ db, user: users.a }, body);
  });
  const loser = await importStreamsHandler({ db: loserDb, user: users.a }, body);
  assert.equal(winner.body.created, 1);
  assert.equal(loser.status, 200, "the lost race is not a 500");
  assert.equal(loser.body.created, 0);
  assert.equal(loser.body.unchanged, 1);
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_recurring_streams WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 1, "exactly the created row exists");
});

test("expenses: a maximum-size import — 500 items plus 500 removals — applies in one call", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  // Handler level, not HTTP: MAX_BODY_BYTES (64 KiB) caps any request
  // body, and 500 schema-valid items cannot fit under it, so the
  // max-size batch is exercised against the handler both surfaces
  // share. What is pinned is the import itself at the documented
  // cap: counts, and the final row state.
  const ctx = { db, user: users.a };
  const mk = (prefix, i) => ({
    external_id: `${prefix}-${i}`, account_id: account.id, date: "2026-12-02",
    amount_cents: -100 - i, description: `row ${i}`, category: "misc",
  });
  const first = Array.from({ length: 500 }, (_, i) => mk("old", i));
  const seed = await importTransactionsHandler(ctx, { source_name: "bigsource", transactions: first });
  assert.equal(seed.status, 200);
  assert.equal(seed.body.created, 500);
  const second = Array.from({ length: 500 }, (_, i) => mk("new", i));
  const r = await importTransactionsHandler(ctx, {
    source_name: "bigsource", transactions: second, removed_external_ids: first.map((t) => t.external_id),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(
    { created: r.body.created, updated: r.body.updated, removed: r.body.removed, unchanged: r.body.unchanged },
    { created: 500, updated: 0, removed: 500, unchanged: 0 },
  );
  const live = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ? AND deleted_at IS NULL", users.a.id);
  assert.equal(live[0].n, 500, "the new batch is live and the removed batch is gone");
});

test("expenses: a large transaction import writes as one atomic batch() call", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const sizes = [];
  const countingDb = countingBatchDb(db, sizes);
  const items = Array.from({ length: 250 }, (_, i) => ({
    external_id: `bulk-${i}`, account_id: account.id, date: "2026-12-02",
    amount_cents: -100 - i, description: `row ${i}`, category: "misc",
  }));
  const r = await importTransactionsHandler({ db: countingDb, user: users.a }, { source_name: "bulksource", transactions: items });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, 250);
  assert.deepEqual(sizes, [250], "250 statements land as a single batch() call — the import applies atomically or not at all");
});

test("expenses: a large stream import writes as one atomic batch() call", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const sizes = [];
  const countingDb = countingBatchDb(db, sizes);
  const streams = Array.from({ length: 150 }, (_, i) => ({
    external_id: `bulk-str-${i}`, name: `Service ${i}`, account_id: account.id, amount_cents: -999,
    cadence: "monthly", category: "subscriptions",
  }));
  const r = await importStreamsHandler({ db: countingDb, user: users.a }, { source_name: "bulksource", streams });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, 150);
  assert.deepEqual(sizes, [150], "150 statements land as a single batch() call — the import applies atomically or not at all");
});

test("expenses: a failed import batch writes nothing — the error propagates and no rows land", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const boom = new Error("D1_ERROR: a transient failure, not a unique violation");
  const calls = { count: 0 };
  const failingDb = failingBatchDb(db, boom, calls);
  const items = Array.from({ length: 250 }, (_, i) => ({
    external_id: `fail-${i}`, account_id: account.id, date: "2026-12-02",
    amount_cents: -100 - i, description: `row ${i}`, category: "misc",
  }));
  await assert.rejects(
    importTransactionsHandler({ db: failingDb, user: users.a }, { source_name: "failfeed", transactions: items }),
    (err) => err === boom,
    "a non-unique batch failure is not swallowed or retried into a partial import",
  );
  assert.equal(calls.count, 1, "the import made exactly one batch() call");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 0, "the failed import wrote zero rows — atomic means all or nothing");
});

test("expenses: an import over the 64 KiB body cap is a 413 over HTTP, and one that fits succeeds", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  // The documented caller behavior at the platform body limit: the
  // schema allows 500 items, but request bodies are capped at
  // MAX_BODY_BYTES (64 KiB), so a large sync must be split into
  // batches that fit. These two calls pin both sides of that line.
  const fits = Array.from({ length: 150 }, (_, i) => ({
    external_id: `http-${i}`, account_id: account.id, date: "2026-12-02",
    amount_cents: -100 - i, description: "Weekly grocery run at the neighborhood market", category: "groceries",
  }));
  const ok = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "httpsource", transactions: fits },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.created, 150);

  const tooBig = Array.from({ length: 200 }, (_, i) => ({
    external_id: `http-big-${i}`, account_id: account.id, date: "2026-12-02",
    amount_cents: -100 - i, description: "x".repeat(450), category: "groceries",
  }));
  const over = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "httpsource", transactions: tooBig },
  });
  assert.equal(over.status, 413);
  assert.equal(over.json.error.code, "payload_too_large");
});

// ---------- balance snapshots ----------

test("expenses: record_balance_snapshot's import form upserts with honest counts", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const snap = { account_id: account.id, balance_cents: 75000, captured_at: "2026-12-05T08:00:00.000Z", source_name: "testsource", external_id: "bal-1" };

  const created = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body: snap });
  assert.equal(created.status, 201);
  assert.deepEqual(
    { created: created.json.created, updated: created.json.updated, unchanged: created.json.unchanged },
    { created: 1, updated: 0, unchanged: 0 },
  );
  assert.equal(created.json.snapshot.source, "import");

  const again = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body: snap });
  assert.equal(again.status, 200);
  assert.equal(again.json.unchanged, 1);
  assert.equal(again.json.snapshot.id, created.json.snapshot.id, "unchanged means the same row");

  const changed = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { ...snap, balance_cents: 76000 },
  });
  assert.equal(changed.json.updated, 1);
  assert.equal(changed.json.snapshot.balance_cents, 76000);
  assert.equal(changed.json.snapshot.id, created.json.snapshot.id, "updated in place");

  const half = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: 1, source_name: "testsource" },
  });
  assert.equal(half.status, 400, "source_name without external_id is a 400");

  const balances = await client.req("GET", "/api/v1/expenses/balances", { token: tokens.a });
  assert.equal(balances.json.balances[0].balance_cents, 76000);
  assert.equal(balances.json.balances[0].source, "import");
});

test("expenses: record_balance_snapshot rejects empty source_name / external_id instead of keying on them", async () => {
  const { client, tokens } = await setupExpenses();
  const a = await createAccount(client, tokens.a);
  const b = await createAccount(client, tokens.a, { name: "Second" });
  // "" is neither undefined nor null, so without minLength the call
  // took the import form with the key ("", ""): a snapshot posted
  // for one account then matched and moved the other's row. Empty
  // (or whitespace-only) source keys are a 400 on both surfaces.
  for (const bad of [
    { source_name: "", external_id: "" },
    { source_name: " ", external_id: " " },
    { source_name: "", external_id: "bal-1" },
  ]) {
    const r = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
      token: tokens.a, body: { account_id: a.id, balance_cents: 100, ...bad },
    });
    assert.equal(r.status, 400, JSON.stringify(bad));
    const m = await client.mcp(tokens.a, "tools/call", {
      name: "record_balance_snapshot", arguments: { account_id: b.id, balance_cents: 200, ...bad },
    });
    assert.equal(m.json.error.code, -32602, JSON.stringify(bad));
    assert.match(m.json.error.message, /source_name|external_id/);
  }
  const balances = await client.req("GET", "/api/v1/expenses/balances", { token: tokens.a });
  assert.ok(balances.json.balances.every((x) => x.balance_cents === null), "no snapshot row was written by the rejected calls");
});

test("expenses: cents fields are bounded so values stay exact and sums cannot overflow", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  // Past Number.MAX_SAFE_INTEGER a JSON number no longer round-trips
  // exactly, and a few rows near the int64 limit make SQLite SUM()
  // overflow, 500ing get_spending_summary for the whole range —
  // permanently, when the row is imported and cannot be deleted by
  // hand. Every *_cents schema in the module is bounded to ±1e12.
  const tooBig = 2e12;
  const rest = await client.req("POST", "/api/v1/expenses/transactions", {
    token: tokens.a, body: { account_id: account.id, date: "2026-12-02", amount_cents: tooBig, description: "too big", category: "misc" },
  });
  assert.equal(rest.status, 400);
  const mcp = await client.mcp(tokens.a, "tools/call", {
    name: "create_transaction", arguments: { account_id: account.id, date: "2026-12-02", amount_cents: -tooBig, description: "too big", category: "misc" },
  });
  assert.equal(mcp.json.error.code, -32602);
  const snap = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: tooBig },
  });
  assert.equal(snap.status, 400);

  const imp = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "boundssource", transactions: [
      { external_id: "b-1", account_id: account.id, date: "2026-12-02", amount_cents: -999999999999, description: "huge but in range", category: "misc" },
    ] },
  });
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  const summary = await client.req("GET", "/api/v1/expenses/summary?from=2026-12-01&to=2026-12-31", { token: tokens.a });
  assert.equal(summary.status, 200);
});

test("expenses: an import-form snapshot re-sent without captured_at is unchanged and keeps its timestamp", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = { account_id: account.id, balance_cents: 75000, source_name: "testsource", external_id: "bal-nodate" };
  const created = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body });
  assert.equal(created.status, 201);
  assert.equal(created.json.created, 1);

  const again = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body });
  assert.equal(again.status, 200);
  assert.equal(again.json.unchanged, 1, "an omitted captured_at leaves the stored one in place");
  assert.equal(again.json.snapshot.id, created.json.snapshot.id);
  assert.equal(again.json.snapshot.captured_at, created.json.snapshot.captured_at, "captured_at did not move");
});

test("expenses: two concurrent import-form snapshots with the same key — one row, no 500", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = {
    account_id: account.id, balance_cents: 75000, captured_at: "2026-12-05T08:00:00.000Z",
    source_name: "testsource", external_id: "bal-race",
  };
  const [r1, r2] = await Promise.all([
    client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body }),
    client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201], "one create and one comparison against the winner's row");
  assert.equal(r1.json.created + r2.json.created, 1);
  assert.equal(r1.json.unchanged + r2.json.unchanged, 1);
  assert.equal(r1.json.snapshot.id, r2.json.snapshot.id, "both responses name the same row");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_balance_snapshots WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 1, "exactly one snapshot row exists");
});

test("expenses: an import-form snapshot whose insert loses the race compares against the winner's row", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = {
    account_id: account.id, balance_cents: 75000, captured_at: "2026-12-05T08:00:00.000Z",
    source_name: "testsource", external_id: "bal-race-det",
  };
  let winner;
  const loserDb = racingInsertDb(db, async () => {
    winner = await recordSnapshotHandler({ db, user: users.a }, body);
  });
  const loser = await recordSnapshotHandler({ db: loserDb, user: users.a }, body);
  assert.equal(winner.status, 201);
  assert.equal(loser.status, 200, "the lost race is not a 500");
  assert.equal(loser.body.unchanged, 1);
  assert.equal(loser.body.snapshot.id, winner.body.snapshot.id, "the loser reports the winner's row");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_balance_snapshots WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 1, "exactly one snapshot row exists");
});

test("expenses: captured_at must be an ISO 8601 timestamp, not any date-like string", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  for (const bad of ["12/07/2026", "Dec 7 2026", "2026-12-07 08:00:00", "2026-12-07T08:00:00", "2026-02-30T08:00:00Z",
    "2026-12-07T08:00:00+99:00", "2026-12-07T08:00:00+05:75", "2026-12-07T08:00:00+14:30"]) {
    const r = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
      token: tokens.a, body: { account_id: account.id, balance_cents: 100, captured_at: bad },
    });
    assert.equal(r.status, 400, `captured_at ${JSON.stringify(bad)} is rejected`);
    assert.equal(r.json.error.code, "validation_error");
    assert.match(r.json.error.message, /captured_at/);
  }
  const ok = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: 100, captured_at: "2026-12-07T08:00:00+01:00" },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.snapshot.captured_at, "2026-12-07T07:00:00.000Z", "an explicit offset normalizes to UTC");
  const edge = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: 100, captured_at: "2026-12-07T08:00:00+14:00" },
  });
  assert.equal(edge.status, 201, JSON.stringify(edge.json));
  assert.equal(edge.json.snapshot.captured_at, "2026-12-06T18:00:00.000Z", "the widest real offset, +14:00, is accepted and normalizes to UTC");
});

test("expenses: list_balance_snapshots bounds the capture day in America/Denver, not UTC", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  // 2026-12-07T05:30Z is 10:30 PM on Dec 6 in Denver.
  const snap = await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: 50000, captured_at: "2026-12-07T05:30:00.000Z" },
  });
  assert.equal(snap.status, 201);
  const onDec6 = await client.req("GET", `/api/v1/expenses/accounts/${account.id}/balance-snapshots?from=2026-12-06&to=2026-12-06`, { token: tokens.a });
  assert.equal(onDec6.json.snapshots.length, 1, "the snapshot belongs to Dec 6, its Denver day");
  const onDec7 = await client.req("GET", `/api/v1/expenses/accounts/${account.id}/balance-snapshots?from=2026-12-07&to=2026-12-07`, { token: tokens.a });
  assert.equal(onDec7.json.snapshots.length, 0, "and not to Dec 7, its UTC day");
});

test("expenses: a manual snapshot replays on its idempotency key even after the account is deleted", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const body = {
    account_id: account.id, balance_cents: 50000,
    captured_at: "2026-12-01T09:00:00.000Z", idempotency_key: "snap-key-1",
  };
  const first = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body });
  assert.equal(first.status, 201);
  assert.equal(first.json.idempotent_replay, false);
  const del = await client.req("DELETE", `/api/v1/expenses/accounts/${account.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  const replay = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.a, body });
  assert.equal(replay.status, 200, "the retry replays instead of 404ing on the deleted account");
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.snapshot.id, first.json.snapshot.id);
});

test("expenses: get_balances shows accounts with no snapshot as nulls", async () => {
  const { client, tokens } = await setupExpenses();
  await createAccount(client, tokens.a, { name: "Unreported Wallet", type: "cash" });
  const balances = await client.req("GET", "/api/v1/expenses/balances", { token: tokens.a });
  assert.deepEqual(balances.json.balances, [
    { account_id: balances.json.balances[0].account_id, balance_cents: null, captured_at: null, source: null },
  ]);
});

// ---------- recurring streams ----------

test("expenses: recurring streams — manual CRUD, filters, and the import upsert", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const created = await client.req("POST", "/api/v1/expenses/recurring-streams", {
    token: tokens.a,
    body: {
      name: "Paycheck", account_id: account.id, amount_cents: 250000, cadence: "biweekly",
      category: "income", last_seen_date: "2026-12-04", next_expected_date: "2026-12-18",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const stream = created.json.stream;
  assert.equal(stream.active, true);
  assert.equal(stream.source, "manual");

  const patched = await client.req("PATCH", `/api/v1/expenses/recurring-streams/${stream.id}`, {
    token: tokens.a, body: { active: false },
  });
  assert.equal(patched.json.stream.active, false);
  const activeOnly = await client.req("GET", "/api/v1/expenses/recurring-streams?active=true", { token: tokens.a });
  assert.deepEqual(activeOnly.json.streams, [], "the inactive stream filters out");
  const inactive = await client.req("GET", "/api/v1/expenses/recurring-streams?active=false", { token: tokens.a });
  assert.equal(inactive.json.streams.length, 1);

  const feedStreams = [{
    external_id: "str-1", name: "Streaming Service", account_id: account.id, amount_cents: -1599,
    cadence: "monthly", category: "subscriptions", last_seen_date: "2026-12-01", next_expected_date: "2027-01-01",
  }];
  const imp = await client.req("POST", "/api/v1/expenses/recurring-streams/import", {
    token: tokens.a, body: { source_name: "testsource", streams: feedStreams },
  });
  assert.deepEqual(
    { created: imp.json.created, updated: imp.json.updated, removed: imp.json.removed, unchanged: imp.json.unchanged },
    { created: 1, updated: 0, removed: 0, unchanged: 0 },
  );
  const impAgain = await client.req("POST", "/api/v1/expenses/recurring-streams/import", {
    token: tokens.a, body: { source_name: "testsource", streams: feedStreams },
  });
  assert.equal(impAgain.json.unchanged, 1, "re-running the stream import changes nothing");

  const importedRow = (await client.req("GET", "/api/v1/expenses/recurring-streams", { token: tokens.a }))
    .json.streams.find((s) => s.external_id === "str-1");
  const editImported = await client.req("PATCH", `/api/v1/expenses/recurring-streams/${importedRow.id}`, {
    token: tokens.a, body: { active: false },
  });
  assert.equal(editImported.status, 400);
  assert.equal(editImported.json.error.code, "imported_read_only");

  const del = await client.req("DELETE", `/api/v1/expenses/recurring-streams/${stream.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  const list = await client.req("GET", "/api/v1/expenses/recurring-streams", { token: tokens.a });
  assert.deepEqual(list.json.streams.map((s) => s.name), ["Streaming Service"]);
});

// ---------- summary ----------

test("expenses: list_recurring_streams rejects account_id: null instead of silently ignoring the filter", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  // Streams are the one entity whose account_id can really be NULL,
  // so a nullable filter type invited the reading "streams with no
  // account" while the handler treated null as no filter at all and
  // returned everything. The schema now matches list_transactions
  // (a plain id): null is a validation error on MCP, and REST never
  // could send it. Filtering by a real account still narrows.
  const mk = async (name, accountId) => {
    const r = await client.req("POST", "/api/v1/expenses/recurring-streams", {
      token: tokens.a, body: { name, account_id: accountId, amount_cents: -500, cadence: "monthly", category: "subscriptions" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  };
  await mk("Tied", account.id);
  await mk("Untied", null);

  const mcp = await client.mcp(tokens.a, "tools/call", { name: "list_recurring_streams", arguments: { account_id: null } });
  assert.equal(mcp.json.error.code, -32602);

  const filtered = await client.req("GET", `/api/v1/expenses/recurring-streams?account_id=${account.id}`, { token: tokens.a });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.json.streams.map((s) => s.name), ["Tied"]);
});

test("expenses: the summary splits spending and income per category and per account", async () => {
  const { client, tokens } = await setupExpenses();
  const a = await createAccount(client, tokens.a);
  const b = await createAccount(client, tokens.a, { name: "Card", type: "credit_card", last4: "5555" });
  await createTransaction(client, tokens.a, a.id, { amount_cents: -2000, category: "groceries" });
  await createTransaction(client, tokens.a, a.id, { amount_cents: 300000, description: "Payroll", category: "income" });
  await createTransaction(client, tokens.a, b.id, { amount_cents: -4500, description: "Dinner out", category: "dining" });
  await createTransaction(client, tokens.a, b.id, { date: "2026-11-15", amount_cents: -9999, description: "Last month", category: "dining" });

  const all = await client.req("GET", "/api/v1/expenses/summary?from=2026-12-01&to=2026-12-31", { token: tokens.a });
  assert.equal(all.status, 200);
  assert.deepEqual(all.json.totals, { spending_cents: 6500, income_cents: 300000, net_cents: 293500, transaction_count: 3 });
  assert.equal(all.json.account_id, null);

  const onlyB = await client.req("GET", `/api/v1/expenses/summary?from=2026-12-01&to=2026-12-31&account_id=${b.id}`, { token: tokens.a });
  assert.deepEqual(onlyB.json.totals, { spending_cents: 4500, income_cents: 0, net_cents: -4500, transaction_count: 1 });
  assert.deepEqual(onlyB.json.categories.map((c) => c.category), ["dining"], "the November row is out of range");
});

// ---------- idempotency ----------

test("expenses: creates replay on the same idempotency key and conflict on a different payload", async () => {
  const { client, tokens } = await setupExpenses();
  const body = { name: "Keyed Account", type: "savings", idempotency_key: "acct-key-1" };
  const first = await client.req("POST", "/api/v1/expenses/accounts", { token: tokens.a, body });
  assert.equal(first.status, 201);
  assert.equal(first.json.idempotent_replay, false);
  const replay = await client.req("POST", "/api/v1/expenses/accounts", { token: tokens.a, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent_replay, true);
  assert.equal(replay.json.account.id, first.json.account.id);
  const conflict = await client.req("POST", "/api/v1/expenses/accounts", {
    token: tokens.a, body: { ...body, name: "Different Name" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");
  const list = await client.req("GET", "/api/v1/expenses/accounts", { token: tokens.a });
  assert.equal(list.json.accounts.length, 1, "the replay created no second account");
});

// ---------- tenant isolation ----------

test("expenses: tenant isolation — user B cannot see or touch user A's money data", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const txn = await createTransaction(client, tokens.a, account.id);
  await client.req("POST", "/api/v1/expenses/balance-snapshots", {
    token: tokens.a, body: { account_id: account.id, balance_cents: 42000, captured_at: "2026-12-02T09:00:00.000Z" },
  });
  const stream = (await client.req("POST", "/api/v1/expenses/recurring-streams", {
    token: tokens.a, body: { name: "Rent", amount_cents: -150000, cadence: "monthly", category: "housing" },
  })).json.stream;

  // Each PATCH carries a field that operation actually accepts, so
  // the request reaches the tenant check instead of failing schema
  // validation first.
  for (const [method, path, body] of [
    ["GET", `/api/v1/expenses/accounts/${account.id}`, undefined],
    ["PATCH", `/api/v1/expenses/accounts/${account.id}`, { name: "hijack" }],
    ["DELETE", `/api/v1/expenses/accounts/${account.id}`, undefined],
    ["GET", `/api/v1/expenses/transactions/${txn.id}`, undefined],
    ["PATCH", `/api/v1/expenses/transactions/${txn.id}`, { amount_cents: -1 }],
    ["DELETE", `/api/v1/expenses/transactions/${txn.id}`, undefined],
    ["GET", `/api/v1/expenses/accounts/${account.id}/balance-snapshots`, undefined],
    ["PATCH", `/api/v1/expenses/recurring-streams/${stream.id}`, { name: "hijack" }],
    ["DELETE", `/api/v1/expenses/recurring-streams/${stream.id}`, undefined],
  ]) {
    const r = await client.req(method, path, { token: tokens.b, body });
    assert.equal(r.status, 404, `${method} ${path} as B`);
  }
  const bMcp = await client.mcp(tokens.b, "tools/call", { name: "get_account", arguments: { id: account.id } });
  assert.equal(bMcp.json.result.isError, true);
  assert.equal(bMcp.json.result.structuredContent.error.code, "account_not_found");

  assert.deepEqual((await client.req("GET", "/api/v1/expenses/accounts", { token: tokens.b })).json.accounts, []);
  assert.deepEqual((await client.req("GET", "/api/v1/expenses/transactions", { token: tokens.b })).json.transactions, []);
  assert.deepEqual((await client.req("GET", "/api/v1/expenses/balances", { token: tokens.b })).json.balances, []);
  const bSummary = await client.mcpCall(tokens.b, "get_spending_summary", { from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(bSummary.totals, { spending_cents: 0, income_cents: 0, net_cents: 0, transaction_count: 0 });

  const stillThere = await client.req("GET", `/api/v1/expenses/accounts/${account.id}`, { token: tokens.a });
  assert.equal(stillThere.status, 200);
  assert.equal(stillThere.json.account.name, "Everyday Checking");
});

test("expenses: tenant isolation on the write paths — B cannot write into A's accounts or read through them", async () => {
  const { client, tokens, db, users } = await setupExpenses();
  const aAccount = await createAccount(client, tokens.a);
  const bAccount = await createAccount(client, tokens.b, { name: "B Checking" });

  // B creating a transaction on A's account: 404, nothing written.
  const create = await client.req("POST", "/api/v1/expenses/transactions", {
    token: tokens.b,
    body: { account_id: aAccount.id, date: "2026-12-03", amount_cents: -100, description: "intrusion", category: "misc" },
  });
  assert.equal(create.status, 404);
  assert.equal(create.json.error.code, "account_not_found");
  const underA = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE account_id = ?", aAccount.id);
  assert.equal(underA[0].n, 0, "nothing was written under A's account");

  // B moving its own transaction into A's account via PATCH account_id.
  const bTxn = await createTransaction(client, tokens.b, bAccount.id);
  const move = await client.req("PATCH", `/api/v1/expenses/transactions/${bTxn.id}`, {
    token: tokens.b, body: { account_id: aAccount.id },
  });
  assert.equal(move.status, 404);
  assert.equal(move.json.error.code, "account_not_found");
  const bTxnAfter = await client.req("GET", `/api/v1/expenses/transactions/${bTxn.id}`, { token: tokens.b });
  assert.equal(bTxnAfter.json.transaction.account_id, bAccount.id, "the transaction stayed on B's account");

  // B posting balance snapshots naming A's account, in both forms.
  for (const body of [
    { account_id: aAccount.id, balance_cents: 1 },
    { account_id: aAccount.id, balance_cents: 1, source_name: "testsource", external_id: "bal-x" },
  ]) {
    const r = await client.req("POST", "/api/v1/expenses/balance-snapshots", { token: tokens.b, body });
    assert.equal(r.status, 404, JSON.stringify(body));
    assert.equal(r.json.error.code, "account_not_found");
  }

  // B creating or importing a recurring stream naming A's account.
  const stream = await client.req("POST", "/api/v1/expenses/recurring-streams", {
    token: tokens.b,
    body: { name: "Intrusion", account_id: aAccount.id, amount_cents: -100, cadence: "monthly", category: "misc" },
  });
  assert.equal(stream.status, 404);
  assert.equal(stream.json.error.code, "account_not_found");
  const streamImport = await client.req("POST", "/api/v1/expenses/recurring-streams/import", {
    token: tokens.b,
    body: {
      source_name: "testsource",
      streams: [{ external_id: "str-x", name: "Intrusion", account_id: aAccount.id, amount_cents: -100, cadence: "monthly", category: "misc" }],
    },
  });
  assert.equal(streamImport.status, 404);
  assert.equal(streamImport.json.error.code, "account_not_found");

  // B reading list and summary filtered by A's account: 404, not an
  // empty page.
  const list = await client.req("GET", `/api/v1/expenses/transactions?account_id=${aAccount.id}`, { token: tokens.b });
  assert.equal(list.status, 404);
  assert.equal(list.json.error.code, "account_not_found");
  const summary = await client.req("GET", `/api/v1/expenses/summary?from=2026-12-01&to=2026-12-31&account_id=${aAccount.id}`, { token: tokens.b });
  assert.equal(summary.status, 404);
  assert.equal(summary.json.error.code, "account_not_found");

  // Key collision: the source key is per-user, so B importing the same
  // source_name/external_id A already imported creates B's own row and
  // leaves A's row unchanged.
  const aImport = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { source_name: "sharedfeed", transactions: FEED_BATCH(aAccount.id) },
  });
  assert.equal(aImport.json.created, 2);
  const bImport = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.b,
    body: {
      source_name: "sharedfeed",
      transactions: [{
        external_id: "txn-001", account_id: bAccount.id, date: "2026-12-02",
        amount_cents: -111, description: "B's own row", category: "misc",
      }],
    },
  });
  assert.equal(bImport.status, 200, JSON.stringify(bImport.json));
  assert.equal(bImport.json.created, 1, "B's colliding key is B's own row, not a conflict or an update of A's");
  const aRows = await all(db, "SELECT * FROM exp_transactions WHERE user_id = ? AND source_name = 'sharedfeed' AND external_id = 'txn-001'", users.a.id);
  assert.equal(aRows.length, 1);
  assert.equal(aRows[0].amount_cents, -4599, "A's row is unchanged by B's import");
});

// ---------- gating ----------

test("expenses: a user without the module enabled gets tool_not_enabled and no tools", async () => {
  const { client, tokens } = await setupExpenses();
  const r = await client.req("GET", "/api/v1/expenses/accounts", { token: tokens.c });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "tool_not_enabled");
  const names = (await client.mcpList(tokens.c)).map((t) => t.name);
  assert.deepEqual(names.filter((n) => EXPENSE_TOOLS.includes(n)), []);
});

test("expenses: the seeded module:expenses flag ships dark — enablement alone is not enough", async () => {
  const s = await setup({ withSessions: true });
  const { client, tokens, db, users } = s;
  const flags = await client.req("GET", "/api/v1/flags", { token: tokens.a });
  assert.equal(flags.json.flags["module:expenses"], false);

  await registry.setEnabled(db, users.a.id, "expenses", true);
  const r = await client.req("GET", "/api/v1/expenses/accounts", { token: tokens.a });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "tool_not_enabled", "flag OFF gates the module even when enabled");
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.deepEqual(names.filter((n) => EXPENSE_TOOLS.includes(n)), []);

  await grantExpensesFlag(db, users.a.id);
  const on = await client.req("GET", "/api/v1/flags", { token: tokens.a });
  assert.equal(on.json.flags["module:expenses"], true);
  const ok = await client.req("GET", "/api/v1/expenses/accounts", { token: tokens.a });
  assert.equal(ok.status, 200, "a user target on the flag opens the module");
});

// ---------- account deletion ----------

test("expenses: userTables declares every exp_ table child-first, and account deletion cascades", async () => {
  const s = await setupExpenses();
  const { client, tokens, sessions, db, users } = s;
  const tables = registry.userTables();
  for (const t of ["exp_transactions", "exp_balance_snapshots", "exp_recurring_streams", "exp_accounts", "exp_idempotency"]) {
    assert.ok(tables.includes(t), `${t} is declared`);
  }
  assert.ok(
    tables.indexOf("exp_transactions") < tables.indexOf("exp_accounts")
      && tables.indexOf("exp_balance_snapshots") < tables.indexOf("exp_accounts")
      && tables.indexOf("exp_recurring_streams") < tables.indexOf("exp_accounts"),
    "children are declared before the accounts they reference",
  );

  const account = await createAccount(client, tokens.a);
  await createTransaction(client, tokens.a, account.id);
  const res = await client.req("DELETE", "/api/v1/account", { session: sessions.a });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  for (const table of ["exp_accounts", "exp_transactions", "exp_balance_snapshots", "exp_recurring_streams", "exp_idempotency"]) {
    const rows = await all(db, `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, users.a.id);
    assert.equal(rows[0].n, 0, `${table} has no rows for the deleted user`);
  }
});
