// Issue #90: two latent injection sinks are guarded by allowlists.
//   - countSince() interpolates a column name into SQL: only "email"
//     and "request_ip" are accepted, anything else throws.
//   - The /docs Markdown renderer emits <a href> only for https:,
//     root-relative and #fragment targets; anything else is plain text.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { run } from "../src/core/db.js";
import { countSince } from "../src/core/magic-links.js";
import { isSafeDocHref, renderMarkdown } from "../src/core/docs-page.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

async function freshDb() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  return db;
}

test("countSince counts by the allowlisted columns", async () => {
  const db = await freshDb();
  const now = new Date().toISOString();
  await run(
    db,
    `INSERT INTO core_magic_links (id, email, token_hash, created_at, expires_at, used_at, request_ip, next)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)`,
    crypto.randomUUID(), "count@example.com", "hash-1", now, now, "203.0.113.9",
  );
  const since = new Date(Date.now() - 60_000).toISOString();
  assert.equal(await countSince(db, "email", "count@example.com", since), 1);
  assert.equal(await countSince(db, "request_ip", "203.0.113.9", since), 1);
  assert.equal(await countSince(db, "email", "other@example.com", since), 0);
  assert.equal(await countSince(db, "request_ip", null, since), 0);
});

test("countSince throws for any column outside the allowlist", async () => {
  const db = await freshDb();
  const since = new Date().toISOString();
  for (const column of [
    "token_hash", "id", "EMAIL", " email", "email ", "1=1 OR email", "email = email --",
    "", undefined, null, 1,
  ]) {
    await assert.rejects(
      countSince(db, column, "x", since),
      /countSince: column not allowed/,
      `column ${JSON.stringify(column)}`,
    );
  }
  // The guard runs before the null-value short-circuit, so a bad column
  // never silently returns 0.
  await assert.rejects(countSince(db, "token_hash", null, since), /column not allowed/);
});

test("isSafeDocHref: https, root-relative and #fragment only", () => {
  for (const href of ["https://toolbox.txe.app/docs", "HTTPS://example.com", "/tools", "/", "#connect"]) {
    assert.equal(isSafeDocHref(href), true, href);
  }
  for (const href of [
    "javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "vbscript:x",
    "http://example.com", "mailto:someone@example.com", "//evil.example", "/\\evil.example",
    "relative/path", "evil.example", "", " javascript:alert(1)",
  ]) {
    assert.equal(isSafeDocHref(href), false, href);
  }
});

test("renderMarkdown keeps safe links and renders unsafe ones as plain text", () => {
  const html = renderMarkdown([
    "See [the docs](https://toolbox.txe.app/docs), [tools](/tools) and [below](#connect).",
    "Bad: [one](javascript:alert(1)) [two](JAVASCRIPT:alert(1)) [three](data:text/html,x)",
    "More: [four](//evil.example) [five](http://example.com) [six](mailto:a@example.com)",
  ].join("\n\n"));
  assert.ok(html.includes('<a href="https://toolbox.txe.app/docs">the docs</a>'));
  assert.ok(html.includes('<a href="/tools">tools</a>'));
  assert.ok(html.includes('<a href="#connect">below</a>'));
  for (const label of ["one", "two", "three", "four", "five", "six"]) {
    assert.ok(!new RegExp(`<a [^>]*>${label}</a>`).test(html), `${label} must not be a link`);
    assert.ok(html.includes(label), `${label} still shown as text`);
  }
  assert.ok(!/href="(?:javascript|data|http:|mailto|\/\/)/i.test(html), "no unsafe href emitted");
});
