// GET /admin: the owner's observability page. Server-rendered in the
// shared page shell (core/page-style.js): overview numbers, the 25
// most recent errors, a 30-day usage table by module, and the
// kill-switch settings with toggles.
//
// Session-gated and admin-only: anyone else — signed out, or signed in
// as a non-admin — gets a plain 404, exactly like the admin API.

import { escapeHtml } from "./magic-links.js";
import { resolveSession } from "./sessions.js";
import { first } from "./db.js";
import {
  getOverview, getRecentErrors, getSettings, getUsage, isAdmin, parseSettings,
} from "./observability.js";
import { htmlPage, pageShell } from "./page-style.js";

function notFoundPage() {
  return htmlPage(404, pageShell({
    title: "Toolbox — Not found",
    content: "<h1>Not found</h1>",
  }));
}

function statBlock(label, s) {
  return `<div class="stat">
<div class="n">${s.calls}</div>
<div class="l">${escapeHtml(label)} — calls</div>
<div class="l">${s.errors} errors · ${s.active_users} active users</div>
</div>`;
}

export async function handleAdminPage(db, request) {
  const resolved = await resolveSession(db, request);
  if (!resolved) return notFoundPage();
  const row = await first(db, "SELECT is_admin FROM core_users WHERE id = ?", resolved.user.id);
  if (!isAdmin(row)) return notFoundPage();

  const [overview, errors, usage, settingsRaw] = await Promise.all([
    getOverview(db),
    getRecentErrors(db, { sinceHours: 24 * 30, limit: 25 }),
    getUsage(db, 30),
    getSettings(db),
  ]);
  const settings = parseSettings(settingsRaw);

  const errorRows = errors.length === 0
    ? `<p>No errors in the last 30 days.</p>`
    : `<table>
<thead><tr><th>When</th><th>Name</th><th>Status</th>
<th>Error</th><th>Request ID</th></tr></thead>
<tbody>${errors.map((e) => `
<tr>
<td>${escapeHtml(e.ts)}</td>
<td>${escapeHtml(e.name)}</td>
<td>${e.status}</td>
<td>${escapeHtml(e.error_code ?? "")}${e.error_message ? ` — ${escapeHtml(e.error_message)}` : ""}</td>
<td><code>${escapeHtml(e.request_id.slice(0, 8))}…</code></td>
</tr>`).join("")}
</tbody></table>`;

  const moduleRows = usage.per_module.length === 0
    ? `<p>No usage in the last 30 days.</p>`
    : `<table>
<thead><tr><th>Module</th><th>Calls</th><th>Errors</th></tr></thead>
<tbody>${usage.per_module.map((m) => `
<tr><td>${escapeHtml(m.module)}</td><td>${m.calls}</td><td>${m.errors}</td></tr>`).join("")}
</tbody></table>`;

  return htmlPage(200, pageShell({
    title: "Toolbox — Admin",
    user: resolved.user,
    current: "admin",
    wide: true,
    content: `
<h1>Toolbox admin</h1>
<p>Signed in as <strong>${escapeHtml(resolved.user.email ?? resolved.user.name ?? "")}</strong>.</p>

<h2>Overview</h2>
<div class="stats">
${statBlock("Today", overview.today)}
${statBlock("Last 7 days", overview.last_7d)}
${statBlock("Last 30 days", overview.last_30d)}
</div>

<h2>Recent errors</h2>
${errorRows}

<h2>Usage by module (30 days)</h2>
${moduleRows}

<h2>Settings</h2>
<p>Kill switches take effect immediately. While the service is paused,
all API and MCP requests except these admin endpoints and /health are
refused. While signups are off, magic links still sign existing users
in but no longer create accounts.</p>
<div class="row" style="margin: 16px 0;">
<label class="switch">
<input type="checkbox" id="signups_enabled"${settings.signups_enabled ? " checked" : ""}>
<span class="track"></span>
</label>
<span><strong>Signups enabled</strong></span>
</div>
<div class="row" style="margin: 16px 0;">
<label class="switch">
<input type="checkbox" id="service_paused"${settings.service_paused ? " checked" : ""}>
<span class="track"></span>
</label>
<span><strong>Service paused</strong></span>
</div>
<p>Daily call cap per user: <strong>${settings.daily_call_cap}</strong>
requests per day (admins exempt). Change it via
<code>PATCH /api/v1/admin/settings</code>.</p>
<p id="status" role="alert" class="error-text"></p>
<script>
"use strict";
const statusEl = document.getElementById("status");
async function save(key, value) {
  const res = await fetch("/api/v1/admin/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-toolbox-page": "1" },
    body: JSON.stringify({ [key]: value }),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON response */ }
  if (!res.ok) {
    throw new Error((data && data.error && data.error.message) || ("request failed (" + res.status + ")"));
  }
  return data.settings;
}
for (const id of ["signups_enabled", "service_paused"]) {
  const box = document.getElementById(id);
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      const s = await save(id, box.checked);
      box.checked = s[id];
      statusEl.textContent = "";
    } catch (e) {
      box.checked = !box.checked;
      statusEl.textContent = "Could not save that change: " + e.message;
    }
    box.disabled = false;
  });
}
</script>`,
  }));
}
