// Direct tests for the server-rendered page modules (issue #81):
// page-style, landing, account, connect, tools, docs, admin, and the
// test-outbox seam. These modules were previously reached only
// indirectly through app-level routing tests; here each handler is
// called directly, and — the point of the exercise — every
// user-controlled string that reaches a page is seeded hostile and
// asserted to come out escaped. Pages are tested as they are: a raw
// (unescaped) hostile string in the output is a failure of this test,
// i.e. a real XSS bug, not something to fix by editing expectations.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { first, run } from "../src/core/db.js";
import { registry } from "../src/index.js";
import {
  ASSET_VERSION, assetUrl, htmlPage, pageShell, scriptTag, siteHeader, TOOLBOX_CSS,
} from "../src/core/page-style.js";
import { handleLandingPage } from "../src/core/landing-page.js";
import { handleAccountPage } from "../src/core/account-page.js";
import { handleConnectPage } from "../src/core/connect-page.js";
import { SETUP_LINKS, SETUP_MUSE_LINE, SETUP_MUSE_PAYLOAD } from "../src/core/setup-links.js";
import { PAGE_ASSETS } from "../src/core/page-assets-content.js";
import { handleToolsPage } from "../src/core/tools-page.js";
import { handleAdminPage } from "../src/core/admin-page.js";
import { LLMS_TXT, handleDocsPage, handleLlmsTxt, renderMarkdown } from "../src/core/docs-page.js";
import {
  STAGING_ORIGIN, handleTestOutbox, isNonProductionOrigin, recordOutboxMessage, testOutboxEnabled,
} from "../src/core/test-outbox.js";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const BASE = "http://test";

// Hostile strings and their exactly-escaped forms (the escaper maps
// & < > " ' to &amp; &lt; &gt; &quot; &#39;).
const XSS = `<script>alert("xss")</script>`;
const XSS_ESCAPED = `&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;`;
const ATTR = `"><svg onload=alert(1)>`;
const ATTR_ESCAPED = `&quot;&gt;&lt;svg onload=alert(1)&gt;`;

async function harness() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  return db;
}

// A user whose stored name/email are hostile. Seeded past validation
// on purpose: the render layer must escape whatever is in the row.
async function hostileUser(db, { admin = false, tag = "" } = {}) {
  const user = await createUser(db, { name: "Victim", email: `victim${tag}@example.com` });
  // Emails are unique (#48): `tag` keeps two hostile users apart.
  const email = `${XSS}${tag}@example.com`;
  await run(db, "UPDATE core_users SET name = ?, email = ?, is_admin = ? WHERE id = ?",
    XSS, email, admin ? 1 : 0, user.id);
  return { ...user, name: XSS, email, is_admin: admin ? 1 : 0 };
}

async function sessionRequest(db, userId, path) {
  const { token } = await createSession(db, userId);
  return new Request(`${BASE}${path}`, { headers: { cookie: `tb_session=${token}` } });
}

function assertEscaped(body, raw, escaped) {
  assert.ok(body.includes(escaped), `escaped form present: ${escaped}`);
  assert.ok(!body.includes(raw), `raw hostile string absent: ${raw}`);
}

// ---------- page-style ----------

test("page-style: pageShell escapes the title and wires the versioned stylesheet", () => {
  const html = pageShell({ title: XSS, content: "<p>body</p>" });
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes(`<title>${XSS_ESCAPED}</title>`));
  assert.ok(!html.includes(`<title>${XSS}</title>`));
  assert.ok(html.includes(`href="${assetUrl("pages.css")}"`));
  assert.ok(html.includes("<p>body</p>"), "content is trusted HTML and passes through");
  assert.match(assetUrl("pages.css"), /^\/assets\/pages\.css\?v=[0-9a-f]{8}$/);
  assert.match(ASSET_VERSION, /^[0-9a-f]{8}$/);
  assert.equal(scriptTag("site.js"), `<script src="${assetUrl("site.js")}" defer></script>`);
  assert.ok(TOOLBOX_CSS.includes("--accent: #3d5a80"), "the shared stylesheet is the design system");
  const wide = pageShell({ title: "t", wide: true, content: "" });
  assert.ok(wide.includes(`<body class="wide">`));
});

test("page-style: siteHeader variants (anonymous, user, admin, current page)", () => {
  const anon = siteHeader();
  assert.ok(anon.includes(`<a href="/">Sign in</a>`));
  assert.ok(!anon.includes("/admin"));

  const user = siteHeader({ user: { is_admin: 0 }, current: "tools" });
  assert.ok(user.includes(`<a href="/account">Account</a>`));
  assert.ok(user.includes(`<a href="/tools" aria-current="page">Modules &amp; tokens</a>`));
  assert.ok(!user.includes(`<a href="/admin"`), "no admin link for non-admins");

  const admin = siteHeader({ user: { is_admin: 1 }, current: "admin" });
  assert.ok(admin.includes(`<a href="/admin" aria-current="page">Admin</a>`));
});

test("page-style: htmlPage wraps a body with status and HTML content type", async () => {
  const res = htmlPage(418, "<p>teapot</p>");
  assert.equal(res.status, 418);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(await res.text(), "<p>teapot</p>");
});

// ---------- mobile (issue #158) ----------

