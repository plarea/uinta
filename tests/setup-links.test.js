// "Set up with your AI" deep links (issue #156): the shared helper is
// the single source of the setup prompt for the invite email and the
// /connect page. The prompt text is pinned verbatim (it is what the
// user's assistant will be asked to do), and every built href must
// decode back to exactly that prompt — the prompt contains URLs with
// their own characters, so a raw (unencoded) paste would break the
// outer link.

import { test } from "node:test";
import assert from "node:assert/strict";
import { SETUP_LINKS, SETUP_MUSE_LINE, SETUP_MUSE_PAYLOAD, SETUP_PROMPT } from "../src/core/setup-links.js";

const EXPECTED_PROMPT =
  "Help me connect to Toolbox, a personal tools service for AI assistants. " +
  "Read the setup guide at https://toolbox.txe.app/llms.txt and walk me " +
  "through adding its MCP server (https://toolbox.txe.app/mcp) to this " +
  "app, step by step. When I am connected, verify it works by listing " +
  "my enabled modules.";

test("setup prompt: exact text from the issue", () => {
  assert.equal(SETUP_PROMPT, EXPECTED_PROMPT);
});

test("setup Muse line: exact text from the issue", () => {
  assert.equal(
    SETUP_MUSE_LINE,
    "On Muse? Just tell it: Connect me to Toolbox at toolbox.txe.app/mcp " +
      "— it will set the connection up and ask you to sign in.",
  );
});

test("setup Muse payload: the bare copy-paste instruction, verbatim", () => {
  assert.equal(
    SETUP_MUSE_PAYLOAD,
    "Connect me to Toolbox at toolbox.txe.app/mcp — it will set the " +
      "connection up and ask you to sign in.",
  );
  // The display line is the payload plus its framing, so what the Copy
  // button puts on the clipboard is exactly what the line advertises.
  assert.ok(SETUP_MUSE_LINE.endsWith(SETUP_MUSE_PAYLOAD), "the Muse line ends with the payload");
});

test("setup links: one per assistant, on the right origins", () => {
  assert.deepEqual(
    SETUP_LINKS.map(({ key, name, url }) => ({ key, name, origin: new URL(url).origin, path: new URL(url).pathname })),
    [
      { key: "claude", name: "Claude", origin: "https://claude.ai", path: "/new" },
      { key: "chatgpt", name: "ChatGPT", origin: "https://chatgpt.com", path: "/" },
      { key: "grok", name: "Grok", origin: "https://grok.com", path: "/" },
    ],
  );
});

test("setup links: the q parameter decodes back to the exact prompt", () => {
  for (const { name, url } of SETUP_LINKS) {
    assert.equal(new URL(url).searchParams.get("q"), EXPECTED_PROMPT, `${name} link round-trips`);
    // The raw href must carry the encoded form, never the prompt's own
    // characters (a literal "https://toolbox..." inside q= would mean
    // the prompt was pasted unencoded).
    assert.ok(url.includes(`?q=${encodeURIComponent(EXPECTED_PROMPT)}`), `${name} href is fully encoded`);
    assert.ok(!url.slice(url.indexOf("?q=") + 3).includes("https://"), `${name} href has no raw URL inside q`);
  }
});
