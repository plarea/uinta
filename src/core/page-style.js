// Shared page chrome for every server-rendered Toolbox page (/, /account,
// /tools, /connect, /admin, and the sign-in flow pages). One stylesheet,
// one shell, so the pages cannot drift apart.
//
// Design system (approved mockup, issue #26 — non-negotiable):
//   - System font stack only; monospace for data values.
//   - One accent: muted steel blue #3D5A80. Neutrals otherwise.
//   - 1px rules/borders instead of cards and shadows. Radius 3px.
//   - Spacing rhythm: 8 / 16 / 24 / 32.
//   - Tables: aligned columns, tabular figures, row rules.
//   - Unified control heights (32px) for inputs and buttons.
//   - Light and dark mode via prefers-color-scheme.
//   - No gradients, glass, oversized rounded cards, decorative shadows,
//     emoji icons, hero sections, or glow palettes. Plain, factual copy.

import { PAGE_ASSETS } from "./page-assets-content.js";

// Local copy of the escaper (core/magic-links.js has the canonical one)
// so this module stays import-cycle-free: the sign-in flow pages import
// the shell from here.
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export const TOOLBOX_CSS = `
:root {
  color-scheme: light dark;
  --accent: #3d5a80;
  --accent-fg: #ffffff;
  --fg: #1c1e21;
  --muted: #5b6068;
  --border: #d4d7dc;
  --rule: #e3e5e9;
  --bg: #ffffff;
  --panel: #f6f7f8;
  --danger: #a31621;
  --ok: #1e6b34;
}
@media (prefers-color-scheme: dark) {
  :root {
    --accent: #7d9cc4;
    --accent-fg: #10141a;
    --fg: #e4e6e9;
    --muted: #9aa0a8;
    --border: #3a3f46;
    --rule: #2b2f35;
    --bg: #17191d;
    --panel: #1e2126;
    --danger: #e58a93;
    --ok: #7fc48f;
  }
}
* { box-sizing: border-box; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
    "Helvetica Neue", Arial, sans-serif;
  line-height: 1.5; font-size: 15px; color: var(--fg); background: var(--bg);
  max-width: 44rem; margin: 0 auto; padding: 0 16px 32px;
}
body.wide { max-width: 60rem; }
h1 { font-size: 20px; font-weight: 600; margin: 24px 0 8px; }
h2 { font-size: 16px; font-weight: 600; margin: 32px 0 8px;
  padding-bottom: 8px; border-bottom: 1px solid var(--rule); }
p { margin: 8px 0; }
a { color: var(--accent); }
code, pre, .mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
}
.muted { color: var(--muted); }
.error-text { color: var(--danger); }
header.site {
  display: flex; align-items: baseline; gap: 24px;
  padding: 16px 0; border-bottom: 1px solid var(--border);
}
header.site .wordmark { font-weight: 700; font-size: 16px; color: var(--fg);
  text-decoration: none; }
header.site nav { display: flex; gap: 16px; margin-left: auto;
  align-items: baseline; }
header.site nav a { color: var(--fg); text-decoration: none; font-size: 14px; }
header.site nav a:hover { text-decoration: underline; }
header.site nav a[aria-current="page"] { color: var(--accent);
  font-weight: 600; }
input[type="text"], input[type="email"], input[type="search"], select {
  height: 32px; padding: 4px 8px; font: inherit; font-size: 14px;
  color: var(--fg); background: var(--bg);
  border: 1px solid var(--border); border-radius: 3px; max-width: 100%;
}
textarea {
  padding: 8px; font: inherit; font-size: 14px; width: 100%;
  color: var(--fg); background: var(--bg);
  border: 1px solid var(--border); border-radius: 3px;
}
button, .button {
  height: 32px; padding: 4px 12px; font: inherit; font-size: 14px;
  color: var(--fg); background: var(--bg);
  border: 1px solid var(--border); border-radius: 3px; cursor: pointer;
  display: inline-flex; align-items: center; text-decoration: none;
}
button.primary { background: var(--accent); border-color: var(--accent);
  color: var(--accent-fg); }
button.danger { border-color: var(--danger); color: var(--danger); }
button:disabled { opacity: 0.5; cursor: default; }
label.field { display: block; margin: 16px 0; }
label.field > span { display: block; margin-bottom: 4px; font-size: 14px; }
table { border-collapse: collapse; width: 100%; margin: 16px 0;
  font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--rule);
  vertical-align: top; }
th { font-size: 13px; color: var(--muted); font-weight: 600; }
.notice { border: 1px solid var(--border); border-radius: 3px;
  background: var(--panel); padding: 8px 16px; margin: 16px 0; }
pre.token-box { background: var(--panel); border: 1px solid var(--border);
  border-radius: 3px; padding: 16px; overflow-x: auto; user-select: all; }
.tag { display: inline-block; font-size: 12px; line-height: 1;
  padding: 3px 6px; border: 1px solid var(--border); border-radius: 3px;
  color: var(--muted); }
.tag.on { color: var(--ok); border-color: var(--ok); }
dl.fields { display: grid; grid-template-columns: 10rem 1fr; gap: 8px 16px;
  margin: 16px 0; }
dl.fields dt { color: var(--muted); font-size: 14px; }
dl.fields dd { margin: 0; }
/* Toggle switch: a checkbox, visually replaced by a track + knob.
   The input stays focusable and the change events are unchanged. */
.switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
.switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.switch .track { width: 32px; height: 18px; flex: none;
  border: 1px solid var(--border); border-radius: 9px; background: var(--panel);
  position: relative; }
.switch .track::after { content: ""; position: absolute; top: 2px; left: 2px;
  width: 12px; height: 12px; border-radius: 50%; background: var(--muted); }
.switch input:checked + .track { background: var(--accent);
  border-color: var(--accent); }
.switch input:checked + .track::after { left: 16px;
  background: var(--accent-fg); }
.switch input:focus-visible + .track { outline: 2px solid var(--accent);
  outline-offset: 2px; }
.switch input:disabled + .track { opacity: 0.5; }
/* Tabs (account page) */
.tabs { display: flex; gap: 16px; border-bottom: 1px solid var(--border);
  margin: 24px 0 8px; }
.tabs button { border: none; background: none; height: auto;
  padding: 8px 2px; font-size: 14px; border-radius: 0; color: var(--muted); }
.tabs button[aria-selected="true"] { color: var(--fg); font-weight: 600;
  box-shadow: inset 0 -2px 0 var(--accent); }
/* Admin sidebar (issue #170) */
.admin-layout { display: grid; grid-template-columns: 12rem minmax(0, 1fr);
  gap: 32px; align-items: start; margin-top: 24px; }
.admin-rail { border-right: 1px solid var(--border); padding-right: 16px;
  position: sticky; top: 16px; }
.admin-rail nav { display: flex; flex-direction: column; gap: 4px; }
.admin-nav-item { display: flex; align-items: center; gap: 8px;
  padding: 8px; color: var(--muted); text-decoration: none; }
.admin-nav-item:hover { color: var(--fg); }
.admin-nav-item[aria-current="true"] { color: var(--fg); font-weight: 600;
  background: var(--panel); box-shadow: inset 2px 0 0 var(--accent); }
.admin-badge { margin-left: auto; }
.admin-status { border-top: 1px solid var(--rule); margin-top: 16px;
  padding-top: 12px; color: var(--muted); font-size: 13px; }
.admin-panels { min-width: 0; }
.admin-panel > h2:first-child { margin-top: 0; }
@media (max-width: 760px) {
  .admin-layout { grid-template-columns: 1fr; gap: 16px; }
  .admin-rail { border-right: none; border-bottom: 1px solid var(--border);
    padding-right: 0; padding-bottom: 8px; position: static; }
  .admin-rail nav { flex-direction: row; flex-wrap: wrap; }
  .admin-nav-item { flex: 1 1 7rem; }
}
/* Flags panel revamp (issue #172): summary strip, filter chips,
   one card per flag with an effective-state pill and a reach bar. */
.flag-summary { display: flex; gap: 8px 24px; flex-wrap: wrap;
  border: 1px solid var(--border); border-radius: 3px;
  background: var(--panel); padding: 8px 16px; margin: 16px 0; }
.flag-tools .row { margin: 8px 0; }
.chip[aria-pressed="true"] { background: var(--accent);
  border-color: var(--accent); color: var(--accent-fg); }
.flag-card { border: 1px solid var(--border); border-radius: 3px;
  padding: 16px; margin: 16px 0; }
.flag-card-head { display: flex; align-items: center; gap: 16px;
  flex-wrap: wrap; }
.flag-card-head h4 { margin: 0; font-size: 15px; }
.flag-pill { margin-left: auto; font-size: 12px; font-weight: 600;
  padding: 4px 8px; border: 1px solid var(--border); border-radius: 3px;
  color: var(--muted); }
.flag-pill.on { color: var(--ok); border-color: var(--ok); }
.flag-pill.partial { color: var(--accent); border-color: var(--accent); }
.reach-bar { height: 8px; border: 1px solid var(--border);
  border-radius: 3px; background: var(--panel); overflow: hidden;
  margin: 8px 0; }
.reach-bar > span { display: block; height: 100%; background: var(--accent); }
.flag-targeting { border-top: 1px solid var(--rule); margin-top: 12px; }
/* Stat grid (admin page) */
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px;
  margin: 16px 0; }
.stats .stat { border: 1px solid var(--border); border-radius: 3px;
  padding: 16px; }
.stats .stat .n { font-size: 24px; font-weight: 600;
  font-variant-numeric: tabular-nums; }
.stats .stat .l { color: var(--muted); font-size: 13px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row.v12 { margin: 12px 0; }
.row.v16 { margin: 16px 0; }
/* OAuth consent page (src/oauth.js): the scope checkbox labels. The
   consent markup predates the shared shell's class conventions, so
   the rule is scoped to its form instead of a class. */
form[action="/oauth/authorize"] label { display: block; margin: 8px 0; }
/* Mobile (issue #158): phone-width treatment for the public pages —
   single-column reflow, stacked tables, 44px tap targets, 16px form
   inputs (which also stops iOS zooming on focus), and no horizontal
   scrolling. Scoped to the standard-width body: the wide pages
   (/admin, /docs) are desktop-first and keep the rules above as-is. */
@media (max-width: 760px) {
  body:not(.wide) header.site { flex-wrap: wrap; gap: 8px 16px; }
  body:not(.wide) header.site nav { margin-left: 0; flex-wrap: wrap;
    gap: 4px 16px; }
  body:not(.wide) header.site nav a { display: inline-flex;
    align-items: center; min-height: 44px; }
  body:not(.wide) button, body:not(.wide) .button { min-height: 44px; }
  body:not(.wide) input[type="text"], body:not(.wide) input[type="email"],
  body:not(.wide) select { height: 44px; font-size: 16px; }
  body:not(.wide) textarea { font-size: 16px; }
  body:not(.wide) input[type="text"], body:not(.wide) input[type="email"] {
    width: 100%; }
  body:not(.wide) .row > a.button { flex: 1 1 100%;
    justify-content: center; }
  body:not(.wide) form .row { flex-direction: column;
    align-items: stretch; }
  body:not(.wide) .tabs { flex-wrap: nowrap; overflow-x: auto;
    gap: 8px; }
  body:not(.wide) .tabs button { flex: none; min-height: 44px;
    padding: 8px 10px; }
  body:not(.wide) dl.fields { grid-template-columns: 1fr; gap: 2px 16px; }
  body:not(.wide) dl.fields dd { margin-bottom: 8px; }
  body:not(.wide) table, body:not(.wide) tbody, body:not(.wide) tr,
  body:not(.wide) td { display: block; }
  body:not(.wide) thead, body:not(.wide) tr:has(> th) { display: none; }
  body:not(.wide) tr { padding: 8px 0; }
  body:not(.wide) td { border-bottom: none; padding: 2px 0; }
  body:not(.wide) td[data-label]::before { content: attr(data-label);
    display: block; font-size: 13px; color: var(--muted);
    font-weight: 600; }
  body:not(.wide) .mono, body:not(.wide) code { overflow-wrap: anywhere; }
}
`;

