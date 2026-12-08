// Expenses module: accounts, transactions, balance snapshots,
// recurring streams, the idempotent feed imports, the manual-vs-
// imported edit rule, tenant isolation, and the module:expenses flag
// gate the module ships behind (migration 0023 seeds the flag
// definition default OFF; a user target turns it on per user).
// All fixture data is neutral and invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { all, first, run } from "../src/core/db.js";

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
  assert.equal(txn.feed_name, null);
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
    token: tokens.a, body: { feed_name: "testfeed", transactions: FEED_BATCH(account.id) },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(
    { created: first.json.created, updated: first.json.updated, removed: first.json.removed, unchanged: first.json.unchanged },
    { created: 2, updated: 0, removed: 0, unchanged: 0 },
  );

  const second = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { feed_name: "testfeed", transactions: FEED_BATCH(account.id) },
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

test("expenses: a re-sync reflects a feed-side edit and a removal, and revives a re-reported row", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { feed_name: "testfeed", transactions: FEED_BATCH(account.id) },
  });

  const edited = FEED_BATCH(account.id);
  edited[0] = { ...edited[0], amount_cents: -5000 };
  const resync = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { feed_name: "testfeed", transactions: edited },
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
    token: tokens.a, body: { feed_name: "testfeed", removed_external_ids: ["txn-001"] },
  });
  assert.equal(removal.json.removed, 1);
  const afterRemoval = await client.req("GET", "/api/v1/expenses/transactions", { token: tokens.a });
  assert.deepEqual(afterRemoval.json.transactions.map((t) => t.external_id), ["txn-002"]);

  const revived = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { feed_name: "testfeed", transactions: [FEED_BATCH(account.id)[0]] },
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
    token: tokens.a, body: { feed_name: "testfeed", transactions: FEED_BATCH(account.id) },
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
    body: { feed_name: "testfeed", transactions: [FEED_BATCH(mine.id)[0], FEED_BATCH(mine.id)[0]] },
  });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error.message, /duplicate external_id/);

  const foreign = await client.req("POST", "/api/v1/expenses/transactions/import", {
    token: tokens.a, body: { feed_name: "testfeed", transactions: FEED_BATCH(theirs.id) },
  });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.json.error.code, "account_not_found");
  const rows = await all(db, "SELECT COUNT(*) AS n FROM exp_transactions WHERE user_id = ?", users.a.id);
  assert.equal(rows[0].n, 0, "the failed imports wrote nothing");
});

// ---------- balance snapshots ----------

test("expenses: record_balance_snapshot's import form upserts with honest counts", async () => {
  const { client, tokens } = await setupExpenses();
  const account = await createAccount(client, tokens.a);
  const snap = { account_id: account.id, balance_cents: 75000, captured_at: "2026-12-05T08:00:00.000Z", feed_name: "testfeed", external_id: "bal-1" };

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
    token: tokens.a, body: { account_id: account.id, balance_cents: 1, feed_name: "testfeed" },
  });
  assert.equal(half.status, 400, "feed_name without external_id is a 400");

  const balances = await client.req("GET", "/api/v1/expenses/balances", { token: tokens.a });
  assert.equal(balances.json.balances[0].balance_cents, 76000);
  assert.equal(balances.json.balances[0].source, "import");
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
    token: tokens.a, body: { feed_name: "testfeed", streams: feedStreams },
  });
  assert.deepEqual(
    { created: imp.json.created, updated: imp.json.updated, removed: imp.json.removed, unchanged: imp.json.unchanged },
    { created: 1, updated: 0, removed: 0, unchanged: 0 },
  );
  const impAgain = await client.req("POST", "/api/v1/expenses/recurring-streams/import", {
    token: tokens.a, body: { feed_name: "testfeed", streams: feedStreams },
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
