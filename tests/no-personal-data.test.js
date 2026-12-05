// Guard for issue #68: the repository is public, so no committed file
// may carry a personal email address. ADMIN_EMAIL in particular is a
// Worker secret (`wrangler secret put ADMIN_EMAIL`), never a [vars]
// entry: wrangler prints every var in the deploy log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Consumer mail providers: an address at one of these is personal.
const PERSONAL = /[A-Za-z0-9._%+-]+@(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|proton|protonmail|pm|aol|gmx)\.[a-z.]{2,}/i;

function trackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0").filter(Boolean);
}

test("no committed file contains a personal email address", () => {
  const hits = [];
  for (const file of trackedFiles()) {
    let text;
    try { text = readFileSync(new URL(file, `file://${ROOT}`), "utf8"); } catch { continue; }
    const m = PERSONAL.exec(text);
    if (m) hits.push(`${file}: ${m[0].replace(/^[^@]+/, "***")}`);
  }
  assert.deepEqual(hits, [], "personal email addresses must not be committed");
});

test("ADMIN_EMAIL is never a committed wrangler var", () => {
  for (const file of ["wrangler.toml.template", "wrangler.staging.toml.template", "wrangler.toml"]) {
    let text;
    try { text = readFileSync(new URL(file, `file://${ROOT}`), "utf8"); } catch { continue; }
    assert.doesNotMatch(text, /^\s*ADMIN_EMAIL\s*=/m, `${file}: ADMIN_EMAIL must be a Worker secret`);
  }
});
