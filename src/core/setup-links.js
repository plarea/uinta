// "Set up with your AI" deep links (issue #156): one-click links that
// open the user's own assistant with a prefilled prompt asking it to
// walk them through connecting Toolbox. Claude, ChatGPT, and Grok all
// accept a prompt in a `?q=` parameter (Gemini has no working prefill
// and is excluded). These schemes are undocumented and may change, so
// they are a convenience layer only — the manual instructions stay
// everywhere these links appear.
//
// The prompt is the single source of truth, shared by the invite email
// and the /connect page so the two cannot drift. It is short,
// self-contained, and carries only setup guidance for this service;
// the whole prompt is encodeURIComponent-encoded because it contains
// URLs whose own characters would otherwise break the outer link.

export const SETUP_PROMPT =
  "Help me connect to Toolbox, a personal tools service for AI assistants. " +
  "Read the setup guide at https://toolbox.txe.app/llms.txt and walk me " +
  "through adding its MCP server (https://toolbox.txe.app/mcp) to this " +
  "app, step by step. When I am connected, verify it works by listing " +
  "my enabled modules.";

// Muse has no prefilled-prompt deep link, so instead of a fourth
// button both surfaces carry this one plain instruction line next to
// the three links (issue #156). The payload is the bare instruction a
// user pastes into Muse — the /connect Copy button copies exactly
// this, and the invite email presents it in a block that is easy to
// select and copy. The display line is built from the payload so the
// two cannot drift.
export const SETUP_MUSE_PAYLOAD =
  "Connect me to Toolbox at toolbox.txe.app/mcp — it will set the " +
  "connection up and ask you to sign in.";

export const SETUP_MUSE_LINE = `On Muse? Just tell it: ${SETUP_MUSE_PAYLOAD}`;

const ENCODED_PROMPT = encodeURIComponent(SETUP_PROMPT);

// Ordered as presented to users: [{ key, name, url }]. `name` is the
// assistant's display name; link labels are built as
// `Set up with ${name}` at the call sites.
export const SETUP_LINKS = [
  { key: "claude", name: "Claude", url: `https://claude.ai/new?q=${ENCODED_PROMPT}` },
  { key: "chatgpt", name: "ChatGPT", url: `https://chatgpt.com/?q=${ENCODED_PROMPT}` },
  { key: "grok", name: "Grok", url: `https://grok.com/?q=${ENCODED_PROMPT}` },
];
