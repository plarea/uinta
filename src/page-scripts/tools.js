"use strict";
// Tools page (core/tools-page.js): loads the caller's modules and
// tokens from the account API via the browser session, or via a
// bearer token pasted into the form. A pasted token is kept in this
// variable only — never stored anywhere, and never read from the URL
// (no token ever travels in a URL or fragment).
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
    // Unimplemented modules cannot be enabled (the API refuses with
    // module_not_implemented, #86), and neither can a module whose
    // module:<key> gate flag resolves off for this user, which the
    // catalogue reports as available: false (the API refuses with
    // module_not_available, #166): render the switch inert rather
    // than inviting a toggle that would only error.
    if (!m.implemented || m.available === false) box.disabled = true;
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
    const suffix = !m.implemented ? " (coming soon)"
      : (m.available === false ? " (not available yet)" : "");
    text.append(name, document.createTextNode(" — " + m.description + suffix));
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
    created.dataset.label = "Created";
    created.textContent = fmtDate(t.created_at);
    const lastUsed = document.createElement("td");
    lastUsed.dataset.label = "Last used";
    lastUsed.textContent = t.last_used_at ? fmtDate(t.last_used_at) : "Never";
    const status = document.createElement("td");
    status.dataset.label = "Status";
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

// Try the browser session first; a pasted token takes over on demand.
load();
