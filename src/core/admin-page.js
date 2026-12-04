// GET /admin: the owner's observability page. Server-rendered in the
// style of /connect and /tools (plain HTML, no build, no charts):
// overview numbers, the 25 most recent errors, a 30-day usage table by
// module, and the kill-switch settings with toggles.
//
// Session-gated and admin-only: anyone else — signed out, or signed in
// as a non-admin — gets a plain 404, exactly like the admin API.

import { escapeHtml } from "./magic-links.js";
import { resolveSession } from "./sessions.js";
import { first } from "./db.js";
import {
  getOverview, getRecentErrors, getSettings, getUsage, isAdmin, parseSettings,
} from "./observability.js";

const PAGE_OPEN = `<!doctype html>
<html><head><title>Toolbox — Admin</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 60rem; margin: 2rem auto; padding: 0 1rem;">`;
const PAGE_CLOSE = `</body></html>`;

function html(status, body) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

function statBlock(label, s) {
  return `<td style="padding: 0 1.5rem 0 0; vertical-align: top;">
<strong>${escapeHtml(label)}</strong><br>
${s.calls} calls · ${s.errors} errors · ${s.active_users} active users</td>`;
}

export async function handleAdminPage(db, request) {
  const resolved = await resolveSession(db, request);
  if (!resolved) return html(404, PAGE_OPEN + "<h1>Not found</h1>" + PAGE_CLOSE);
  const row = await first(db, "SELECT is_admin FROM core_users WHERE id = ?", resolved.user.id);
  if (!isAdmin(row)) return html(404, PAGE_OPEN + "<h1>Not found</h1>" + PAGE_CLOSE);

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
<thead><tr><th align="left">When</th><th align="left">Name</th><th align="left">Status</th>
<th align="left">Error</th><th align="left">Request ID</th></tr></thead>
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
<thead><tr><th align="left">Module</th><th align="left">Calls</th><th align="left">Errors</th></tr></thead>
<tbody>${usage.per_module.map((m) => `
<tr><td>${escapeHtml(m.module)}</td><td>${m.calls}</td><td>${m.errors}</td></tr>`).join("")}
</tbody></table>`;

  return html(200, PAGE_OPEN + `
<h1>Toolbox admin</h1>
<p>Signed in as <strong>${escapeHtml(resolved.user.email ?? resolved.user.name ?? "")}</strong>.</p>

<h2>Overview</h2>
<table><tr>
${statBlock("Today", overview.today)}
${statBlock("Last 7 days", overview.last_7d)}
${statBlock("Last 30 days", overview.last_30d)}
</tr></table>

<h2>Recent errors</h2>
${errorRows}

<h2>Usage by module (30 days)</h2>
${moduleRows}

<h2>Settings</h2>
<p>Kill switches take effect immediately. While the service is paused,
all API and MCP requests except these admin endpoints and /health are
refused. While signups are off, magic links still sign existing users
in but no longer create accounts.</p>
<label style="display: block; margin: 0.75rem 0;">
<input type="checkbox" id="signups_enabled"${settings.signups_enabled ? " checked" : ""}>
<strong>Signups enabled</strong></label>
<label style="display: block; margin: 0.75rem 0;">
<input type="checkbox" id="service_paused"${settings.service_paused ? " checked" : ""}>
<strong>Service paused</strong></label>
<p>Daily call cap per user: <strong>${settings.daily_call_cap}</strong>
requests per day (admins exempt). Change it via
<code>PATCH /api/v1/admin/settings</code>.</p>
<p id="status" role="alert" style="color: #b00020;"></p>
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
</script>` + PAGE_CLOSE);
}