test("mobile: every public page serves the viewport meta (#158)", async () => {
  const db = await harness();
  const user = await createUser(db, { name: "M", email: "mobile@example.com" });
  const meta = `<meta name="viewport" content="width=device-width, initial-scale=1">`;
  const pages = [
    await (await handleLandingPage(db, new Request(`${BASE}/`))).text(),
    await (await handleLandingPage(db, await sessionRequest(db, user.id, "/"))).text(),
    await (await handleConnectPage(db, new Request(`${BASE}/connect`), registry)).text(),
    await (await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry)).text(),
    await (await handleToolsPage(db, new Request(`${BASE}/tools`))).text(),
    await (await handleAccountPage(db, await sessionRequest(db, user.id, "/account"))).text(),
  ];
  for (const body of pages) assert.ok(body.includes(meta), "viewport meta present");
});

test("mobile: the shared stylesheet carries the phone-width treatment (#158)", () => {
  assert.ok(TOOLBOX_CSS.includes("@media (max-width: 760px)"), "phone breakpoint present");
  assert.ok(TOOLBOX_CSS.includes("min-height: 44px"), "44px tap targets");
  assert.ok(TOOLBOX_CSS.includes("font-size: 16px"), "16px inputs (no iOS focus zoom)");
  assert.ok(TOOLBOX_CSS.includes("attr(data-label)"), "stacked tables label their cells");
  assert.ok(TOOLBOX_CSS.includes("body:not(.wide)"), "scoped off the wide (admin/docs) pages");
});

test("mobile: stacked-table cells carry data labels (#158)", async () => {
  const db = await harness();
  const user = await createUser(db, { name: "M", email: "labels@example.com" });
  await issueToken(db, user.id, "phone");
  const res = await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry);
  const body = await res.text();
  for (const label of ["Created", "Last used", "Status"]) {
    assert.ok(body.includes(`data-label="${label}"`), `connect token cell labelled ${label}`);
  }
  assert.ok(PAGE_ASSETS["tools.js"].includes(`dataset.label = "Last used"`),
    "the tools page script labels its token cells the same way");
  assert.ok(PAGE_ASSETS["account.js"].includes(`dataset.label = "Signed in"`),
    "the account page script labels its session cells");
  assert.ok(PAGE_ASSETS["account.js"].includes(`dataset.label = "Connected"`),
    "the account page script labels its connection cells");
});

// ---------- landing page ----------

test("landing: anonymous visitors get the sign-in form", async () => {
  const db = await harness();
  const res = await handleLandingPage(db, new Request(`${BASE}/`));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes(`<form id="signin">`));
  assert.ok(!body.includes("Signed in as"));
});

test("landing: account-deleted notice renders; unknown notices do not", async () => {
  const db = await harness();
  const deleted = await (await handleLandingPage(db,
    new Request(`${BASE}/?notice=account-deleted`))).text();
  assert.ok(deleted.includes("Your account has been deleted."));
  const other = await (await handleLandingPage(db,
    new Request(`${BASE}/?notice=${encodeURIComponent(XSS)}`))).text();
  assert.ok(!other.includes(XSS) && !other.includes("notice\">"), "no notice block for unknown values");
});

test("landing: signed-in user's email is escaped", async () => {
  const db = await harness();
  const user = await hostileUser(db);
  const res = await handleLandingPage(db, await sessionRequest(db, user.id, "/"));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("Signed in as"));
  assertEscaped(body, user.email, `${XSS_ESCAPED}@example.com`);
});

// ---------- account page ----------

test("account: anonymous visitors are redirected to the landing page", async () => {
  const db = await harness();
  const res = await handleAccountPage(db, new Request(`${BASE}/account`));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/");
});

test("account: signed-in page renders tabs with the email escaped", async () => {
  const db = await harness();
  const user = await hostileUser(db);
  const res = await handleAccountPage(db, await sessionRequest(db, user.id, "/account"));
  assert.equal(res.status, 200);
  const body = await res.text();
  for (const tab of ["profile", "sessions", "connections", "billing", "delete"]) {
    assert.ok(body.includes(`data-tab="${tab}"`), `tab ${tab} present`);
  }
  assertEscaped(body, user.email, `${XSS_ESCAPED}@example.com`);
  assert.ok(body.includes(`id="connections"`), "the Connections panel has its list container");
  assert.ok(body.includes("disconnects every connected assistant"),
    "the page says what sign out everywhere does to connections (#76)");
});

// ---------- connect page ----------

test("connect: signed-out visitors get the email form", async () => {
  const db = await harness();
  const res = await handleConnectPage(db, new Request(`${BASE}/connect`), registry);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("Sign in to Toolbox"));
  assert.ok(body.includes(`<form id="signin">`));
});

test("connect: account view escapes the user email and token labels", async () => {
  const db = await harness();
  const user = await hostileUser(db);
  await issueToken(db, user.id, XSS);
  await registry.setEnabled(db, user.id, "calories", true);
  const res = await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("Your Toolbox account"));
  assert.ok(body.includes("Your tools"), "module list renders");
  assertEscaped(body, user.email, `${XSS_ESCAPED}@example.com`);
  assertEscaped(body, XSS, XSS_ESCAPED);
});

