// Notes module: CRUD, REST/MCP parity, tenant isolation, search
// (including LIKE wildcard safety), tags normalization, idempotency,
// soft deletes, pagination, registry gating, and the module:notes
// flag gate the module ships behind (migration 0021 seeds the flag
// definition default OFF; a user target turns it on per user).

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { registry } from "../src/index.js";
import { all, first, run } from "../src/core/db.js";

const NOTE_TOOLS = ["create_note", "delete_note", "get_note", "list_notes", "search_notes", "update_note"];

// Turn the seeded module:notes flag on for one user, the way an
// owner user-target in /admin would.
async function grantNotesFlag(db, userId) {
  const flag = await first(db, "SELECT id FROM core_flags WHERE key = 'module:notes'");
  assert.ok(flag, "migration 0021 seeds the module:notes flag");
  await run(
    db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (?, 'user', ?, NULL, NULL, 1, ?)`,
    flag.id, userId, new Date().toISOString(),
  );
}

async function setupNotes() {
  const s = await setup({ withSessions: true });
  for (const u of [s.users.a, s.users.b]) {
    await registry.setEnabled(s.db, u.id, "notes", true);
    await grantNotesFlag(s.db, u.id);
  }
  // C: nothing enabled.
  return s;
}

async function createNote(client, token, body) {
  const r = await client.req("POST", "/api/v1/notes", { token, body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.note;
}

// ---------- CRUD + parity ----------

test("notes: create, get, update, delete happy path (REST)", async () => {
  const { client, tokens } = await setupNotes();
  const note = await createNote(client, tokens.a, {
    title: "Furnace filter size",
    body: "20x25x1, **buy the 3-pack**",
    tags: [" home ", "hvac", "home"],
  });
  assert.equal(note.title, "Furnace filter size");
  assert.equal(note.body, "20x25x1, **buy the 3-pack**");
  assert.deepEqual(note.tags, ["home", "hvac"], "tags are trimmed and de-duplicated");
  assert.equal(note.deleted_at, null);

  const got = await client.req("GET", `/api/v1/notes/${note.id}`, { token: tokens.a });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.note, note);

  const patched = await client.req("PATCH", `/api/v1/notes/${note.id}`, {
    token: tokens.a, body: { body: "20x25x1 MERV 11" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.note.body, "20x25x1 MERV 11");
  assert.equal(patched.json.note.title, "Furnace filter size", "untouched fields survive a partial update");
  assert.deepEqual(patched.json.note.tags, ["home", "hvac"]);

  const cleared = await client.req("PATCH", `/api/v1/notes/${note.id}`, {
    token: tokens.a, body: { tags: null, body: null },
  });
  assert.deepEqual(cleared.json.note.tags, [], "null clears tags");
  assert.equal(cleared.json.note.body, null, "null clears body");

  const del = await client.req("DELETE", `/api/v1/notes/${note.id}`, { token: tokens.a });
  assert.equal(del.status, 200);
  assert.ok(del.json.deleted.deleted_at);
  const after = await client.req("GET", `/api/v1/notes/${note.id}`, { token: tokens.a });
  assert.equal(after.status, 404);
  assert.equal(after.json.error.code, "note_not_found");
});

test("notes: MCP create is visible over REST and the tool list is exactly the six note tools", async () => {
  const { client, tokens } = await setupNotes();
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.deepEqual(names.filter((n) => NOTE_TOOLS.includes(n)).sort(), NOTE_TOOLS);

  const created = await client.mcpCall(tokens.a, "create_note", { title: "Via MCP", tags: ["meta"] });
  assert.equal(created.note.title, "Via MCP");
  const got = await client.req("GET", `/api/v1/notes/${created.note.id}`, { token: tokens.a });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.note.tags, ["meta"]);
});

test("notes: tools/list advertises the tags shape on create_note and update_note", async () => {
  const { client, tokens } = await setupNotes();
  const tools = await client.mcpList(tokens.a);
  // The advertised schema must tell clients building arguments from
  // inputSchema to send an array of strings: the typed array schema
  // plus the plain-words description.
  for (const name of ["create_note", "update_note"]) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `${name} is listed`);
    assert.equal(tool.inputSchema.properties.tags.description, "array of strings");
    assert.ok(
      tool.inputSchema.properties.tags.type.includes("array"),
      `${name} advertises tags as an array type`,
    );
  }
});

test("notes: the list query's ORDER BY is served by the 0021 index (no temp B-tree sort)", async () => {
  const { db, users } = await setupNotes();
  // The exact listNotes query shape: if the index ever stops covering
  // (user_id, deleted_at) + the created_at ordering, every page would
  // re-sort the user's live notes before applying LIMIT/OFFSET.
  const plan = await all(
    db,
    `EXPLAIN QUERY PLAN SELECT * FROM notes_notes WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?`,
    users.a.id, 50, 0,
  );
  const details = plan.map((r) => r.detail).join("\n");
  assert.ok(!details.includes("USE TEMP B-TREE FOR ORDER BY"), details);
});

test("notes: list is newest first and paginates", async () => {
  const { client, tokens } = await setupNotes();
  const n1 = await createNote(client, tokens.a, { title: "one" });
  const n2 = await createNote(client, tokens.a, { title: "two" });
  const n3 = await createNote(client, tokens.a, { title: "three" });

  const page1 = await client.req("GET", "/api/v1/notes?limit=2", { token: tokens.a });
  assert.equal(page1.status, 200);
  assert.deepEqual(page1.json.notes.map((n) => n.id), [n3.id, n2.id]);
  assert.ok(page1.json.next_cursor);
  const page2 = await client.req("GET", `/api/v1/notes?limit=2&cursor=${page1.json.next_cursor}`, { token: tokens.a });
  assert.deepEqual(page2.json.notes.map((n) => n.id), [n1.id]);
  assert.equal(page2.json.next_cursor, null);
});

test("notes: paging is stable when a note is edited between page fetches", async () => {
  const { client, tokens, db } = await setupNotes();
  const created = [];
  for (const title of ["one", "two", "three", "four", "five"]) {
    created.push(await createNote(client, tokens.a, { title: `stable ${title}`, body: "paging drill" }));
  }
  const [n1, n2, n3, n4, n5] = created;

  const page1 = await client.req("GET", "/api/v1/notes?limit=2", { token: tokens.a });
  assert.deepEqual(page1.json.notes.map((n) => n.id), [n5.id, n4.id]);

  // Edit a note that sits on page 2. List sorts on created_at, which
  // an edit never changes, so the edit must not move it. The PATCH
  // stamps updated_at from the wall clock; at millisecond resolution
  // that can tie with the creates, so bump the stored value directly
  // to make this note unambiguously the most recently updated one —
  // under the old updated_at sort it would jump to position 0 and
  // page 2 would repeat n4 instead of starting at n3.
  const patched = await client.req("PATCH", `/api/v1/notes/${n3.id}`, {
    token: tokens.a, body: { body: "paging drill, edited" },
  });
  assert.equal(patched.status, 200);
  await run(db, "UPDATE notes_notes SET updated_at = ? WHERE id = ?", "2999-01-01T00:00:00.000Z", n3.id);

  const page2 = await client.req("GET", `/api/v1/notes?limit=2&cursor=${page1.json.next_cursor}`, { token: tokens.a });
  assert.deepEqual(page2.json.notes.map((n) => n.id), [n3.id, n2.id],
    "the edited note keeps its created-order slot: no duplicate, no skip");
  const page3 = await client.req("GET", `/api/v1/notes?limit=2&cursor=${page2.json.next_cursor}`, { token: tokens.a });
  assert.deepEqual(page3.json.notes.map((n) => n.id), [n1.id]);
  assert.equal(page3.json.next_cursor, null);

  // Same for search: fetch page 1 of the matches, edit a page-2
  // match (keeping it matching), and page 2 is exactly the remaining
  // matches in created order.
  const sPage1 = await client.req("GET", "/api/v1/notes?q=paging&limit=2", { token: tokens.a });
  assert.deepEqual(sPage1.json.notes.map((n) => n.id), [n5.id, n4.id]);
  const sPatched = await client.req("PATCH", `/api/v1/notes/${n2.id}`, {
    token: tokens.a, body: { title: "stable two, edited" },
  });
  assert.equal(sPatched.status, 200);
  await run(db, "UPDATE notes_notes SET updated_at = ? WHERE id = ?", "2999-06-01T00:00:00.000Z", n2.id);
  const sPage2 = await client.req("GET", `/api/v1/notes?q=paging&limit=2&cursor=${sPage1.json.next_cursor}`, { token: tokens.a });
  assert.deepEqual(sPage2.json.notes.map((n) => n.id), [n3.id, n2.id],
    "search paging is equally stable across an edit");
});

// ---------- search ----------

test("notes: search matches title, body and tags, case-insensitively", async () => {
  const { client, tokens } = await setupNotes();
  await createNote(client, tokens.a, { title: "Furnace filter size", body: "20x25x1" });
  await createNote(client, tokens.a, { title: "Shopping", body: "eggs and Furnace tape" });
  await createNote(client, tokens.a, { title: "Truck", body: "oil change", tags: ["furnace"] });
  await createNote(client, tokens.a, { title: "Unrelated", body: "nothing here" });

  const r = await client.req("GET", "/api/v1/notes?q=FURNACE", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.equal(r.json.notes.length, 3);
  const mcp = await client.mcpCall(tokens.a, "search_notes", { q: "furnace" });
  assert.equal(mcp.notes.length, 3, "MCP search agrees with REST");

  const none = await client.req("GET", "/api/v1/notes?q=zzz-no-match", { token: tokens.a });
  assert.deepEqual(none.json.notes, []);
});

test("notes: search treats % and _ as literals, not wildcards", async () => {
  const { client, tokens } = await setupNotes();
  await createNote(client, tokens.a, { title: "100% coverage plan" });
  await createNote(client, tokens.a, { title: "1000 items inventory" });
  await createNote(client, tokens.a, { title: "snake_case note" });

  const pct = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent("100%")}`, { token: tokens.a });
  assert.deepEqual(pct.json.notes.map((n) => n.title), ["100% coverage plan"]);
  const bare = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent("%")}`, { token: tokens.a });
  assert.deepEqual(bare.json.notes.map((n) => n.title), ["100% coverage plan"], "a bare % matches only a literal %");
  const under = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent("snake_case")}`, { token: tokens.a });
  assert.deepEqual(under.json.notes.map((n) => n.title), ["snake_case note"]);
  const underWild = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent("snakeXcase")}`, { token: tokens.a });
  assert.deepEqual(underWild.json.notes, [], "_ in the stored text is not matched by a different character");
});

test("notes: search finds non-ASCII text by its exact case", async () => {
  const { client, tokens } = await setupNotes();
  await createNote(client, tokens.a, { title: "Éclair recipe", body: "gateau" });
  await createNote(client, tokens.a, { title: "Plain cake", body: "sponge" });

  const r = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent("Éclair")}`, { token: tokens.a });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.notes.map((n) => n.title), ["Éclair recipe"],
    "an exact-case non-ASCII query finds the note (SQL LOWER() would not fold É)");
  const mcp = await client.mcpCall(tokens.a, "search_notes", { q: "Éclair" });
  assert.deepEqual(mcp.notes.map((n) => n.title), ["Éclair recipe"], "MCP search agrees with REST");
});

