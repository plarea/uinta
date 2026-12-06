"use strict";
// Account page (core/account-page.js): tab switching plus the
// account API calls behind the Profile, Sessions and Connections tabs
// and the Delete account panel. Writes carry the X-Toolbox-Page header (the
// session CSRF guard).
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

for (const btn of document.querySelectorAll("[data-tab]")) {
  btn.addEventListener("click", () => {
    for (const b of document.querySelectorAll("[data-tab]")) {
      const active = b === btn;
      b.setAttribute("aria-selected", active ? "true" : "false");
      document.getElementById("panel-" + b.dataset.tab).hidden = !active;
    }
    setStatus("");
  });
}

async function loadProfile() {
  try {
    const a = await api("GET", "/api/v1/account");
    document.getElementById("p-email").textContent = a.email || "";
    document.getElementById("p-created").textContent = (a.created_at || "").slice(0, 10);
    document.getElementById("p-id").textContent = String(a.id);
    const role = document.getElementById("p-role");
    role.textContent = a.is_admin ? "" : "Standard";
    if (a.is_admin) {
      const tag = document.createElement("span");
      tag.className = "tag on";
      tag.textContent = "Admin";
      role.append(tag);
    }
  } catch (e) {
    setStatus("Could not load your account: " + e.message);
  }
}

function fmtDate(iso) { return (iso || "").slice(0, 10); }

async function loadSessions() {
  const box = document.getElementById("sessions");
  try {
    const data = await api("GET", "/api/v1/account/sessions");
    box.textContent = "";
    if (data.sessions.length === 0) {
      const p = document.createElement("p");
      p.textContent = "No active sessions.";
      box.append(p);
      return;
    }
    const table = document.createElement("table");
    const head = document.createElement("tr");
    for (const label of ["Signed in", "Expires", "", ""]) {
      const th = document.createElement("th");
      th.textContent = label;
      head.append(th);
    }
    table.append(head);
    for (const s of data.sessions) {
      const tr = document.createElement("tr");
      const c1 = document.createElement("td"); c1.dataset.label = "Signed in"; c1.textContent = fmtDate(s.created_at);
      const c2 = document.createElement("td"); c2.dataset.label = "Expires"; c2.textContent = fmtDate(s.expires_at);
      const c3 = document.createElement("td");
      if (s.current) {
        const tag = document.createElement("span");
        tag.className = "tag on";
        tag.textContent = "This browser";
        c3.append(tag);
      }
      const c4 = document.createElement("td");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Revoke";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api("DELETE", "/api/v1/account/sessions/" + encodeURIComponent(s.id));
          if (s.current) { location = "/"; return; }
          loadSessions();
        } catch (e) {
          btn.disabled = false;
          setStatus("Could not revoke that session: " + e.message);
        }
      });
      c4.append(btn);
      tr.append(c1, c2, c3, c4);
      table.append(tr);
    }
    box.append(table);
  } catch (e) {
    setStatus("Could not load your sessions: " + e.message);
  }
}

// OAuth connections (#76). Client names come from the client's own
// registration, which anyone can write: rendered as text only.
const connectionsBox = document.getElementById("connections");
const moreBtn = document.getElementById("connections-more");
let connectionsCursor = null;

function connectionRow(c) {
  const tr = document.createElement("tr");
  const name = document.createElement("td");
  name.textContent = c.client_name || "Unnamed app";
  const client = document.createElement("div");
  client.className = "muted mono";
  client.textContent = c.client_id;
  name.append(client);
  const scopes = document.createElement("td"); scopes.dataset.label = "Access"; scopes.textContent = (c.scopes || []).join(", ");
  const created = document.createElement("td"); created.dataset.label = "Connected"; created.textContent = fmtDate(c.created_at);
  const action = document.createElement("td");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Disconnect";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api("DELETE", "/api/v1/account/connections/" + encodeURIComponent(c.id));
      tr.remove();
      if (!connectionsBox.querySelector("td")) loadConnections();
    } catch (e) {
      btn.disabled = false;
      setStatus("Could not disconnect that app: " + e.message);
    }
  });
  action.append(btn);
  tr.append(name, scopes, created, action);
  return tr;
}

async function loadConnections(more) {
  try {
    const path = "/api/v1/account/connections"
      + (more && connectionsCursor ? "?cursor=" + encodeURIComponent(connectionsCursor) : "");
    const data = await api("GET", path);
    let table = connectionsBox.querySelector("table");
    if (!more) {
      connectionsBox.textContent = "";
      table = null;
    }
    if (!table && data.connections.length === 0 && !data.next_cursor) {
      const p = document.createElement("p");
      p.textContent = "No connected assistants.";
      connectionsBox.append(p);
    } else {
      if (!table) {
        table = document.createElement("table");
        const head = document.createElement("tr");
        for (const label of ["App", "Access", "Connected", ""]) {
          const th = document.createElement("th");
          th.textContent = label;
          head.append(th);
        }
        table.append(head);
        connectionsBox.append(table);
      }
      for (const c of data.connections) table.append(connectionRow(c));
    }
    connectionsCursor = data.next_cursor;
    moreBtn.hidden = !connectionsCursor;
  } catch (e) {
    setStatus("Could not load your connections: " + e.message);
  }
}

moreBtn.addEventListener("click", () => loadConnections(true));

document.getElementById("revoke-all").addEventListener("click", async () => {
  try {
    await api("POST", "/api/v1/account/sessions/revoke-all");
  } catch (e) {
    // Every session is revoked either way; only a partial disconnect
    // of the connections is worth stopping for.
    if (e.status === 500) {
      setStatus(e.message);
      return;
    }
  }
  location = "/";
});

const confirmInput = document.getElementById("delete-confirm");
const deleteBtn = document.getElementById("delete-account");
confirmInput.addEventListener("input", () => {
  deleteBtn.disabled = confirmInput.value !== "DELETE";
});
deleteBtn.addEventListener("click", async () => {
  deleteBtn.disabled = true;
  try {
    await api("DELETE", "/api/v1/account");
    location = "/?notice=account-deleted";
  } catch (e) {
    deleteBtn.disabled = false;
    setStatus("Could not delete your account: " + e.message);
  }
});

loadProfile();
loadSessions();
loadConnections(false);