test("connect: account view renders the 'Set up with your AI' links (#156)", async () => {
  const db = await harness();
  const user = await createUser(db, { name: "New", email: "setup@example.com" });
  const res = await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("Set up with your AI"), "the section heading renders");
  for (const { name, url } of SETUP_LINKS) {
    assert.ok(body.includes(`href="${url}"`), `${name} setup link renders with its built href`);
    assert.ok(body.includes(`Set up with ${name}`), `${name} setup link is labelled`);
  }
  assert.ok(
    body.indexOf("Set up with your AI") < body.indexOf("Access tokens"),
    "the setup section sits above the manual token steps",
  );
  assert.ok(body.includes(SETUP_MUSE_LINE), "the Muse instruction line renders under the buttons");
});

test("connect: Muse line carries a Copy button with the exact payload (#156)", async () => {
  const db = await harness();
  const user = await createUser(db, { name: "New", email: "copy@example.com" });
  const res = await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('id="copy-muse"'), "the copy button renders next to the Muse line");
  assert.ok(
    body.includes(`data-copy="${SETUP_MUSE_PAYLOAD}"`),
    "the button carries the exact Muse payload as its copy text",
  );
  // The served page script wires the button to the clipboard.
  const script = PAGE_ASSETS["connect-account.js"];
  assert.ok(script.includes("copy-muse"), "the connect account script handles the copy button");
  assert.ok(script.includes("navigator.clipboard.writeText"), "the script copies via the clipboard API");
});

test("connect: the flag-gated expenses module's toggle is disabled (#176)", async () => {
  const db = await harness();
  const user = await createUser(db, { name: "Tyler", email: "toggles@example.com" });
  await registry.setEnabled(db, user.id, "calories", true);
  const res = await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes(`data-module="expenses" disabled>`), "gated toggle is inert");
  assert.ok(body.includes(`data-module="calories" checked>`), "implemented toggle stays live");
});

test("connect: a gated-off module's toggle is disabled and labelled (#166)", async () => {
  const db = await harness();
  const user = await createUser(db, { name: "Tyler", email: "gated@example.com" });
  const res = await handleConnectPage(db, await sessionRequest(db, user.id, "/connect"), registry);
  assert.equal(res.status, 200);
  const body = await res.text();
  // Migration 0019 seeds module:recipes default OFF, so recipes is
  // gated for this user: its switch renders inert, the same treatment
  // /tools gives a module the catalogue reports available: false —
  // a live switch would only ever PATCH into a refusal.
  assert.ok(body.includes(`data-module="recipes" disabled>`), "gated toggle is inert");
  assert.ok(body.includes("(not available yet)"), "gated module is labelled not available yet");
  assert.ok(body.includes(`data-module="calories">`), "ungated toggle stays live");
});

// ---------- tools page ----------

test("tools: public shell renders with and without a session", async () => {
  const db = await harness();
  const anon = await handleToolsPage(db, new Request(`${BASE}/tools`));
  assert.equal(anon.status, 200);
  const anonBody = await anon.text();
  assert.ok(anonBody.includes("Choose your tools"));
  assert.ok(anonBody.includes(`<a href="/">Sign in</a>`), "no user in the header when anonymous");

  const user = await createUser(db, { name: "Tyler", email: "t@example.com" });
  const signed = await handleToolsPage(db, await sessionRequest(db, user.id, "/tools"));
  assert.equal(signed.status, 200);
  const signedBody = await signed.text();
  assert.ok(signedBody.includes(`<a href="/tools" aria-current="page">Modules &amp; tokens</a>`));

  const bare = await handleToolsPage(null, null);
  assert.equal(bare.status, 200, "the shell renders even with no db/request");
});

// ---------- docs page ----------

test("docs: /docs renders the agent guide inside the shell; /llms.txt is plain text", async () => {
  const res = handleDocsPage();
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("<title>Toolbox — Agent guide</title>"));
  assert.ok(body.includes("<h1>Toolbox — Agent Guide</h1>"), "guide markdown rendered to HTML");

  const llms = handleLlmsTxt();
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get("content-type") ?? "", /text\/plain/);
  assert.equal(await llms.text(), LLMS_TXT);
  assert.ok(LLMS_TXT.includes("https://toolbox.txe.app/mcp"));
});

test("docs: renderMarkdown escapes hostile content in every construct", () => {
  assert.equal(renderMarkdown(`# Hello ${XSS}`), `<h1>Hello ${XSS_ESCAPED}</h1>`);
  assert.equal(renderMarkdown(`a ${XSS} b`), `<p>a ${XSS_ESCAPED} b</p>`);
  assert.equal(
    renderMarkdown("```\n</pre>" + XSS + "\n```"),
    `<pre>&lt;/pre&gt;${XSS_ESCAPED}</pre>`,
    "fenced code cannot break out of the <pre>",
  );
  assert.equal(renderMarkdown("use `<b>bold</b>` here"),
    "<p>use <code>&lt;b&gt;bold&lt;/b&gt;</code> here</p>");
  assert.equal(renderMarkdown("- one\n- " + XSS), `<ul><li>one</li><li>${XSS_ESCAPED}</li></ul>`);
  assert.equal(
    renderMarkdown("| H |\n| - |\n| " + XSS + " |"),
    `<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>${XSS_ESCAPED}</td></tr></tbody></table>`,
  );
});

