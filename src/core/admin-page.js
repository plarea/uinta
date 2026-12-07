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
import { PAGE_LIMIT_MAX } from "./pagination.js";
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

// Plain-language presentation of one flag's effective state (#172).
// Derived from the flag's default plus its targets under the same
// precedence the evaluator uses (user target > group targets >
// percent > default, core/flags.js): the pill and summary describe
// who the flag reaches; they never change how it resolves. A reach
// proportion is only stated when a percent target makes one true.
function flagPresentation(f) {
  const userTargets = f.targets.filter((t) => t.target_type === "user");
  const groupTargets = f.targets.filter((t) => t.target_type === "group");
  const percentTarget = f.targets.find((t) => t.target_type === "percent");
  const percent = percentTarget ? percentTarget.percent : null;
  // The baseline is what applies with no user/group targets: the
  // default, or the rollout when it is total (100% on, 0% off).
  // User/group targets that disagree with the baseline are the
  // exceptions a reader needs called out; ones that agree change
  // nothing (they still outrank the rollout for their members,
  // which the summary names).
  const baseline = percent !== null
    ? (percent === 100 ? true : percent === 0 ? false : null)
    : f.default_enabled;
  const exceptions = baseline === null
    ? []
    : [...userTargets, ...groupTargets].filter((t) => t.enabled !== baseline);
  const partialRollout = percent !== null && percent > 0 && percent < 100;

  let pill, state;
  if (partialRollout) {
    pill = `PARTIAL — ${percent}%`;
    // Against a probabilistic baseline every user/group target is an
    // exception: enabled ones are deterministically on, disabled ones
    // deterministically off. Name them in the pill so a targeted
    // rollout does not read as a pure one.
    const named = [];
    const nameTargets = (targets, enabled, label) => {
      const n = targets.filter((t) => t.enabled === enabled).length;
      if (n > 0) named.push(`${n} ${label}${n === 1 ? "" : "S"} ${enabled ? "ON" : "OFF"}`);
    };
    nameTargets(userTargets, true, "USER");
    nameTargets(userTargets, false, "USER");
    nameTargets(groupTargets, true, "GROUP");
    nameTargets(groupTargets, false, "GROUP");
    if (named.length > 0) pill += ` (+${named.join(", ")})`;
    state = "partial";
  } else if (exceptions.length > 0) {
    const users = exceptions.filter((t) => t.target_type === "user").length;
    const groups = exceptions.length - users;
    const parts = [];
    if (users > 0) parts.push(`${users} USER${users === 1 ? "" : "S"}`);
    if (groups > 0) parts.push(`${groups} GROUP${groups === 1 ? "" : "S"}`);
    pill = `${baseline ? "ON" : "OFF"} — EXCEPT ${parts.join(", ")}`;
    state = "partial";
  } else {
    const on = baseline ?? f.default_enabled;
    pill = on ? "ON — EVERYONE" : "OFF";
    state = on ? "on" : "off";
  }

  let summary;
  if (f.targets.length === 0) {
    summary = "No targets — the default applies to everyone.";
  } else {
    const parts = [f.default_enabled ? "On by default" : "Off by default"];
    if (percent !== null) parts.push(`${percent}% rollout`);
    const usersOn = userTargets.filter((t) => t.enabled).length;
    const usersOff = userTargets.length - usersOn;
    if (usersOn > 0) parts.push(`on for ${usersOn} user${usersOn === 1 ? "" : "s"}`);
    if (usersOff > 0) parts.push(`off for ${usersOff} user${usersOff === 1 ? "" : "s"}`);
    for (const t of groupTargets) {
      parts.push(`${t.enabled ? "on" : "off"} for group ${t.group_name ?? t.group_id}`);
    }
    summary = `${parts.join(" · ")}.`;
  }
  return { pill, state, summary, percent };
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
    listFlagsWithTargets(db, { limit: PAGE_LIMIT_MAX }),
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

  const flagViews = flags.map((f) => ({
    f,
    pres: flagPresentation(f),
    kind: f.key.startsWith("module:") ? "module" : "feature",
  }));

  const flagCard = ({ f, pres, kind }) => {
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
    const searchText = `${f.key} ${f.description ?? ""}`.toLowerCase();
    return `<article class="flag-card" data-flag-card data-flag-kind="${kind}" data-flag-state="${pres.state}" data-flag-search="${escapeHtml(searchText)}">
<div class="flag-card-head">
<h4><code>${escapeHtml(f.key)}</code></h4>
<span class="flag-pill ${pres.state}" data-flag-pill>${escapeHtml(pres.pill)}</span>
</div>
${f.description ? `<p>${escapeHtml(f.description)}</p>` : ""}
<p class="flag-reach">${escapeHtml(pres.summary)}</p>
${pres.percent !== null ? `<div class="reach-bar" aria-hidden="true"><span style="width:${pres.percent}%"></span></div>
<p class="muted">Rollout: ${pres.percent}% of users</p>` : ""}
${f.updated_at ? `<p class="muted">Last changed ${escapeHtml(String(f.updated_at).slice(0, 10))}</p>` : ""}
<div class="row v12">
<label class="switch">
<input type="checkbox" data-flag-default="${f.id}"${f.default_enabled ? " checked" : ""}>
<span class="track"></span>
</label>
<span>Default</span>
<button type="button" data-flag-delete="${f.id}">Delete flag</button>
</div>
<button type="button" data-flag-expand aria-expanded="false">Targeting</button>
<div class="flag-targeting" data-flag-targeting hidden>
${targetRows}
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
<p class="muted">Resolution order: a user target beats group targets,
which beat a percentage rollout, which beats the default. Within
groups, a member resolves on if any of their group targets is on, so
an exception count names target rows: a member of several groups
follows their most permissive group target.</p>
</div>
</article>`;
  };

  const flagGroupSection = (name, label, views) => (views.length === 0 ? "" : `
<div class="flag-group" data-flag-group="${name}">
<h3>${label}</h3>
${views.map(flagCard).join("\n")}
</div>`);

  const flagBlocks = flags.length === 0
    ? `<p>No flags yet.</p>`
    : flagGroupSection("modules", "Modules", flagViews.filter((v) => v.kind === "module"))
      + flagGroupSection("features", "Features", flagViews.filter((v) => v.kind === "feature"))
      + `\n<p class="muted" data-flag-nomatch hidden>No flags match the current search or filters.</p>`;

  const flagCounts = { on: 0, partial: 0, off: 0 };
  for (const v of flagViews) flagCounts[v.pres.state] += 1;
  const flagSummary = flags.length === 0 ? "" : `
<div class="flag-summary" data-flag-summary>
<span><strong data-flag-count="on">${flagCounts.on}</strong> on for everyone</span>
<span><strong data-flag-count="partial">${flagCounts.partial}</strong> partial or targeted</span>
<span><strong data-flag-count="off">${flagCounts.off}</strong> fully off</span>
</div>`;

  const flagTools = flags.length === 0 ? "" : `
<div class="flag-tools">
<label class="field"><span>Search flags</span>
<input type="search" id="flag-search" placeholder="module:notes, feedback, …"></label>
<div class="row" role="group" aria-label="Filter flags by state">
<button type="button" class="chip" data-flag-filter-state="all" aria-pressed="true">All states</button>
<button type="button" class="chip" data-flag-filter-state="on" aria-pressed="false">On</button>
<button type="button" class="chip" data-flag-filter-state="off" aria-pressed="false">Off</button>
<button type="button" class="chip" data-flag-filter-state="partial" aria-pressed="false">Partial / targeted</button>
</div>
<div class="row" role="group" aria-label="Filter flags by kind">
<button type="button" class="chip" data-flag-filter-kind="all" aria-pressed="true">All kinds</button>
<button type="button" class="chip" data-flag-filter-kind="module" aria-pressed="false">Modules</button>
<button type="button" class="chip" data-flag-filter-kind="feature" aria-pressed="false">Features</button>
</div>
</div>`;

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
${flagSummary}
<p>Flags resolve per user: a user target beats group targets, which
beat a percentage rollout, which beats the flag's default. A flag
named <code>module:&lt;name&gt;</code> also gates that module's
tools and routes. Administration lives only here and in the admin
API — agents can read their own effective flags
(<code>GET /api/v1/flags</code>) but never change them.</p>
${flagTools}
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