// Asset URLs (issue #74): the pages' CSS and JS are same-origin
// assets served by core/page-assets.js, versioned by a hash of their
// contents so the responses can be cached immutably — any content
// change produces a new URL. The hash is FNV-1a (cache busting only,
// not a security control).
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const ASSET_VERSION = fnv1a(
  TOOLBOX_CSS + Object.keys(PAGE_ASSETS).sort().map((name) => PAGE_ASSETS[name]).join(""),
);

export function assetUrl(name) {
  return `/assets/${name}?v=${ASSET_VERSION}`;
}

export function scriptTag(name) {
  return `<script src="${assetUrl(name)}" defer></script>`;
}

// The site header: wordmark plus, for a signed-in user, the page nav
// (Account / Modules & tokens / Admin for admins / Sign out). Pages
// that do not know the caller (the public /tools shell) pass no user
// and get just the wordmark and a Sign in link.
// current: one of "account" | "tools" | "admin" | null.
export function siteHeader({ user = null, current = null } = {}) {
  if (!user) {
    return `<header class="site"><a class="wordmark" href="/">Toolbox</a>
<nav><a href="/">Sign in</a></nav></header>`;
  }
  const cur = (key) => (current === key ? ` aria-current="page"` : "");
  return `<header class="site"><a class="wordmark" href="/">Toolbox</a>
<nav>
<a href="/account"${cur("account")}>Account</a>
<a href="/tools"${cur("tools")}>Modules &amp; tokens</a>
${user.is_admin ? `<a href="/admin"${cur("admin")}>Admin</a>` : ""}
<button type="button" data-signout>Sign out</button>
</nav></header>
${scriptTag("site.js")}`;
}

// A full HTML page in the shared shell. `content` is trusted HTML built
// by the page handlers (user data is escaped at the call sites).
export function pageShell({ title, user = null, current = null, wide = false, content }) {
  return `<!doctype html>
<html><head><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${assetUrl("pages.css")}"></head>
<body${wide ? ` class="wide"` : ""}>
${siteHeader({ user, current })}
${content}
</body></html>`;
}

export function htmlPage(status, body) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