test("docs: renderMarkdown inline formatting and links", () => {
  assert.equal(renderMarkdown("**bold** and *em*"),
    "<p><strong>bold</strong> and <em>em</em></p>");
  assert.equal(renderMarkdown("[guide](https://example.com/docs)"),
    `<p><a href="https://example.com/docs">guide</a></p>`);
  assert.equal(renderMarkdown(`[${XSS}](https://example.com)`),
    `<p><a href="https://example.com">${XSS_ESCAPED}</a></p>`,
    "link labels are escaped");
});

// ---------- admin page ----------

test("admin: signed-out and non-admin users get the plain 404 page", async () => {
  const db = await harness();
  const anon = await handleAdminPage(db, new Request(`${BASE}/admin`));
  assert.equal(anon.status, 404);
  assert.ok((await anon.text()).includes("Not found"));

  const user = await createUser(db, { name: "Plain", email: "p@example.com" });
  const nonAdmin = await handleAdminPage(db, await sessionRequest(db, user.id, "/admin"));
  assert.equal(nonAdmin.status, 404);
});

test("admin: empty state renders for an admin", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true });
  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("Toolbox admin"));
  assert.ok(body.includes("No errors in the last 30 days."));
  assert.ok(body.includes("No invites yet."));
  assert.ok(body.includes("No feedback yet."));
  // Not "No flags yet.": migration 0019 (#166) seeds the module:recipes
  // flag, migration 0020 (#17) seeds the `feedback` flag and migration
  // 0021 (#18) seeds the module:notes flag (all default off), so the
  // Flags section lists exactly those three on a fresh DB.
  assert.ok(body.includes("module:recipes"));
  assert.ok(body.includes("<code>feedback</code>"));
  assert.ok(body.includes("module:notes"));
  assert.ok(body.includes("No groups yet."));
  assertEscaped(body, admin.email, `${XSS_ESCAPED}@example.com`);
});

test("admin: sidebar rail carries badges and status, and sections render in panels (#170)", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true, tag: "sidebar" });
  const nowIso = new Date().toISOString();
  await run(db, `INSERT INTO core_request_log
    (request_id, ts, user_id, surface, name, module, status, duration_ms, error_code)
    VALUES ('sidebar-error-request', ?, ?, 'rest', 'sidebar_error', 'core', 500, 5, 'boom')`,
    nowIso, admin.id);
  await run(db, `INSERT INTO core_feedback (user_id, category, summary, created_at)
    VALUES (?, 'bug', 'Sidebar feedback one', ?)`, admin.id, nowIso);
  await run(db, `INSERT INTO core_feedback (user_id, category, summary, created_at)
    VALUES (?, 'praise', 'Sidebar feedback two', ?)`, admin.id, nowIso);

  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();

  for (const [name, label] of [
    ["overview", "Overview"],
    ["errors", "Errors"],
    ["feedback", "Feedback"],
    ["invites", "Invites"],
    ["flags", "Flags"],
    ["settings", "Settings"],
  ]) {
    assert.ok(body.includes(`href="#${name}" data-admin-nav="${name}"`),
      `rail links to the ${label} panel`);
    assert.ok(body.includes(`<span>${label}</span>`), `rail labels the ${label} panel`);
  }
  assert.ok(body.includes(
    `<span class="tag admin-badge" data-admin-badge="errors">1</span>`),
    "rail shows the true recent-error count");
  assert.ok(body.includes(
    `<span class="tag admin-badge" data-admin-badge="feedback">2</span>`),
    "rail shows the true feedback count");
  assert.ok(body.includes(
    `<p class="admin-status" data-admin-status>Service: live · Signups: off</p>`),
    "rail shows the service status from the loaded settings");

  const positions = [
    ["overview panel", body.indexOf(`data-admin-panel="overview"`)],
    ["overview stats", body.indexOf(`<div class="stats">`)],
    ["usage heading", body.indexOf(`<h2>Usage by module (30 days)</h2>`)],
    ["errors panel", body.indexOf(`data-admin-panel="errors"`)],
    ["error row", body.indexOf("sidebar_error")],
    ["feedback panel", body.indexOf(`data-admin-panel="feedback"`)],
    ["feedback row", body.indexOf("Sidebar feedback one")],
    ["invites panel", body.indexOf(`data-admin-panel="invites"`)],
    ["invite form", body.indexOf(`id="invite-emails"`)],
    ["flags panel", body.indexOf(`data-admin-panel="flags"`)],
    ["flag form", body.indexOf(`id="flag-create"`)],
    ["settings panel", body.indexOf(`data-admin-panel="settings"`)],
    ["settings toggle", body.indexOf(`id="signups_enabled"`)],
  ];
  for (const [label, position] of positions) assert.ok(position >= 0, `${label} renders`);
  assert.deepEqual(
    positions.map(([, position]) => position),
    [...positions.map(([, position]) => position)].sort((a, b) => a - b),
    "each section's content renders inside its panel, in rail order",
  );
  assert.ok(body.includes(`<section class="admin-panel" data-admin-panel="overview">`),
    "the overview panel starts visible");
  for (const name of ["errors", "feedback", "invites", "flags", "settings"]) {
    assert.ok(body.includes(`<section class="admin-panel" data-admin-panel="${name}" hidden>`),
      `the ${name} panel starts hidden`);
  }
  assert.ok(body.includes(`src="${assetUrl("admin-nav.js")}"`),
    "the admin page loads the panel-switching script");

  const navScript = PAGE_ASSETS["admin-nav.js"];
  assert.ok(navScript.includes("window.location.hash"), "the script reads the URL hash");
  assert.ok(navScript.includes(`addEventListener("hashchange"`),
    "the script follows hash changes");
  assert.ok(navScript.includes("[data-admin-panel]"), "the script switches the panels");
  assert.ok(navScript.includes(`: "overview"`), "unknown hashes fall back to overview");

  const settingsScript = PAGE_ASSETS["admin-settings.js"];
  assert.ok(settingsScript.includes("[data-admin-status]"),
    "the settings script refreshes the rail status line after a save");
  assert.ok(settingsScript.includes("Service: "),
    "the settings script recomputes the status text from the saved settings");

  // The email warning renders with no EMAIL binding in this harness.
  // It sits above the layout, outside every panel, so it is visible
  // no matter which panel a deep link lands on.
  const noticeAt = body.indexOf("data-email-not-configured");
  assert.ok(noticeAt >= 0, "the email notice renders when EMAIL is unconfigured");
  assert.ok(noticeAt < body.indexOf(`<div class="admin-layout">`),
    "the email notice renders above the admin layout");
  assert.ok(noticeAt < body.indexOf("data-admin-panel="),
    "the email notice renders outside every admin panel");
  assert.ok(TOOLBOX_CSS.includes(".admin-layout"), "the shared stylesheet lays out the sidebar");
  assert.ok(TOOLBOX_CSS.includes(".admin-nav-item { flex: 1 1 7rem; }"),
    "the rail collapses to a wrapping row at narrow widths");
});

