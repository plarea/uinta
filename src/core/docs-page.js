// GET /docs and GET /llms.txt: the agent guide, served.
//
// /docs renders docs/agents.md (the single source of truth, imported
// via the generated core/agents-guide-content.js — see
// scripts/build-docs.mjs) into the shared page shell. There is no
// second copy of the guide for the web: the page is rendered from the
// same markdown the repo carries, and a test fails if the generated
// module drifts from the markdown.
//
// The renderer below covers exactly the Markdown the guide uses:
// headings, paragraphs, bullet lists, fenced code blocks, pipe tables,
// and inline code / bold / links. It is not a general Markdown engine.

import { AGENTS_GUIDE_MD } from "./agents-guide-content.js";
import { escapeHtml } from "./magic-links.js";
import { htmlPage, pageShell } from "./page-style.js";

export const LLMS_TXT = `# Toolbox
Toolbox is an agent-first suite of personal-admin modules (calories, tasks, maintenance) behind one MCP endpoint. The human owns the account; agents connect to it, and only the modules the human has enabled expose tools.
MCP endpoint: https://toolbox.txe.app/mcp (POST, JSON-RPC 2.0)
Connect: OAuth 2.1 sign-in (resource metadata: https://toolbox.txe.app/.well-known/oauth-protected-resource; dynamic client registration: /oauth/register; CIMD accepted), or a tb_ bearer token the human creates at https://toolbox.txe.app/tools.
Conventions: dates are America/Denver calendar days; creates accept idempotency_key; the default daily call cap is 2,000 requests per user.
Full agent guide: https://toolbox.txe.app/docs
`;

export function handleDocsPage() {
  return htmlPage(200, pageShell({
    title: "Toolbox — Agent guide",
    wide: true,
    content: renderMarkdown(AGENTS_GUIDE_MD),
  }));
}

export function handleLlmsTxt() {
  return new Response(LLMS_TXT, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

// ---------- minimal Markdown renderer (guide subset) ----------

// Link targets the renderer will emit as <a href> (issue #90): https:
// URLs, root-relative paths ("/x", but not "//host" or "/\host", which
// browsers treat as another host) and same-page "#fragment" links.
// Anything else (javascript:, data:, http:, mailto:, relative paths)
// renders as its plain label text.
export function isSafeDocHref(href) {
  if (/^https:/i.test(href)) return true;
  if (href.startsWith("#")) return true;
  return href.startsWith("/") && !/^\/[/\\]/.test(href);
}

function renderInline(text) {
  const codes = [];
  let out = text.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = escapeHtml(out);
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_, label, href) => (isSafeDocHref(href) ? `<a href="${href}">${label}</a>` : label));
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  return out;
}

function isTableSeparator(line) {
  return /^\|?[\s:|-]+\|?$/.test(line) && line.includes("-");
}

export function renderMarkdown(md) {
  const lines = md.split("\n");
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("```")) {
      const buf = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith("```")) { buf.push(lines[i]); i += 1; }
      i += 1; // closing fence
      html.push(`<pre>${escapeHtml(buf.join("\n"))}</pre>`);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }
    if (line.trim().startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const splitRow = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) { rows.push(splitRow(lines[i])); i += 1; }
      html.push(`<table><thead><tr>${head.map((c) => `<th>${renderInline(c)}</th>`).join("")}</tr></thead>`
        + `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    if (/^-\s+/.test(line)) {
      const items = [];
      while (i < lines.length) {
        const item = /^-\s+(.*)$/.exec(lines[i]);
        if (item) { items.push(item[1]); i += 1; continue; }
        // Wrapped continuation of the current item.
        if (items.length > 0 && /^\s+\S/.test(lines[i]) && lines[i].trim() !== "") {
          items[items.length - 1] += ` ${lines[i].trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      html.push(`<ul>${items.map((item) => `<li>${renderInline(item)}</li>`).join("")}</ul>`);
      continue;
    }
    if (line.trim() === "") { i += 1; continue; }
    const buf = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i].trim() !== ""
      && !/^(#{1,4})\s/.test(lines[i]) && !lines[i].startsWith("```")
      && !/^-\s+/.test(lines[i]) && !lines[i].trim().startsWith("|")) {
      buf.push(lines[i].trim());
      i += 1;
    }
    html.push(`<p>${renderInline(buf.join(" "))}</p>`);
  }
  return html.join("\n");
}
