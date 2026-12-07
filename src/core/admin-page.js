// GET /admin: the owner's observability page. Server-rendered in the
// shared page shell (core/page-style.js): overview numbers, the 25
// most recent errors, a 30-day usage table by module, the 25 most
// recent feedback submissions (issue #17), and the kill-switch
// settings with toggles.
//
// Session-gated and admin-only: anyone else — signed out, or signed in
// as a non-admin — gets a plain 404, exactly like the admin API.

import { emailDeliveryConfigured, escapeHtml } from "./magic-links.js";
import { resolveSession } from "./sessions.js";
import { first } from "./db.js";
import {
  countRecentErrors, getOverview, getRecentErrors, getSettings, getUsage, isAdmin, parseSettings,
} from "./observability.js";
import { listInvites } from "./invites.js";
import { listFlagsWithTargets, listGroupsWithMembers } from "./flags.js";
import { countFeedback, listFeedback } from "./feedback.js";
import { htmlPage, pageShell, scriptTag } from "./page-style.js";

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

export async function handleAdminPage(db, request, env = {}) {
  const resolved = await resolveSession(db, request);
  if (!resolved) return notFoundPage();
  const row = await first(db, "SELECT is_admin FROM core_users WHERE id = ?", resolved.user.id);
  if (!isAdmin(row)) return notFoundPage();

  const [overview, errors, errorCount, usage, settingsRaw, invites, flags, groups, feedback, feedbackCount] = await Promise.all([
    getOverview(db),
    getRecentErrors(db, { sinceHours: 24 * 30, limit: 25 }),
    countRecentErrors(db, { sinceHours: 24 * 30 }),
    getUsage(db, 30),
    getSettings(db),
    listInvites(db),
    listFlagsWithTargets(db),
    listGroupsWithMembers(db),
    listFeedback(db, { limit: 25 }),
    countFeedback(db),
  ]);
  const settings = parseSettings(settingsRaw);
  const serviceStatus =
    `Service: ${settings.service_paused ? "paused" : "live"} · ` +
    `Signups: ${settings.signups_enabled ? "on" : "off"}`;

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

  const inviteRows = invites.length === 0
    ? `<p>No invites yet.</p>`
    : `<table>
<thead><tr><th>Email</th><th>Status</th><th>Note</th>
<th>Sent</th><th>Expires</th><th>Accepted</th><th></th></tr></thead>
<tbody>${invites.map((inv) => `
<tr>
<td>${escapeHtml(inv.email)}</td>
<td><span class="tag${inv.status === "accepted" ? " on" : ""}">${escapeHtml(inv.status)}</span></td>
<td>${inv.note ? escapeHtml(inv.note) : ""}</td>
<td>${escapeHtml(inv.created_at)}</td>
<td>${escapeHtml(inv.expires_at)}</td>
<td>${inv.accepted_at ? escapeHtml(inv.accepted_at) : ""}</td>
<td>${inv.status === "pending" ? `<span class="row">
<button type="button" data-invite-resend="${escapeHtml(inv.id)}">Resend</button>
<button type="button" data-invite-revoke="${escapeHtml(inv.id)}">Revoke</button>
</span>` : ""}</td>
</tr>`).join("")}
</tbody></table>`;

  const feedbackRows = feedback.length === 0
    ? `<p>No feedback yet.</p>`
    : `<table>
<thead><tr><th>When</th><th>From</th><th>Category</th>
<th>Summary</th><th>Detail</th><th>Context</th></tr></thead>
<tbody>${feedback.map((f) => `
<tr>
<td>${escapeHtml(f.created_at)}</td>
<td>${escapeHtml(f.user_email ?? String(f.user_id))}</td>
<td><span class="tag">${escapeHtml(f.category)}</span></td>
<td>${escapeHtml(f.summary)}</td>
<td>${f.detail ? escapeHtml(f.detail) : ""}</td>
<td>${f.context ? escapeHtml(f.context) : ""}</td>
</tr>`).join("")}
</tbody></table>`;

  const groupOptions = groups.map((g) =>
    `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join("");

  const flagBlocks = flags.length === 0
    ? `<p>No flags yet.</p>`
    : flags.map((f) => {
      const targetRows = f.targets.length === 0
        ? `<p class="muted">No targets — the default applies to everyone.</p>`
        : `<table>
<thead><tr><th>Target</th><th>State</th><th></th></tr></thead>
<tbody>${f.targets.map((t) => `
<tr>
<td>${t.target_type === "user"
    ? `user ${escapeHtml(t.user_email ?? String(t.user_id))}`
    : t.target_type === "group"
      ? `group ${escapeHtml(t.group_name ?? String(t.group_id))}`
      : `${t.percent}% of users`}</td>
<td>${t.target_type === "percent"
    ? ""
    : `<span class="tag${t.enabled ? " on" : ""}">${t.enabled ? "on" : "off"}</span>`}</td>
<td><span class="row">
${t.target_type === "percent" ? "" : `<button type="button" data-target-flip data-flag-id="${f.id}" data-target-type="${t.target_type}" data-user-id="${t.user_id ?? ""}" data-group-id="${t.group_id ?? ""}" data-enabled="${t.enabled ? "1" : "0"}">Flip</button>`}
<button type="button" data-target-remove data-flag-id="${f.id}" data-target-id="${t.id}">Remove</button>
</span></td>
</tr>`).join("")}
</tbody></table>`;
      return `<div class="flag-block">
<h3><code>${escapeHtml(f.key)}</code>
<span class="tag${f.default_enabled ? " on" : ""}">default ${f.default_enabled ? "on" : "off"}</span></h3>
${f.description ? `<p>${escapeHtml(f.description)}</p>` : ""}
${targetRows}
<div class="row v12">
<label class="switch">
<input type="checkbox" data-flag-default="${f.id}"${f.default_enabled ? " checked" : ""}>
<span class="track"></span>
</label>
<span>Default</span>
<button type="button" data-flag-delete="${f.id}">Delete flag</button>
</div>
<form data-target-form data-flag-id="${f.id}">
<p class="row">
<input type="email" placeholder="user email" data-target-email size="24">
<label><input type="checkbox" data-target-user-enabled checked> on</label>
<button type="submit">Add user target</button>
</p>
</form>
<form data-target-group-form data-flag-id="${f.id}">
<p class="row">
<select data-target-group>${groupOptions}</select>
<label><input type="checkbox" data-target-group-enabled checked> on</label>
<button type="submit">Add group target</button>
</p>
</form>
<form data-target-percent-form data-flag-id="${f.id}">
<p class="row">
<input type="number" min="0" max="100" step="1" placeholder="percent" data-target-percent size="6">
<button type="submit">Set percent rollout</button>
</p>
</form>
</div>`;
    }).join("\n");

  const groupBlocks = groups.length === 0
    ? `<p>No groups yet.</p>`
    : groups.map((g) => `
<div class="group-block">
<h3>${escapeHtml(g.name)}</h3>
${g.description ? `<p>${escapeHtml(g.description)}</p>` : ""}
${g.members.length === 0
    ? `<p class="muted">No members.</p>`
    : `<table>
<thead><tr><th>Member</th><th></th></tr></thead>
<tbody>${g.members.map((m) => `
<tr>
<td>${escapeHtml(m.email ?? String(m.user_id))}</td>
<td><button type="button" data-member-remove data-group-id="${g.id}" data-user-id="${m.user_id}">Remove</button></td>
</tr>`).join("")}
</tbody></table>`}
<form data-member-form data-group-id="${g.id}">
<p class="row">
<input type="email" placeholder="member email" data-member-email size="24">
<button type="submit">Add member</button>
<button type="button" data-group-delete="${g.id}">Delete group</button>
</p>
</form>
</div>`).join("\n");

  return htmlPage(200, pageShell({
    title: "Toolbox — Admin",
    user: resolved.user,
    current: "admin",
    wide: true,
    content: `
<h1>Toolbox admin</h1>
<p>Signed in as <strong>${escapeHtml(resolved.user.email ?? resolved.user.name ?? "")}</strong>.</p>
${emailDeliveryConfigured(env) ? "" : `<p class="notice" data-email-not-configured><strong>Email delivery not configured.</strong>
The EMAIL send_email binding is missing, so sign-in and invite emails are not being sent.</p>`}

<div class="admin-layout">
<aside class="admin-rail">
<nav aria-label="Admin sections">
<a class="admin-nav-item" href="#overview" data-admin-nav="overview" aria-current="true"><span>Overview</span></a>
<a class="admin-nav-item" href="#errors" data-admin-nav="errors"><span>Errors</span><span class="tag admin-badge" data-admin-badge="errors">${errorCount}</span></a>
<a class="admin-nav-item" href="#feedback" data-admin-nav="feedback"><span>Feedback</span><span class="tag admin-badge" data-admin-badge="feedback">${feedbackCount}</span></a>
<a class="admin-nav-item" href="#invites" data-admin-nav="invites"><span>Invites</span></a>
<a class="admin-nav-item" href="#flags" data-admin-nav="flags"><span>Flags</span></a>
<a class="admin-nav-item" href="#settings" data-admin-nav="settings"><span>Settings</span></a>
</nav>
<p class="admin-status" data-admin-status>${serviceStatus}</p>
</aside>

<div class="admin-panels">
<section class="admin-panel" data-admin-panel="overview">
<h2>Overview</h2>
<div class="stats">
${statBlock("Today", overview.today)}
${statBlock("Last 7 days", overview.last_7d)}
${statBlock("Last 30 days", overview.last_30d)}
</div>

<h2>Usage by module (30 days)</h2>
${moduleRows}
</section>

<section class="admin-panel" data-admin-panel="errors" hidden>
<h2>Recent errors</h2>
${errorRows}
</section>

<section class="admin-panel" data-admin-panel="feedback" hidden>
<h2>Feedback</h2>
<p>Submissions filed by users' assistants
(<code>submit_feedback</code> / <code>POST /api/v1/feedback</code>),
newest first, the 25 most recent. The <code>feedback</code> flag
in the Flags panel gates submissions; this list always shows what has arrived.
The full list is at <code>GET /api/v1/admin/feedback</code>.</p>
${feedbackRows}
</section>

<section class="admin-panel" data-admin-panel="invites" hidden>
<h2>Invites</h2>
<p>Invites always work, whether or not open signups are on. To go
invite-only, turn off <strong>Signups enabled</strong> in the Settings
panel; pending invites keep working. Fully closed means signups off
and no pending invites.</p>
<label class="field"><span>Email addresses (one per line, or comma-separated)</span>
<textarea id="invite-emails" rows="5"></textarea></label>
<label class="field"><span>Note (optional)</span>
<input id="invite-note" type="text" size="40"></label>
<p><button class="primary" id="invite-send" type="button">Send invites</button></p>
<div id="invite-results"></div>
<p id="invite-status" role="alert" class="error-text"></p>
${inviteRows}
${scriptTag("admin-invites.js")}
</section>

<section class="admin-panel" data-admin-panel="flags" hidden>
<h2>Feature flags</h2>
<p>Flags resolve per user: a user target beats group targets, which
beat a percentage rollout, which beats the flag's default. A flag
named <code>module:&lt;name&gt;</code> also gates that module's
tools and routes. Administration lives only here and in the admin
API — agents can read their own effective flags
(<code>GET /api/v1/flags</code>) but never change them.</p>
<form id="flag-create">
<label class="field"><span>New flag key</span>
<input id="flag-key" type="text" size="32" placeholder="module:expenses"></label>
<label class="field"><span>Description (optional)</span>
<input id="flag-description" type="text" size="40"></label>
<p class="row">
<label><input type="checkbox" id="flag-default"> default on</label>
<button class="primary" type="submit">Create flag</button>
</p>
</form>
${flagBlocks}
<h3>Groups</h3>
<form id="group-create">
<label class="field"><span>New group name</span>
<input id="group-name" type="text" size="32" placeholder="beta"></label>
<label class="field"><span>Description (optional)</span>
<input id="group-description" type="text" size="40"></label>
<p><button class="primary" type="submit">Create group</button></p>
</form>
${groupBlocks}
<p id="flag-status" role="alert" class="error-text"></p>
${scriptTag("admin-flags.js")}
</section>

<section class="admin-panel" data-admin-panel="settings" hidden>
<h2>Settings</h2>
<p>Kill switches take effect immediately. While the service is paused,
all API and MCP requests except these admin endpoints and /health are
refused. While signups are off, magic links still sign existing users
in but no longer create accounts.</p>
<div class="row v16">
<label class="switch">
<input type="checkbox" id="signups_enabled"${settings.signups_enabled ? " checked" : ""}>
<span class="track"></span>
</label>
<span><strong>Signups enabled</strong></span>
</div>
<div class="row v16">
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
${scriptTag("admin-settings.js")}
</section>
</div>
</div>
${scriptTag("admin-nav.js")}`,
  }));
}