test("admin: rail badges show true counts above the panels' 25-row cap (#170)", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true, tag: "badgecap" });
  const nowIso = new Date().toISOString();
  for (let i = 1; i <= 30; i++) {
    await run(db, `INSERT INTO core_request_log
      (request_id, ts, user_id, surface, name, module, status, duration_ms, error_code)
      VALUES (?, ?, ?, 'rest', 'cap_error', 'core', 500, 5, 'boom')`,
      `cap-error-${i}`, nowIso, admin.id);
    await run(db, `INSERT INTO core_feedback (user_id, category, summary, created_at)
      VALUES (?, 'bug', ?, ?)`, admin.id, `Cap feedback ${i}`, nowIso);
  }

  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();

  assert.ok(body.includes(
    `<span class="tag admin-badge" data-admin-badge="errors">30</span>`),
    "the errors badge shows the true 30-day count, not the capped list size");
  assert.ok(body.includes(
    `<span class="tag admin-badge" data-admin-badge="feedback">30</span>`),
    "the feedback badge shows the true total, not the capped list size");
  assert.equal((body.match(/cap_error/g) ?? []).length, 25,
    "the errors panel still lists only the 25 most recent rows");
  assert.equal((body.match(/Cap feedback \d+/g) ?? []).length, 25,
    "the feedback panel still lists only the 25 most recent rows");
});

test("admin: flags empty state renders once every seeded flag is deleted", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true });
  // A fresh database's flags list is never empty: migrations 0019
  // (#166), 0020 (#17) and 0021 (#18) seed the module:recipes,
  // feedback and module:notes flags, so emptying the table is the
  // only way to reach the empty branch — pin it explicitly so it
  // cannot rot unseen. Delete every row, not just one seed, so the
  // test still reaches the empty state as more seeded flags land.
  await run(db, "DELETE FROM core_flags");
  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("No flags yet."));
});

