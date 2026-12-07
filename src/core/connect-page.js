// GET /connect: the account page. Server-rendered in the shared page
// shell (core/page-style.js) — no framework, no build step, no
// external assets.
//
//   - With a valid session cookie (core/sessions.js) it renders the
//     account view: the user's email, module toggles (wired to
//     GET/PATCH /api/v1/modules via cookie auth), their API tokens with
//     revoke buttons, and a create-token form (the new token is shown
//     exactly once). This is also where an OAuth sign-in lands when the
//     user is not signed in: the authorize handler redirects here with
//     the authorize URL as the continuation.
//   - Without a session it renders an email form that requests a
//     magic link with next=<continuation or /connect>, then shows the
//     generic "check your email" state. The magic-link endpoint itself
//     stays enumeration-proof; this page just calls it.
//
// The page never persists a token client-side: API tokens live in page
// memory only, and the session is the server's cookie.

import { listUserTokens } from "./auth.js";
import { effectiveFlags } from "./flags.js";
import { escapeHtml } from "./magic-links.js";
import { resolveSession } from "./sessions.js";
import { htmlPage, pageShell, scriptTag } from "./page-style.js";
import { SETUP_LINKS, SETUP_MUSE_LINE, SETUP_MUSE_PAYLOAD } from "./setup-links.js";

export async function handleConnectPage(db, request, registry) {
  const resolved = await resolveSession(db, request);
  if (!resolved) {
    return htmlPage(200, pageShell({
      title: "Toolbox — Sign in",
      content: loggedOutHtml(),
    }));
  }
  return htmlPage(200, pageShell({
    title: "Toolbox — Your account",
    user: resolved.user,
    content: await accountHtml(db, resolved.user, registry),
  }));
}

function loggedOutHtml() {
  return `
<h1>Sign in to Toolbox</h1>
<p>Enter your email and we will send you a sign-in link. If you came
here from an assistant trying to connect, signing in will take you
straight back to finish connecting it.</p>
<form id="signin">
<label class="field"><span>Email</span>
<input id="email" type="email" size="40" autocomplete="email" required></label>
<p><button class="primary" type="submit">Email me a sign-in link</button></p>
</form>
<p id="status" role="alert"></p>
<p>Already have an access token? <a href="/tools">Choose your tools</a>
with it instead.</p>
<p>For agents: <a href="/docs">the agent guide</a> covers how an
assistant connects and what it can do.</p>
${scriptTag("connect-signin.js")}`;
}

async function accountHtml(db, user, registry) {
  const enabled = new Set(await registry.enabledKeys(db, user.id));
  const flags = await effectiveFlags(db, user.id);
  const tokens = await listUserTokens(db, user.id);

  const modules = registry.list().map((m) => {
    // Same availability semantics as the /api/v1/modules catalogue
    // (app.js moduleAvailable): a module is unavailable only while a
    // module:<key> gate flag exists and resolves OFF for this user.
    // A gated module's switch renders inert, like an unimplemented
    // one's — a live switch would only ever PATCH into a
    // module_not_available refusal (#166).
    const gateKey = `module:${m.key}`;
    const available = !(gateKey in flags) || Boolean(flags[gateKey]);
    const suffix = !m.implemented ? " (coming soon)" : (available ? "" : " (not available yet)");
    return `
<div class="row v16">
<label class="switch">
<input type="checkbox" data-module="${escapeHtml(m.key)}"${enabled.has(m.key) ? " checked" : ""}${m.implemented && available ? "" : " disabled"}>
<span class="track"></span>
</label>
<span><strong>${escapeHtml(m.name)}</strong> — ${escapeHtml(m.description ?? "")}${suffix}</span>
<span class="tag${enabled.has(m.key) ? " on" : ""}" data-tag="${escapeHtml(m.key)}">${enabled.has(m.key) ? "Enabled" : "Disabled"}</span>
</div>`;
  }).join("");

  const tokenRows = tokens.length === 0
    ? `<p>No access tokens yet. Create one below for an assistant that
cannot sign in with OAuth.</p>`
    : `<table>
<thead><tr><th>Name</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
<tbody>${tokens.map((t) => `
<tr>
<td><strong>${escapeHtml(t.label)}</strong> <span class="mono muted">${escapeHtml(t.id.slice(0, 8))}…</span></td>
<td data-label="Created">${escapeHtml(t.created_at.slice(0, 10))}</td>
<td data-label="Last used">${t.last_used_at ? escapeHtml(t.last_used_at.slice(0, 10)) : "Never"}</td>
<td data-label="Status">${t.revoked_at ? `<span class="tag">Revoked</span>` : `<span class="tag on">Active</span>`}</td>
<td>${t.revoked_at ? "" : `<button type="button" data-revoke="${escapeHtml(t.id)}">Revoke</button>`}</td>
</tr>`).join("")}
</tbody></table>`;

  return `
<h1>Your Toolbox account</h1>
<p>Signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.
<button id="logout" type="button">Sign out</button></p>
<p>For agents: <a href="/docs">the agent guide</a> covers how an
assistant connects and what it can do.</p>

<h2>Your tools</h2>
<p>Only enabled modules appear in your assistant's tool list and expose
their data endpoints. Changes take effect immediately, for every token
and connection on your account.</p>
<div id="modules">${modules}</div>

<h2>Set up with your AI</h2>
<p>The fastest way to connect an assistant: open one of these in the
assistant you use and it will walk you through connecting, step by
step, then check that it works.</p>
<p class="row">${SETUP_LINKS.map((l) => `<a class="button" href="${escapeHtml(l.url)}">Set up with ${escapeHtml(l.name)}</a>`).join("")}</p>
<p>${escapeHtml(SETUP_MUSE_LINE)} <button type="button" id="copy-muse" data-copy="${escapeHtml(SETUP_MUSE_PAYLOAD)}">Copy</button></p>
<p>Or connect by hand with an access token, below.</p>

<h2>Access tokens</h2>
<p>Tokens let an assistant connect as you. Modern assistants sign in
with OAuth and never need one of these; create a token only for a
client that asks you to paste a bearer token for
<code>https://toolbox.txe.app/mcp</code>. A token is shown exactly
once, when created — if you lose one, revoke it and create another.</p>
<div id="tokens">${tokenRows}</div>
<form id="create-token">
<div class="row">
<label>Label for the new token <input id="token-label" type="text" size="32" maxlength="80" placeholder="e.g. Claude on my laptop"></label>
<button type="submit">Create token</button>
</div>
</form>
<pre id="new-token" class="token-box" hidden></pre>
<p id="status" role="alert" class="error-text"></p>
${scriptTag("connect-account.js")}`;
}
