// GET /tools: Modules & tokens. Public shell (like /health and
// /auth/verify are public): the page itself contains no user data. Page
// JS loads the caller's modules and tokens from the account API in one
// of two ways, in order:
//   1. The browser session, when the user is signed in (the session
//      cookie rides along on same-origin fetches automatically; the
//      page never reads or writes it directly).
//   2. A bearer token pasted into the form or supplied in the URL
//      fragment (#token=..., which browsers never send to the server
//      and which the verify page's "Choose your tools" link supplies).
//      A token is READ-ONLY here (issue #39): the account endpoints
//      that change things (PATCH /api/v1/modules, /api/v1/tokens) accept
//      the browser session only.
// A pasted/fragment token is kept in a JS variable only — never stored
// anywhere. Without a session or a valid token the API returns 401 and
// the page just shows the paste field.

import { resolveSession } from "./sessions.js";
import { htmlPage, pageShell, scriptTag } from "./page-style.js";

export async function handleToolsPage(db, request) {
  const resolved = db && request ? await resolveSession(db, request) : null;
  return htmlPage(200, pageShell({
    title: "Toolbox — Modules & tokens",
    user: resolved?.user ?? null,
    current: "tools",
    content: `
<h1>Choose your tools</h1>
<p>Toolbox only exposes the tools you enable here. Enabled modules
appear in your assistant's tool list and their data endpoints open up;
disabled modules are completely hidden. You can change this at any
time.</p>
<div id="auth">
<p>If you are signed in on this browser, your tools load automatically
and you can change them here. A pasted access token can only
<em>view</em> your modules: turning modules on or off and creating or
revoking tokens need a signed-in browser (<a href="/connect">sign in</a>).
A pasted token is kept in this page's memory only — never stored, never
sent anywhere except the Toolbox API.</p>
<label class="field"><span>Access token</span>
<input id="token" type="text" size="60" autocomplete="off" spellcheck="false" class="mono"></label>
<p><button id="load" type="button">Load my tools</button></p>
</div>
<p id="status" role="alert" class="error-text"></p>
<div id="modules"></div>
<div id="tokens-section" hidden>
<h2>Access tokens</h2>
<p>Tokens let an assistant connect as you. A token is shown exactly
once, when created — if you lose one, revoke it and create another.</p>
<div id="tokens"></div>
<form id="create-token">
<div class="row">
<label>Label <input id="token-label" type="text" size="32" maxlength="80" placeholder="e.g. Claude on my laptop"></label>
<button type="submit">Create token</button>
</div>
</form>
<pre id="new-token" class="token-box" hidden></pre>
<p><button id="copy-token" type="button" hidden>Copy token</button></p>
</div>
${scriptTag("tools.js")}`,
  }));
}