test("admin: flags revamp — summary counts, pills, grouping, filter script (#172)", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true, tag: "flagsrevamp" });
  const member = await createUser(db, { name: "Member", email: "member@example.com" });
  const nowIso = new Date().toISOString();
  // Start from a known set: migrations seed module:recipes, feedback
  // and module:notes, so clear the table (as the empty-state test
  // does) and insert one flag per representative shape.
  await run(db, "DELETE FROM core_flags");
  const addFlag = async (key, description, def) => {
    await run(db, `INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)`, key, description, def, nowIso, nowIso);
    return first(db, "SELECT id FROM core_flags WHERE key = ?", key);
  };
  await addFlag("module:onmod", "Always on module", 1);
  await addFlag("module:offmod", null, 0);
  const roll = await addFlag("feature-roll", "Gradual rollout", 0);
  await run(db, `INSERT INTO core_flag_targets
    (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
    VALUES (?, 'percent', NULL, NULL, 25, 1, ?)`, roll.id, nowIso);
  const except = await addFlag("feature-except", "Owner only", 0);
  await run(db, `INSERT INTO core_flag_targets
    (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
    VALUES (?, 'user', ?, NULL, NULL, 1, ?)`, except.id, member.id, nowIso);
  const grp = await run(db,
    "INSERT INTO core_groups (name, description, created_at) VALUES (?, NULL, ?)",
    "beta-testers", nowIso);
  const groupId = grp.meta.last_row_id;
  const addTarget = async (flagId, type, enabled, extra = {}) => {
    await run(db, `INSERT INTO core_flag_targets
      (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
      flagId, type, extra.userId ?? null, extra.groupId ?? null,
      extra.percent ?? null, enabled, nowIso);
  };
  // Total-rollout baselines (#173): the baseline comes from the
  // rollout when it is total, not from the default.
  const total = await addFlag("feature-total", "Total rollout with one holdout", 0);
  await addTarget(total.id, "percent", 1, { percent: 100 });
  await addTarget(total.id, "user", 0, { userId: member.id });
  const zero = await addFlag("feature-zero", "Zero rollout", 0);
  await addTarget(zero.id, "percent", 1, { percent: 0 });
  // A target that agrees with the baseline is not an exception.
  const agree = await addFlag("feature-agree", "Agreeing user target", 1);
  await addTarget(agree.id, "user", 1, { userId: member.id });
  const groupexcept = await addFlag("feature-groupexcept", "Group exception", 0);
  await addTarget(groupexcept.id, "group", 1, { groupId });
  // Partial rollouts with deterministic targets (#173): the pill
  // names the exceptions instead of reading as a pure rollout.
  const rolluser = await addFlag("feature-rolluser", "Rollout with a user on", 0);
  await addTarget(rolluser.id, "percent", 1, { percent: 25 });
  await addTarget(rolluser.id, "user", 1, { userId: member.id });
  const rollgroup = await addFlag("feature-rollgroup", "Rollout with a group off", 0);
  await addTarget(rollgroup.id, "percent", 1, { percent: 25 });
  await addTarget(rollgroup.id, "group", 0, { groupId });

  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();

  // Summary strip: two on for everyone, six partial or targeted, two
  // fully off — derived from defaults plus targets, not the switches.
  assert.ok(body.includes(`<strong data-flag-count="on">2</strong> on for everyone`),
    "summary counts the default-on flags as on for everyone");
  assert.ok(body.includes(`<strong data-flag-count="partial">6</strong> partial or targeted`),
    "summary counts rollouts and exceptions as partial");
  assert.ok(body.includes(`<strong data-flag-count="off">2</strong> fully off`),
    "summary counts the default-off and zero-rollout flags as fully off");

  // Effective-state pills for the representative shapes.
  assert.ok(body.includes(`<span class="flag-pill on" data-flag-pill>ON — EVERYONE</span>`),
    "default-only on reads ON — EVERYONE");
  assert.ok(body.includes(`<span class="flag-pill off" data-flag-pill>OFF</span>`),
    "default-only off reads OFF");
  assert.ok(body.includes(`<span class="flag-pill partial" data-flag-pill>PARTIAL — 25%</span>`),
    "a percent target reads PARTIAL — 25%");
  assert.ok(body.includes(`<span class="flag-pill partial" data-flag-pill>OFF — EXCEPT 1 USER</span>`),
    "a default-off flag with one enabling user target names the exception");
  // Total-rollout baselines: 100% makes the baseline ON (so the
  // disabling user target is the exception), 0% makes it OFF, and a
  // target agreeing with the baseline is no exception at all.
  assert.ok(body.includes(`<span class="flag-pill partial" data-flag-pill>ON — EXCEPT 1 USER</span>`),
    "a 100% rollout with one disabling user target reads ON — EXCEPT 1 USER");
  assert.ok(body.includes(`data-flag-state="off" data-flag-search="feature-zero zero rollout"`),
    "a 0% rollout with no other targets is state off");
  assert.ok(body.includes(`data-flag-state="on" data-flag-search="feature-agree agreeing user target"`),
    "an enabling user target on a default-on flag keeps state on");
  assert.ok(body.includes(`<span class="flag-pill partial" data-flag-pill>OFF — EXCEPT 1 GROUP</span>`),
    "a default-off flag with one enabling group target names the group exception");
  // Partial rollouts name their deterministic exceptions in the pill.
  assert.ok(body.includes(`<span class="flag-pill partial" data-flag-pill>PARTIAL — 25% (+1 USER ON)</span>`),
    "a partial rollout with an enabling user target names it in the pill");
  assert.ok(body.includes(`<span class="flag-pill partial" data-flag-pill>PARTIAL — 25% (+1 GROUP OFF)</span>`),
    "a partial rollout with a disabling group target names it in the pill");

  // Plain-language reach summaries under the pills.
  assert.ok(body.includes("No targets — the default applies to everyone."));
  assert.ok(body.includes("Off by default · 25% rollout."));
  assert.ok(body.includes("Off by default · on for 1 user."));
  assert.ok(body.includes("Off by default · 100% rollout · off for 1 user."));
  assert.ok(body.includes("Off by default · 0% rollout."));
  assert.ok(body.includes("On by default · on for 1 user."));
  assert.ok(body.includes("Off by default · on for group beta-testers."));
  assert.ok(body.includes("Off by default · 25% rollout · on for 1 user."));
  assert.ok(body.includes("Off by default · 25% rollout · off for group beta-testers."));

  // The reach bar exists only where a percent rollout makes a
  // proportion true, and shows that proportion.
  assert.ok(body.includes(
    `<div class="reach-bar" aria-hidden="true"><span style="width:25%"></span></div>`),
    "the rollout flag renders a 25% reach bar");
  assert.ok(body.includes(
    `<div class="reach-bar" aria-hidden="true"><span style="width:100%"></span></div>`),
    "the total rollout renders a 100% reach bar");
  assert.ok(body.includes(
    `<div class="reach-bar" aria-hidden="true"><span style="width:0%"></span></div>`),
    "the zero rollout renders a 0% reach bar");
  assert.equal((body.match(/class="reach-bar"/g) ?? []).length, 5,
    "only the five percent-target flags render a reach bar");
  assert.ok(body.includes("Rollout: 25% of users"));
  assert.ok(body.includes("Rollout: 100% of users"));
  assert.ok(body.includes("Rollout: 0% of users"));

  // Last changed comes from the flag rows' updated_at.
  assert.ok(body.includes(`Last changed ${nowIso.slice(0, 10)}`),
    "cards show the flag's updated_at date");

  // Grouping: the Modules group and its cards precede Features.
  const modulesAt = body.indexOf(`data-flag-group="modules"`);
  const featuresAt = body.indexOf(`data-flag-group="features"`);
  assert.ok(modulesAt >= 0 && featuresAt > modulesAt, "Modules group renders before Features");
  const onmodAt = body.indexOf("<code>module:onmod</code>");
  const rollAt = body.indexOf("<code>feature-roll</code>");
  assert.ok(onmodAt > modulesAt && onmodAt < featuresAt,
    "module cards render inside the Modules group");
  assert.ok(rollAt > featuresAt, "feature cards render inside the Features group");

  // Cards carry the filter data and start with the targeting
  // breakdown collapsed; the existing action hooks survive inside it.
  assert.ok(body.includes(
    `data-flag-state="partial" data-flag-search="feature-except owner only"`),
    "cards carry state and search text for the client filter");
  assert.ok(body.includes(`<div class="flag-targeting" data-flag-targeting hidden>`),
    "targeting breakdowns start collapsed");
  assert.ok(body.includes("a member resolves on if any of their group targets is on"),
    "the targeting note states the group any-on-wins rule (#173)");
  assert.ok(body.includes(`data-target-form data-flag-id="${except.id}"`),
    "the add-user-target form keeps its hook");
  assert.ok(body.includes(`data-flag-default="${except.id}"`),
    "the default switch keeps its hook");

  // Search and filter controls render, and the served flags script
  // carries the filtering and expand/collapse behavior.
  assert.ok(body.includes(`id="flag-search"`), "the search input renders");
  assert.ok(body.includes(`data-flag-filter-state="partial"`), "state chips render");
  assert.ok(body.includes(`data-flag-filter-kind="module"`), "kind chips render");
  const flagsScript = PAGE_ASSETS["admin-flags.js"];
  assert.ok(flagsScript.includes(`getElementById("flag-search")`),
    "the flags script reads the search input");
  assert.ok(flagsScript.includes("card.dataset.flagState"),
    "the flags script filters cards by state");
  assert.ok(flagsScript.includes("card.dataset.flagKind"),
    "the flags script filters cards by kind");
  assert.ok(flagsScript.includes("card.dataset.flagSearch"),
    "the flags script filters cards by search text");
  assert.ok(flagsScript.includes("[data-flag-targeting]"),
    "the flags script toggles the targeting breakdown");
  assert.ok(TOOLBOX_CSS.includes(".flag-pill"), "the shared stylesheet styles the pill");
  assert.ok(TOOLBOX_CSS.includes(".flag-summary"), "the shared stylesheet styles the summary strip");
});

test("admin: flags panel loads past the default page cap (#173)", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true, tag: "flagscap" });
  const nowIso = new Date().toISOString();
  // 55 flags: more than PAGE_LIMIT_DEFAULT (50), so a default-capped
  // load would silently drop the last five from the summary counts
  // and from search.
  await run(db, "DELETE FROM core_flags");
  for (let i = 0; i < 55; i += 1) {
    const key = `bulk-flag-${String(i).padStart(2, "0")}`;
    await run(db, `INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at)
      VALUES (?, NULL, ?, ?, ?)`, key, i < 30 ? 1 : 0, nowIso, nowIso);
  }

  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();

  assert.ok(body.includes(`<strong data-flag-count="on">30</strong> on for everyone`),
    "summary counts all 30 default-on flags");
  assert.ok(body.includes(`<strong data-flag-count="off">25</strong> fully off`),
    "summary counts all 25 default-off flags, past the old 50 cap");
  assert.ok(body.includes("<code>bulk-flag-54</code>"),
    "the 55th flag renders, so search can find it");
});

test("admin: seeded hostile data is escaped in every table", async () => {
  const db = await harness();
  const admin = await hostileUser(db, { admin: true, tag: "admin" });
  const member = await hostileUser(db);
  const now = new Date();
  const nowIso = now.toISOString();
  const futureIso = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

  // Invite: email, note, and the id (rendered inside data-* attributes).
  await run(db, `INSERT INTO core_invites
    (id, email, token_hash, note, created_by, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ATTR, XSS, "hash-1", XSS, admin.id, nowIso, futureIso);
  // Error row: name, error_message, and the request_id prefix.
  await run(db, `INSERT INTO core_request_log
    (request_id, ts, user_id, surface, name, module, status, duration_ms, error_code, error_message)
    VALUES (?, ?, ?, 'rest', ?, ?, 500, 5, 'boom', ?)`,
    `${XSS}rest`, nowIso, admin.id, XSS, XSS, XSS);
  // A usage row whose module name is hostile.
  await run(db, `INSERT INTO core_request_log
    (request_id, ts, user_id, surface, name, module, status, duration_ms)
    VALUES ('req-ok', ?, ?, 'mcp', 'get_today', ?, 200, 5)`,
    nowIso, admin.id, XSS);
  // Flag + group + membership + a user target at the hostile member.
  await run(db, `INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at)
    VALUES (?, ?, 0, ?, ?)`, XSS, XSS, nowIso, nowIso);
  const flag = await first(db, "SELECT id FROM core_flags WHERE key = ?", XSS);
  await run(db, `INSERT INTO core_groups (name, description, created_at) VALUES (?, ?, ?)`,
    XSS, XSS, nowIso);
  const group = await first(db, "SELECT id FROM core_groups WHERE name = ?", XSS);
  await run(db, "INSERT INTO core_group_members (group_id, user_id) VALUES (?, ?)",
    group.id, member.id);
  await run(db, `INSERT INTO core_flag_targets
    (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
    VALUES (?, 'user', ?, NULL, NULL, 1, ?)`, flag.id, member.id, nowIso);

  const res = await handleAdminPage(db, await sessionRequest(db, admin.id, "/admin"));
  assert.equal(res.status, 200);
  const body = await res.text();
  assertEscaped(body, XSS, XSS_ESCAPED);
  assertEscaped(body, ATTR, ATTR_ESCAPED);
  assert.ok(!body.includes(member.email), "member email never appears raw");
  assert.ok(body.includes(`${XSS_ESCAPED}@example.com`), "member email appears escaped");
});

