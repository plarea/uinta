// GET /account: account self-service, session-gated (anonymous
// visitors are redirected to the landing page). Tabs as in the approved
// mockup: Profile, Sessions, Billing, Delete account.
//
// The shell is server-rendered; the data comes from the account API
// (core/account.js) over the session cookie, with the X-Toolbox-Page
// header on writes (the CSRF guard). Billing is a static panel: the
// current plan state and where subscription management will live —
// no buttons, because there is nothing behind them yet.

import { resolveSession } from "./sessions.js";
import { escapeHtml } from "./magic-links.js";
import { htmlPage, pageShell } from "./page-style.js";

export async function handleAccountPage(db, request) {
  const resolved = await resolveSession(db, request);
  if (!resolved) {
    return new Response(null, { status: 302, headers: { location: "/" } });
  }
  const user = resolved.user;
  // Landing notices: invite acceptance (core/invites.js) redirects
  // here with one of these after starting the session.
  const noticeParam = new URL(request.url).searchParams.get("notice");
  const notice = noticeParam === "invite-welcome"
    ? `<div class="notice">Welcome to Toolbox. Your account is ready.
To connect your assistant, head to
<a href="/tools">Modules &amp; tokens</a>.</div>`
    : noticeParam === "invite-existing"
      ? `<div class="notice">You already had a Toolbox account, so your
invite has been marked as accepted and you are signed in to that
account.</div>`
      : "";
  return htmlPage(200, pageShell({
    title: "Toolbox — Account",
    user,
    current: "account",
    content: `${notice}
<h1>Account</h1>
<p class="muted">Signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.</p>

<div class="tabs" role="tablist">
<button role="tab" id="tab-profile" aria-selected="true" data-tab="profile">Profile</button>
<button role="tab" id="tab-sessions" aria-selected="false" data-tab="sessions">Sessions</button>
<button role="tab" id="tab-billing" aria-selected="false" data-tab="billing">Billing</button>
<button role="tab" id="tab-delete" aria-selected="false" data-tab="delete">Delete account</button>
</div>

<section id="panel-profile" role="tabpanel">
<dl class="fields">
<dt>Email</dt><dd id="p-email">…</dd>
<dt>Account created</dt><dd id="p-created">…</dd>
<dt>Account ID</dt><dd id="p-id" class="mono">…</dd>
<dt>Role</dt><dd id="p-role">…</dd>
</dl>
<p class="muted">Your email is your sign-in identity. It cannot be
changed here.</p>
</section>

<section id="panel-sessions" role="tabpanel" hidden>
<p>These are the browsers signed in to your account. Revoking a
session signs that browser out; it does not affect your access
tokens or assistant connections.</p>
<div id="sessions"></div>
<p><button id="revoke-all" type="button">Sign out everywhere</button></p>
</section>

<section id="panel-billing" role="tabpanel" hidden>
<dl class="fields">
<dt>Plan</dt><dd>Free — invite beta</dd>
</dl>
<p class="muted">Toolbox is free while it is in invite beta. When paid
plans launch, subscription management — plan, payment method, and
cancellation — will live on this tab.</p>
</section>

<section id="panel-delete" role="tabpanel" hidden>
<p><strong>Deleting your account deletes everything.</strong> Your
profile, access tokens, sessions, and all module data (calories,
tasks, maintenance) are permanently removed, and your assistant
connections stop working. This cannot be undone.</p>
<label class="field"><span>Type DELETE to confirm</span>
<input id="delete-confirm" type="text" autocomplete="off" size="20"></label>
<p><button id="delete-account" class="danger" type="button" disabled>Delete my account</button></p>
</section>

<p id="status" role="alert" class="error-text"></p>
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
      const c1 = document.createElement("td"); c1.textContent = fmtDate(s.created_at);
      const c2 = document.createElement("td"); c2.textContent = fmtDate(s.expires_at);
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

document.getElementById("revoke-all").addEventListener("click", async () => {
  try {
    await api("POST", "/api/v1/account/sessions/revoke-all");
  } catch (e) { /* every session is revoked either way */ }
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
</script>`,
  }));
}
