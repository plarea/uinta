// GET /connect: the account page. Server-rendered, same inline style as
// the other pages — no framework, no build step, no external assets.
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
import { escapeHtml } from "./magic-links.js";
import { resolveSession } from "./sessions.js";

const PAGE_OPEN = `<!doctype html>
<html><head><title>Toolbox — Your account</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 40rem; margin: 2rem auto; padding: 0 1rem;">`;
const PAGE_CLOSE = `</body></html>`;

function html(status, body) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

export async function handleConnectPage(db, request, registry) {
  const resolved = await resolveSession(db, request);
  if (!resolved) return html(200, PAGE_OPEN + loggedOutHtml() + PAGE_CLOSE);
  return html(200, PAGE_OPEN + (await accountHtml(db, resolved.user, registry)) + PAGE_CLOSE);
}

function loggedOutHtml() {
  return `
<h1>Sign in to Toolbox</h1>
<p>Enter your email and we will send you a sign-in link. If you came
here from an assistant trying to connect, signing in will take you
straight back to finish connecting it.</p>
<form id="signin">
<p><label>Email<br>
<input id="email" type="email" size="40" autocomplete="email" required
style="max-width: 100%;"></label></p>
<p><button type="submit">Email me a sign-in link</button></p>
</form>
<p id="status" role="alert"></p>
<p>Already have an access token? <a href="/tools">Choose your tools</a>
with it instead.</p>
<script>
"use strict";
const statusEl = document.getElementById("status");
document.getElementById("signin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("email").value.trim();
  const next = new URLSearchParams(location.search).get("next") || "/connect";
  statusEl.textContent = "Sending…";
  try {
    const res = await fetch("/auth/magic-link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, next }),
    });
    if (!res.ok) throw new Error("request failed (" + res.status + ")");
    document.getElementById("signin").style.display = "none";
    statusEl.textContent = "Check your email for a sign-in link. It expires in 15 minutes and can only be used once.";
  } catch (err) {
    statusEl.textContent = "Could not request a sign-in link: " + err.message;
  }
});
</script>`;
}

async function accountHtml(db, user, registry) {
  const enabled = new Set(await registry.enabledKeys(db, user.id));
  const tokens = await listUserTokens(db, user.id);

  const modules = registry.list().map((m) => `
<label style="display: block; margin: 0.75rem 0;">
<input type="checkbox" data-module="${escapeHtml(m.key)}"${enabled.has(m.key) ? " checked" : ""}>
<strong>${escapeHtml(m.name)}</strong> — ${escapeHtml(m.description ?? "")}${m.implemented ? "" : " (coming soon)"}
</label>`).join("");

  const tokenRows = tokens.length === 0
    ? `<p>No access tokens yet. Create one below for an assistant that
cannot sign in with OAuth.</p>`
    : tokens.map((t) => `
<li>
<code>${escapeHtml(t.id.slice(0, 8))}…</code>
<strong>${escapeHtml(t.label)}</strong>
— created ${escapeHtml(t.created_at.slice(0, 10))}
${t.revoked_at
  ? `— <em>revoked</em>`
  : `<button type="button" data-revoke="${escapeHtml(t.id)}">Revoke</button>`}
</li>`).join("");

  return `
<h1>Your Toolbox account</h1>
<p>Signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.
<button id="logout" type="button">Sign out</button></p>

<h2>Your tools</h2>
<p>Only enabled modules appear in your assistant's tool list and expose
their data endpoints. Changes take effect immediately, for every token
and connection on your account.</p>
<div id="modules">${modules}</div>

<h2>Access tokens</h2>
<p>Tokens let an assistant connect as you. Modern assistants sign in
with OAuth and never need one of these; create a token only for a
client that asks you to paste a bearer token for
<code>https://toolbox.txe.app/mcp</code>. A token is shown exactly
once, when created — if you lose one, revoke it and create another.</p>
<ul id="tokens">${tokenRows}</ul>
<form id="create-token">
<p><label>Label for the new token<br>
<input id="token-label" type="text" size="40" maxlength="80" placeholder="e.g. Claude on my laptop"
style="max-width: 100%;"></label>
<button type="submit">Create token</button></p>
</form>
<pre id="new-token" style="background: #f4f4f4; padding: 1rem; overflow-x: auto; user-select: all; display: none;"></pre>
<p id="status" role="alert" style="color: #b00020;"></p>
<script>
"use strict";
const statusEl = document.getElementById("status");
function setStatus(msg) { statusEl.textContent = msg || ""; }

async function api(method, path, body) {
  const headers = { "x-toolbox-page": "1" };
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON response */ }
  if (!res.ok) {
    const err = new Error((data && data.error && data.error.message) || ("request failed (" + res.status + ")"));
    err.status = res.status;
    throw err;
  }
  return data;
}

for (const box of document.querySelectorAll("input[data-module]")) {
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      const r = await api("PATCH", "/api/v1/modules", { key: box.dataset.module, enabled: box.checked });
      box.checked = r.module.enabled;
      setStatus("");
    } catch (e) {
      box.checked = !box.checked;
      setStatus("Could not save that change: " + e.message);
    }
    box.disabled = false;
  });
}

for (const btn of document.querySelectorAll("button[data-revoke]")) {
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api("DELETE", "/api/v1/tokens/" + encodeURIComponent(btn.dataset.revoke));
      location.reload();
    } catch (e) {
      btn.disabled = false;
      setStatus("Could not revoke that token: " + e.message);
    }
  });
}

document.getElementById("create-token").addEventListener("submit", async (e) => {
  e.preventDefault();
  const label = document.getElementById("token-label").value.trim() || "api";
  try {
    const r = await api("POST", "/api/v1/tokens", { label });
    const pre = document.getElementById("new-token");
    pre.textContent = r.token;
    pre.style.display = "";
    setStatus("Token created. Copy it now — it will not be shown again. Reloading this page adds it to the list above.");
  } catch (e) {
    setStatus("Could not create a token: " + e.message);
  }
});

document.getElementById("logout").addEventListener("click", async () => {
  try { await api("POST", "/auth/logout"); } catch (e) { /* session is gone either way */ }
  location = "/connect";
});
</script>`;
}