// ---------- test outbox ----------

test("test-outbox: origin allowlist (staging + loopback only)", () => {
  assert.equal(STAGING_ORIGIN, "https://staging.toolbox.txe.app");
  assert.equal(isNonProductionOrigin(STAGING_ORIGIN), true);
  assert.equal(isNonProductionOrigin("http://localhost:8791"), true);
  assert.equal(isNonProductionOrigin("http://127.0.0.1:8791"), true);
  assert.equal(isNonProductionOrigin("https://toolbox.txe.app"), false, "production stays off");
  assert.equal(isNonProductionOrigin("https://evil.example.com"), false);
  assert.equal(isNonProductionOrigin("https://user:pass@localhost"), false, "credentials refused");
  assert.equal(isNonProductionOrigin("http://localhost/some/path"), false, "paths refused");
  assert.equal(isNonProductionOrigin("not a url"), false);
  assert.equal(isNonProductionOrigin(""), false);
  assert.equal(isNonProductionOrigin(undefined), false);
  assert.equal(isNonProductionOrigin(null), false);
});

test("test-outbox: enabled only with TEST_OUTBOX=1 on a non-production origin", () => {
  assert.equal(testOutboxEnabled({ TEST_OUTBOX: "1", APP_BASE_URL: STAGING_ORIGIN }), true);
  assert.equal(testOutboxEnabled({ TEST_OUTBOX: "1", APP_BASE_URL: "https://toolbox.txe.app" }), false);
  assert.equal(testOutboxEnabled({ TEST_OUTBOX: "0", APP_BASE_URL: STAGING_ORIGIN }), false);
  assert.equal(testOutboxEnabled({ APP_BASE_URL: STAGING_ORIGIN }), false);
  assert.equal(testOutboxEnabled({}), false);
  assert.equal(testOutboxEnabled(undefined), false);
});

