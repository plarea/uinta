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
// A pasted/fragment token is kept in a JS variable only — never stored
// anywhere. Without a session or a valid token the API returns 401 and
// the page just shows the paste field.

import { resolveSession } from "./sessions.js";
import { htmlPage, pageShell } from "./page-style.js";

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
<p>If you are signed in on this browser, your tools load automatically.
Otherwise paste the access token from your sign-in page. It is kept in
this page's memory only — never stored, never sent anywhere except the
Toolbox API.</p>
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
<script>
"use strict";
let token = "";
const statusEl = document.getElementById("status");
const authEl = document.getElementById("auth");
const modulesEl = document.getElementById("modules");
const tokensSection = document.getElementById("tokens-section");
const tokensEl = document.getElementById("tokens");

function setStatus(msg) { statusEl.textContent = msg || ""; }

async function api(method, path, body) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  // Marks page-originated writes so the API accepts the browser session
  // for them (CSRF guard); harmless when a token is used instead.
  if (method !== "GET") headers["x-toolbox-page"] = "1";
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

function fmtDate(iso) { return iso ? iso.slice(0, 10) : "—"; }

function render(modules) {
  modulesEl.textContent = "";
  for (const m of modules) {
    const row = document.createElement("div");
    row.className = "row";
    row.style.margin = "16px 0";
    const label = document.createElement("label");
    label.className = "switch";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = m.enabled;
    const track = document.createElement("span");
    track.className = "track";
    label.append(box, track);
    const tag = document.createElement("span");
    tag.className = "tag" + (m.enabled ? " on" : "");
    tag.textContent = m.enabled ? "Enabled" : "Disabled";
    box.addEventListener("change", async () => {
      box.disabled = true;
      try {
        const r = await api("PATCH", "/api/v1/modules", { key: m.key, enabled: box.checked });
        box.checked = r.module.enabled;
        tag.className = "tag" + (r.module.enabled ? " on" : "");
        tag.textContent = r.module.enabled ? "Enabled" : "Disabled";
        setStatus("");
      } catch (e) {
        box.checked = !box.checked;
        setStatus("Could not save that change: " + e.message);
      }
      box.disabled = false;
    });
    const text = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = m.name;
    text.append(name, document.createTextNode(
      " — " + m.description + (m.implemented ? "" : " (coming soon)")));
    row.append(label, text, tag);
    modulesEl.append(row);
  }
}

function renderTokens(tokens) {
  tokensEl.textContent = "";
  if (tokens.length === 0) {
    const p = document.createElement("p");
    p.textContent = "No access tokens yet. Create one below.";
    tokensEl.append(p);
    return;
  }
  const table = document.createElement("table");
  const head = document.createElement("tr");
  for (const label of ["Name", "Created", "Last used", "Status", ""]) {
    const th = document.createElement("th");
    th.textContent = label;
    head.append(th);
  }
  table.append(head);
  for (const t of tokens) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.textContent = t.label;
    const created = document.createElement("td");
    created.textContent = fmtDate(t.created_at);
    const lastUsed = document.createElement("td");
    lastUsed.textContent = t.last_used_at ? fmtDate(t.last_used_at) : "Never";
    const status = document.createElement("td");
    const tag = document.createElement("span");
    if (t.revoked_at) {
      tag.className = "tag";
      tag.textContent = "Revoked";
    } else {
      tag.className = "tag on";
      tag.textContent = "Active";
    }
    status.append(tag);
    const action = document.createElement("td");
    if (!t.revoked_at) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Revoke";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api("DELETE", "/api/v1/tokens/" + encodeURIComponent(t.id));
          loadTokens();
        } catch (e) {
          btn.disabled = false;
          setStatus("Could not revoke that token: " + e.message);
        }
      });
      action.append(btn);
    }
    tr.append(name, created, lastUsed, status, action);
    table.append(tr);
  }
  tokensEl.append(table);
}

async function loadTokens() {
  try {
    const data = await api("GET", "/api/v1/tokens");
    renderTokens(data.tokens);
  } catch (e) {
    setStatus("Could not load your tokens: " + e.message);
  }
}

async function load() {
  setStatus("");
  try {
    const data = await api("GET", "/api/v1/modules");
    authEl.style.display = "none";
    render(data.modules);
    tokensSection.hidden = false;
    loadTokens();
  } catch (e) {
    modulesEl.textContent = "";
    tokensSection.hidden = true;
    authEl.style.display = "";
    if (e.status !== 401) {
      setStatus("Could not load your tools: " + e.message);
    } else if (token) {
      setStatus("That token was not accepted. Paste the token from your sign-in page and try again.");
    }
    // With no token, a 401 just means "not signed in on this browser":
    // leave the paste field showing, with no error.
  }
}

document.getElementById("load").addEventListener("click", () => {
  token = document.getElementById("token").value.trim();
  if (token) load();
  else setStatus("Paste your access token first.");
});

document.getElementById("create-token").addEventListener("submit", async (e) => {
  e.preventDefault();
  const label = document.getElementById("token-label").value.trim() || "api";
  try {
    const r = await api("POST", "/api/v1/tokens", { label });
    const pre = document.getElementById("new-token");
    pre.textContent = r.token;
    pre.hidden = false;
    document.getElementById("copy-token").hidden = false;
    setStatus("Token created. Copy it now — it will not be shown again.");
    loadTokens();
  } catch (e2) {
    setStatus("Could not create a token: " + e2.message);
  }
});

document.getElementById("copy-token").addEventListener("click", async () => {
  const text = document.getElementById("new-token").textContent;
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Token copied.");
  } catch (e) {
    setStatus("Copy failed — select the token text and copy it manually.");
  }
});

const frag = new URLSearchParams(location.hash.slice(1));
if (frag.get("token")) {
  token = frag.get("token");
  load();
} else {
  // No token supplied: try the browser session.
  load();
}
</script>`,
  }));
}