test("notes: search matches tag values, not the serialized tags JSON", async () => {
  const { client, tokens } = await setupNotes();
  await createNote(client, tokens.a, { title: "Plain note", body: "nothing special", tags: ["home"] });

  for (const q of ["[", "]", '"', '","']) {
    const r = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent(q)}`, { token: tokens.a });
    assert.deepEqual(r.json.notes, [], `q=${JSON.stringify(q)} matches JSON syntax only, so it must find nothing`);
  }

  await createNote(client, tokens.a, { title: "Bracket fan", body: "plain", tags: ["a[b"] });
  const hit = await client.req("GET", `/api/v1/notes?q=${encodeURIComponent("[")}`, { token: tokens.a });
  assert.deepEqual(hit.json.notes.map((n) => n.title), ["Bracket fan"],
    "a [ inside an actual tag value is still searchable");
});

test("notes: a whitespace-only search query is a 400 on REST and MCP", async () => {
  const { client, tokens } = await setupNotes();
  // The shared kernel checks minLength against the TRIMMED value, so
  // a whitespace-only q is rejected before the handler on both
  // surfaces; searchNotes also carries the same guard itself.
  const r = await client.req("GET", "/api/v1/notes?q=%20%20", { token: tokens.a });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "validation_error");
  assert.equal(r.json.error.message, "q must be non-empty");

  // Kernel rejections on MCP are JSON-RPC -32602 errors with the
  // same message (the pagination tests pin the same pairing).
  const mcpBad = await client.mcp(tokens.a, "tools/call", { name: "search_notes", arguments: { q: "  " } });
  assert.equal(mcpBad.json.error.code, -32602);
  assert.equal(mcpBad.json.error.message, "q must be non-empty");
});

test("notes: soft-deleted notes vanish from list and search", async () => {
  const { client, tokens } = await setupNotes();
  const note = await createNote(client, tokens.a, { title: "ephemeral furnace note" });
  await client.req("DELETE", `/api/v1/notes/${note.id}`, { token: tokens.a });
  const list = await client.req("GET", "/api/v1/notes", { token: tokens.a });
  assert.deepEqual(list.json.notes, []);
  const search = await client.req("GET", "/api/v1/notes?q=furnace", { token: tokens.a });
  assert.deepEqual(search.json.notes, []);
});

// ---------- validation ----------

test("notes: validation rejects bad creates identically on REST and MCP", async () => {
  const { client, tokens } = await setupNotes();
  for (const body of [
    {},
    { title: "" },
    { title: "x", tags: "not-an-array" },
    { title: "x", tags: [42] },
    { title: "x", tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
    { title: "x", tags: ["y".repeat(51)] },
    { title: "x", bogus: 1 },
  ]) {
    const r = await client.req("POST", "/api/v1/notes", { token: tokens.a, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, "validation_error");
  }
  const mcpBad = await client.mcp(tokens.a, "tools/call", { name: "create_note", arguments: { title: "x", tags: "nope" } });
  assert.equal(mcpBad.json.error.code, -32602);
  assert.equal(mcpBad.json.error.message, "tags must be an array or null");
});

test("notes: tag validation guards the update path on REST and MCP", async () => {
  const { client, tokens } = await setupNotes();
  const note = await createNote(client, tokens.a, { title: "Update target", tags: ["orig"] });

  // The kernel's array schema is the first guard against a non-array
  // tags value reaching the stored JSON, with normalizeTags() as the
  // semantic layer behind it. Each of these must be a 400 and must
  // leave the stored tags untouched.
  for (const tags of [
    "x",
    [42],
    {},
    Array.from({ length: 21 }, (_, i) => `t${i}`),
    ["y".repeat(51)],
  ]) {
    const r = await client.req("PATCH", `/api/v1/notes/${note.id}`, { token: tokens.a, body: { tags } });
    assert.equal(r.status, 400, JSON.stringify(tags));
    assert.equal(r.json.error.code, "validation_error");
  }
  const afterBad = await client.req("GET", `/api/v1/notes/${note.id}`, { token: tokens.a });
  assert.deepEqual(afterBad.json.note.tags, ["orig"], "rejected updates write nothing");

  const mcpBad = await client.mcp(tokens.a, "tools/call", {
    name: "update_note", arguments: { id: note.id, tags: "nope" },
  });
  assert.equal(mcpBad.json.error.code, -32602);
  assert.equal(mcpBad.json.error.message, "tags must be an array or null");

  const normalized = await client.req("PATCH", `/api/v1/notes/${note.id}`, {
    token: tokens.a, body: { tags: [" a ", "a"] },
  });
  assert.equal(normalized.status, 200);
  assert.deepEqual(normalized.json.note.tags, ["a"], "update trims and de-duplicates tags like create does");
  const afterGood = await client.req("GET", `/api/v1/notes/${note.id}`, { token: tokens.a });
  assert.deepEqual(afterGood.json.note.tags, ["a"]);
});

// ---------- idempotency ----------

test("notes: create is idempotent per key, and a changed payload conflicts", async () => {
  const { client, tokens, db, users } = await setupNotes();
  const body = { idempotency_key: "note-key-1", title: "Once only", tags: ["a"] };
  const first = await client.req("POST", "/api/v1/notes", { token: tokens.a, body });
  assert.equal(first.status, 201);
  assert.equal(first.json.idempotent_replay, false);
  const replay = await client.req("POST", "/api/v1/notes", { token: tokens.a, body });
  assert.equal(replay.json.note.id, first.json.note.id);
  assert.equal(replay.json.idempotent_replay, true);
  const rows = await all(db, "SELECT id FROM notes_notes WHERE user_id = ?", users.a.id);
  assert.equal(rows.length, 1, "the replay created no second note");

  const conflict = await client.req("POST", "/api/v1/notes", {
    token: tokens.a, body: { idempotency_key: "note-key-1", title: "Different" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");
});

test("notes: idempotency hashes the normalized payload, so raw-different tag retries replay", async () => {
  const { client, tokens, db, users } = await setupNotes();
  const first = await client.req("POST", "/api/v1/notes", {
    token: tokens.a,
    body: { idempotency_key: "note-key-norm", title: "Same stored note", tags: [" home ", "home"] },
  });
  assert.equal(first.status, 201);
  assert.deepEqual(first.json.note.tags, ["home"], "the stored tags are the normalized form");

  const retry = await client.req("POST", "/api/v1/notes", {
    token: tokens.a,
    body: { idempotency_key: "note-key-norm", title: "Same stored note", tags: ["home"] },
  });
  assert.equal(retry.status, 200, "raw tags differ but normalize identically: replay, not 409");
  assert.equal(retry.json.note.id, first.json.note.id);
  assert.equal(retry.json.idempotent_replay, true);
  const rows = await all(db, "SELECT id FROM notes_notes WHERE user_id = ?", users.a.id);
  assert.equal(rows.length, 1, "the retry created no second note");

  const invalid = await client.req("POST", "/api/v1/notes", {
    token: tokens.a,
    body: { idempotency_key: "note-key-norm", title: "Same stored note", tags: "not-an-array" },
  });
  assert.equal(invalid.status, 400, "an invalid-tags retry against a used key is the 400, not a 409");
  assert.equal(invalid.json.error.code, "validation_error");
});

// ---------- tenant isolation ----------

test("notes: user B cannot see or change user A's notes", async () => {
  const { client, tokens } = await setupNotes();
  const note = await createNote(client, tokens.a, { title: "A private furnace note", tags: ["secret"] });

  for (const method of ["GET", "PATCH", "DELETE"]) {
    const r = await client.req(method, `/api/v1/notes/${note.id}`, {
      token: tokens.b, body: method === "PATCH" ? { title: "hijacked" } : undefined,
    });
    assert.equal(r.status, 404, `${method} by B`);
    assert.equal(r.json.error.code, "note_not_found");
  }
  const bList = await client.req("GET", "/api/v1/notes", { token: tokens.b });
  assert.deepEqual(bList.json.notes, []);
  const bSearch = await client.req("GET", "/api/v1/notes?q=furnace", { token: tokens.b });
  assert.deepEqual(bSearch.json.notes, []);
  const bMcp = await client.mcp(tokens.b, "tools/call", { name: "get_note", arguments: { id: note.id } });
  assert.equal(bMcp.json.result.isError, true);
  assert.equal(bMcp.json.result.structuredContent.error.code, "note_not_found");

  const stillThere = await client.req("GET", `/api/v1/notes/${note.id}`, { token: tokens.a });
  assert.equal(stillThere.status, 200);
  assert.equal(stillThere.json.note.title, "A private furnace note");
});

// ---------- gating ----------

test("notes: a user without the module enabled gets tool_not_enabled and no tools", async () => {
  const { client, tokens } = await setupNotes();
  const r = await client.req("GET", "/api/v1/notes", { token: tokens.c });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "tool_not_enabled");
  const names = (await client.mcpList(tokens.c)).map((t) => t.name);
  assert.deepEqual(names.filter((n) => NOTE_TOOLS.includes(n)), []);
});

test("notes: the seeded module:notes flag ships dark — enablement alone is not enough", async () => {
  const s = await setup({ withSessions: true });
  const { client, tokens, db, users } = s;
  // The flag definition exists, default OFF, before anyone touches it.
  const flags = await client.req("GET", "/api/v1/flags", { token: tokens.a });
  assert.equal(flags.json.flags["module:notes"], false);

  await registry.setEnabled(db, users.a.id, "notes", true);
  const r = await client.req("GET", "/api/v1/notes", { token: tokens.a });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "tool_not_enabled", "flag OFF gates the module even when enabled");
  const names = (await client.mcpList(tokens.a)).map((t) => t.name);
  assert.deepEqual(names.filter((n) => NOTE_TOOLS.includes(n)), []);

  await grantNotesFlag(db, users.a.id);
  const on = await client.req("GET", "/api/v1/flags", { token: tokens.a });
  assert.equal(on.json.flags["module:notes"], true);
  const ok = await client.req("GET", "/api/v1/notes", { token: tokens.a });
  assert.equal(ok.status, 200, "a user target on the flag opens the module");
});

// ---------- account deletion ----------

test("notes: account deletion cascades to the notes tables", async () => {
  const s = await setupNotes();
  const { client, tokens, sessions, db, users } = s;
  await createNote(client, tokens.a, { title: "will be deleted with the account" });
  assert.ok(registry.userTables().includes("notes_notes"));
  assert.ok(registry.userTables().includes("notes_idempotency"));

  const res = await client.req("DELETE", "/api/v1/account", { session: sessions.a });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  for (const table of ["notes_notes", "notes_idempotency"]) {
    const rows = await all(db, `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, users.a.id);
    assert.equal(rows[0].n, 0, `${table} has no rows for the deleted user`);
  }
});