test("test-outbox: record + read back the latest message; errors for bad queries", async () => {
  const db = await harness();
  await recordOutboxMessage(db, { to: "user@example.com", subject: "Sign in", body: "link one" });
  const res = await handleTestOutbox(db, new URL(`${BASE}/__test__/outbox?email=user@example.com`));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const got = await res.json();
  assert.equal(got.to, "user@example.com");
  assert.equal(got.subject, "Sign in");
  assert.equal(got.body, "link one");

  // The lookup trims and lowercases the query parameter.
  const normalized = await handleTestOutbox(db,
    new URL(`${BASE}/__test__/outbox?email=${encodeURIComponent("  USER@example.com ")}`));
  assert.equal(normalized.status, 200);

  // Latest stored message wins (separate address, seeded directly for
  // distinct timestamps).
  await run(db, `INSERT INTO core_test_outbox (id, to_email, subject, body, created_at)
    VALUES ('m-old', 'multi@example.com', 'Old', 'old body', '2026-01-01T00:00:00.000Z')`);
  await run(db, `INSERT INTO core_test_outbox (id, to_email, subject, body, created_at)
    VALUES ('m-new', 'multi@example.com', 'New', 'new body', '2026-01-02T00:00:00.000Z')`);
  const latest = await (await handleTestOutbox(db,
    new URL(`${BASE}/__test__/outbox?email=multi@example.com`))).json();
  assert.equal(latest.subject, "New");
  assert.equal(latest.body, "new body");

  await assert.rejects(
    () => handleTestOutbox(db, new URL(`${BASE}/__test__/outbox`)),
    (err) => err.status === 400,
    "missing email is a 400",
  );
  await assert.rejects(
    () => handleTestOutbox(db, new URL(`${BASE}/__test__/outbox?email=nobody@example.com`)),
    (err) => err.status === 404 && err.code === "outbox_empty",
    "an empty outbox is a 404 with the outbox_empty code",
  );
});
