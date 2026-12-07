#!/usr/bin/env node
// smoke.mjs — the deterministic staging smoke suite (issue #23).
//
// Runs against a staging deployment (SMOKE_BASE_URL, default
// https://staging.toolbox.txe.app) and exercises the production code
// paths end to end: health, the docs surfaces, the REAL magic-link
// login flow (via the TEST_OUTBOX test outbox — no auth bypass, no
// test-only login), token minting, the OAuth consent redirect (the
// page's CSP must let the browser follow Approve/Deny to a loopback or
// https client), one write+read per module, the MCP surface, and two
// negative auth checks. Fixed assertions only; a
// failing step exits non-zero with the step named. This suite is the
// promotion gate: the deploy pipeline runs it after deploy-staging
// and production is deployed only when it passes.
//
// Environment:
//   SMOKE_BASE_URL          base URL of the target (no trailing slash)
//   CF_ACCESS_CLIENT_ID     Cloudflare Access service token id
//   CF_ACCESS_CLIENT_SECRET Cloudflare Access service token secret
//                           (both optional; sent on every request when
//                           set, for when staging sits behind Access)
//   SMOKE_EMAIL             deliberate override of the smoke account
//                           address (manual runs only; see below)
//
// The smoke account is UNIQUE PER RUN (issue #117): magic-link
// requests are rate-limited per email (5/hour, counted on the exact
// address), so the old fixed account capped deploy cadence at ~5
// runs/hour — a burst of merges exhausted its budget, the handler
// silently sent nothing, and step 3 timed out with the promotion gate
// (correctly) blocking production. A fresh address per run is a
// distinct rate-limit key, a distinct test-outbox key, and a distinct
// account, so runs never share a budget. In CI the address derives
// from GITHUB_RUN_ID + GITHUB_RUN_ATTEMPT (a re-run gets a new
// attempt, hence a new address); locally it derives from the run id.
// Accounts accumulate on staging — acceptable for a staging database;
// no cleanup machinery. Everything a run creates is named with the
// run id, and cleanup of that data is best-effort at the end (and
// after a failure): a cleanup error is reported but never masks the
// suite's own result. A brand-new account starts with only the
// default module (calories); the modules step enables tasks and
// maintenance through the public API, as it always has.
//
// LOCAL PRE-MERGE GATE: run this suite against the FULL-ENTRY local
// server (src/local/server-full.js — the deployed src/worker.js
// entry, OAuth provider included), never only against
// src/local/server.js, which serves the app directly and bypasses
// the provider. The app-only path is how the staging MCP 401 of
// Deploy 47430010112 passed every local check and failed hosted.
//   rm -f /tmp/toolbox-full.db
//   TOOLBOX_DB=/tmp/toolbox-full.db TEST_OUTBOX=1 PORT=8791 npm run dev:full &
//   sleep 2; sqlite3 /tmp/toolbox-full.db < scripts/staging-settings.sql
//   SMOKE_BASE_URL=http://localhost:8791 npm run smoke

const BASE = (process.env.SMOKE_BASE_URL ?? "https://staging.toolbox.txe.app").replace(/\/+$/, "");
const RUN_ID = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;

// Unique-per-run smoke address (issue #117). Verified keying, so a
// plus-tagged address really is distinct: handleMagicLinkRequest in
// src/core/magic-links.js normalizes with trim().toLowerCase() only
// (no plus-tag stripping) and counts the per-email limit by exact
// match on that string; the test outbox (src/core/test-outbox.js)
// stores and looks up by the exact recipient string; core_users.email
// stores the address as submitted. SMOKE_EMAIL overrides only for a
// deliberate manual run against a known account.
function smokeEmail() {
  const override = process.env.SMOKE_EMAIL?.trim().toLowerCase();
  if (override) return override;
  if (process.env.GITHUB_RUN_ID) {
    return `smoke+gha-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}@toolbox.txe.app`;
  }
  return `smoke+local-${RUN_ID}@toolbox.txe.app`;
}
const SMOKE_EMAIL = smokeEmail();

const accessHeaders = {};
if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
  accessHeaders["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
  accessHeaders["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
}

function denverToday() {
  // en-CA yields YYYY-MM-DD; the timezone does the Denver conversion.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date());
}

async function request(method, path, { token, cookie, body, headers = {} } = {}) {
  const h = { ...accessHeaders, ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* HTML pages */ }
  return { status: res.status, json, text, headers: res.headers };
}

function assert(cond, detail) {
  if (!cond) throw new Error(detail);
}

const created = { entryId: null, listId: null, taskId: null, assetId: null, maintTaskId: null, tokenId: null };
let apiToken = null;
let sessionCookie = null;

async function cleanup() {
  if (!apiToken) return;
  const del = async (path) => {
    try { await request("DELETE", path, { token: apiToken }); } catch { /* best effort */ }
  };
  if (created.entryId) await del(`/api/v1/entries/${created.entryId}`);
  if (created.taskId) await del(`/api/v1/tasks/${created.taskId}`);
  if (created.listId) await del(`/api/v1/tasks/lists/${created.listId}`);
  if (created.maintTaskId) await del(`/api/v1/maintenance/tasks/${created.maintTaskId}`);
  if (created.assetId) await del(`/api/v1/maintenance/assets/${created.assetId}`);
  if (created.tokenId) {
    try {
      await request("DELETE", `/api/v1/tokens/${created.tokenId}`, {
        cookie: sessionCookie, headers: { "X-Toolbox-Page": "1" },
      });
    } catch { /* best effort */ }
  }
}

const steps = [];
function step(name, fn) { steps.push([name, fn]); }

step("GET /health returns 200", async () => {
  const r = await request("GET", "/health");
  assert(r.status === 200 && r.json?.ok === true, `expected 200 ok, got ${r.status}`);
});

step("GET /docs and /llms.txt return 200", async () => {
  const docs = await request("GET", "/docs");
  assert(docs.status === 200, `/docs: got ${docs.status}`);
  const llms = await request("GET", "/llms.txt");
  assert(llms.status === 200, `/llms.txt: got ${llms.status}`);
});

step("magic-link login via test outbox (real flow)", async () => {
  // Baseline: the newest stored message BEFORE this run's request, so
  // a stale link from an earlier run can never be mistaken for ours
  // (both timestamps come from the server, so clock skew is moot).
  // With the default unique-per-run address there is never a prior
  // message; this matters for the SMOKE_EMAIL override path.
  const before = await request("GET", `/__test__/outbox?email=${encodeURIComponent(SMOKE_EMAIL)}`);
  const baseline = before.status === 200 ? before.json.created_at : null;

  const req = await request("POST", "/auth/magic-link", { body: { email: SMOKE_EMAIL } });
  assert(req.status === 200, `magic-link request: got ${req.status}`);

  let message = null;
  for (let i = 0; i < 30 && !message; i++) {
    const r = await request("GET", `/__test__/outbox?email=${encodeURIComponent(SMOKE_EMAIL)}`);
    if (r.status === 200 && (baseline === null || r.json.created_at > baseline)) message = r.json;
    else await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert(message, "no new sign-in email arrived in the test outbox within 30s (rate limited or TEST_OUTBOX off?)");

  const link = (message.body.match(/https?:\/\/\S+/) ?? [])[0];
  assert(link && link.includes("/auth/verify?token="), "outbox message contains no verify link");
  // The link is absolute (APP_BASE_URL of the target). GET it as-is
  // first, with the Access headers in case it is the staging host: the
  // GET must only VALIDATE (mail scanners pre-fetch links; issue #44),
  // so it must not set a session. Then redeem with POST /auth/verify.
  const peek = await fetch(link, {
    headers: { ...accessHeaders, accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  const pjson = await peek.json().catch(() => null);
  assert(peek.status === 200 && pjson?.ok === true && pjson?.email === SMOKE_EMAIL,
    `verify GET: got ${peek.status} ${JSON.stringify(pjson)}`);
  const peekCookies = typeof peek.headers.getSetCookie === "function" ? peek.headers.getSetCookie() : [];
  assert(!peekCookies.some((c) => c.startsWith("tb_session=") || c.startsWith("__Host-tb_session=")), "verify GET must not set a session cookie");
  const linkToken = new URL(link).searchParams.get("token");
  const verify = await fetch(new URL("/auth/verify", link), {
    method: "POST",
    headers: { ...accessHeaders, accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ token: linkToken }),
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  const vjson = await verify.json().catch(() => null);
  assert(verify.status === 200 && vjson?.ok === true && vjson?.email === SMOKE_EMAIL,
    `verify POST: got ${verify.status} ${JSON.stringify(vjson)}`);
  const cookies = typeof verify.headers.getSetCookie === "function" ? verify.headers.getSetCookie() : [];
  const session = cookies.find((c) => c.startsWith("__Host-tb_session=") || c.startsWith("tb_session="));
  assert(session, "verify set no session cookie (__Host-tb_session)");
  sessionCookie = session.split(";")[0];

  const account = await request("GET", "/api/v1/account", { cookie: sessionCookie });
  assert(account.status === 200 && account.json?.email === SMOKE_EMAIL,
    `GET /api/v1/account with session: got ${account.status} ${JSON.stringify(account.json)}`);
});

step("mint a tb_ token via the account API", async () => {
  const r = await request("POST", "/api/v1/tokens", {
    cookie: sessionCookie,
    headers: { "X-Toolbox-Page": "1" },
    body: { label: `smoke-${RUN_ID}` },
  });
  assert(r.status === 201 && typeof r.json?.token === "string" && r.json.token.startsWith("tb_"),
    `token mint: got ${r.status} ${JSON.stringify(r.json)}`);
  apiToken = r.json.token;
  created.tokenId = r.json.id;
});

// ---- OAuth consent: the browser must be able to follow Approve/Deny ----
//
// Regression gate for "I click Approve and the CLI never hears back"
// (Codex and any loopback-callback client). The consent decision POST
// answers 302 to the client's redirect URI, and Chromium-based browsers
// enforce the consent page's `form-action` on that redirect: with a bare
// `form-action 'self'` the browser silently refuses to follow it. Node's
// fetch cannot enforce CSP, so this step applies the browser's rule
// itself: the redirect target must be allowed by the form-action
// directive of the consent page's own Content-Security-Policy. It runs
// the real flow (register, sign-in session, consent page, decision POST)
// for both a loopback client (the Codex shape; approve) and an https
// client (the Claude shape; deny), so Approve and Deny are both covered.
// tests/security-headers.test.js pins the same rule in the unit suite;
// this is the check that runs against the deployed entry.
//
// Cleanup: the grant the approve leaves behind is revoked through the
// account API, but the two dynamically registered clients are NOT
// removed: the provider has no HTTP deregistration endpoint
// (deleteClient exists only on env.OAUTH_PROVIDER inside the Worker).
// They carry no grant, so this is two small KV records per run, an
// accepted cost like the per-run smoke accounts.

// Whether `csp`'s form-action allows a form submission (and the
// redirect after it) to reach `target`. No form-action directive means
// the page is not restricted (form-action does not fall back to
// default-src). Source forms handled: 'self', scheme-source (`myapp:`),
// `*`, and scheme://host[:port]; anything else fails closed.
function cspAllowsFormTarget(csp, target, selfOrigin) {
  const directive = (csp ?? "").split(";").map((d) => d.trim())
    .find((d) => d.toLowerCase().startsWith("form-action "));
  if (!directive) return true;
  const t = new URL(target);
  return directive.split(/\s+/).slice(1).some((raw) => {
    const src = raw.toLowerCase();
    if (src === "'self'") return t.origin === selfOrigin;
    if (src === "*") return ["http:", "https:"].includes(t.protocol);
    if (/^[a-z][a-z0-9+.-]*:$/.test(src)) return t.protocol === src;
    try { return new URL(src).origin === t.origin; } catch { return false; }
  });
}

async function consentRoundTrip({ redirectUri, decision, label }) {
  const reg = await request("POST", "/oauth/register", {
    body: {
      client_name: `smoke-${RUN_ID}-${label}`,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  });
  assert(reg.status === 201 && reg.json?.client_id, `${label}: client registration: got ${reg.status} ${reg.text.slice(0, 200)}`);
  const verifier = `smoke-verifier-${RUN_ID}-${"v".repeat(30)}`;
  const challenge = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");
  const authorize = new URLSearchParams({
    response_type: "code", client_id: reg.json.client_id, redirect_uri: redirectUri,
    scope: "toolbox", state: `smoke-${label}`, code_challenge: challenge, code_challenge_method: "S256",
  });
  const page = await request("GET", `/oauth/authorize?${authorize}`, { cookie: sessionCookie });
  assert(page.status === 200, `${label}: consent page: got ${page.status}`);
  const handle = /name="handle" value="([^"]+)"/.exec(page.text)?.[1];
  assert(handle, `${label}: consent page carries no transaction handle`);
  const csp = page.headers.get("content-security-policy");
  const selfOrigin = new URL(BASE).origin;
  assert(cspAllowsFormTarget(csp, redirectUri, selfOrigin),
    `${label}: the consent page's CSP (${csp}) does not allow its form to redirect to ${redirectUri}; `
    + "browsers would silently block Approve/Deny and the client would never get its answer");

  const consentCookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const form = new URLSearchParams({ handle, decision });
  if (decision === "approve") form.append("scope", "toolbox");
  const res = await fetch(`${BASE}/oauth/authorize`, {
    method: "POST",
    headers: { ...accessHeaders, "content-type": "application/x-www-form-urlencoded", cookie: `${sessionCookie}; ${consentCookie}` },
    body: form.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  assert(res.status === 302, `${label}: ${decision} decision: got ${res.status}`);
  const location = res.headers.get("location") ?? "";
  assert(location.startsWith(redirectUri), `${label}: ${decision} redirects to the client, got ${location.slice(0, 80)}`);
  const back = new URL(location);
  if (decision === "approve") assert(back.searchParams.get("code"), `${label}: approve redirect carries no code`);
  else assert(back.searchParams.get("error") === "access_denied", `${label}: deny redirect is not access_denied`);
  // The redirect the browser will actually follow, under the page's policy.
  assert(cspAllowsFormTarget(csp, location, selfOrigin), `${label}: the ${decision} redirect is outside the page's form-action`);
}

step("OAuth consent: Approve (loopback client) and Deny (https client) redirects are allowed by the page's CSP", async () => {
  try {
    await consentRoundTrip({ redirectUri: "http://127.0.0.1:1455/auth/callback", decision: "approve", label: "loopback" });
    await consentRoundTrip({ redirectUri: "https://client.example.com/oauth/callback", decision: "deny", label: "https" });
  } finally {
    // Best effort: the approve above left one grant for this run's account.
    try {
      const h = { cookie: sessionCookie, headers: { "X-Toolbox-Page": "1" } };
      const list = await request("GET", "/api/v1/account/connections", h);
      for (const c of list.json?.connections ?? []) {
        if (String(c.client_name ?? "").startsWith(`smoke-${RUN_ID}-`)) {
          await request("DELETE", `/api/v1/account/connections/${encodeURIComponent(c.id)}`, h);
        }
      }
    } catch { /* cleanup never masks the step's result */ }
  }
});

step("modules: list, enable tasks + maintenance", async () => {
  const r = await request("GET", "/api/v1/modules", { token: apiToken });
  assert(r.status === 200 && Array.isArray(r.json?.modules), `modules list: got ${r.status}`);
  for (const key of ["tasks", "maintenance"]) {
    const p = await request("PATCH", "/api/v1/modules", {
      cookie: sessionCookie, headers: { "X-Toolbox-Page": "1" }, body: { key, enabled: true },
    });
    assert(p.status === 200 && p.json?.module?.enabled === true, `enable ${key}: got ${p.status}`);
  }
});

step("calories: create entry, read today back", async () => {
  const description = `smoke entry ${RUN_ID}`;
  const c = await request("POST", "/api/v1/entries", {
    token: apiToken,
    body: {
      meal: "snack",
      description,
      quantity: 1,
      serving_label: "1 bar (40 g)",
      nutrition: { kcal: 150, protein_g: 3, carbs_g: 20, fat_g: 6 },
      source: "manual",
      idempotency_key: `smoke-${RUN_ID}`,
    },
  });
  assert(c.status === 201 && c.json?.entry?.id, `entry create: got ${c.status} ${JSON.stringify(c.json)}`);
  created.entryId = c.json.entry.id;
  const today = await request("GET", "/api/v1/today", { token: apiToken });
  assert(today.status === 200, `today: got ${today.status}`);
  assert((today.json?.entries ?? []).some((e) => e.id === created.entryId && e.description === description),
    "created entry not present in /api/v1/today");
});

step("tasks: create list + task, complete it, read back", async () => {
  const l = await request("POST", "/api/v1/tasks/lists", { token: apiToken, body: { name: `smoke-${RUN_ID}` } });
  assert(l.status === 201 && l.json?.list?.id, `list create: got ${l.status} ${JSON.stringify(l.json)}`);
  created.listId = l.json.list.id;
  const t = await request("POST", "/api/v1/tasks", {
    token: apiToken,
    body: { list_id: created.listId, title: `smoke task ${RUN_ID}` },
  });
  assert(t.status === 201 && t.json?.task?.id, `task create: got ${t.status} ${JSON.stringify(t.json)}`);
  created.taskId = t.json.task.id;
  const done = await request("PATCH", `/api/v1/tasks/${created.taskId}`, { token: apiToken, body: { status: "done" } });
  assert(done.status === 200 && done.json?.task?.status === "done", `task complete: got ${done.status}`);
  const list = await request("GET", `/api/v1/tasks?list_id=${created.listId}`, { token: apiToken });
  const found = (list.json?.tasks ?? []).find((x) => x.id === created.taskId);
  assert(found && found.status === "done" && found.completed_at, "completed task not read back as done");
});

step("maintenance: create asset + task, read due back", async () => {
  const a = await request("POST", "/api/v1/maintenance/assets", {
    token: apiToken,
    body: { name: `smoke asset ${RUN_ID}`, type: "other" },
  });
  assert(a.status === 201 && a.json?.asset?.id, `asset create: got ${a.status} ${JSON.stringify(a.json)}`);
  created.assetId = a.json.asset.id;
  const t = await request("POST", "/api/v1/maintenance/tasks", {
    token: apiToken,
    body: {
      asset_id: created.assetId,
      title: `smoke maintenance ${RUN_ID}`,
      interval_value: 1,
      interval_unit: "month",
      first_due_date: denverToday(),
    },
  });
  assert(t.status === 201 && t.json?.task?.id, `maint task create: got ${t.status} ${JSON.stringify(t.json)}`);
  created.maintTaskId = t.json.task.id;
  const due = await request("GET", "/api/v1/maintenance/due", { token: apiToken });
  assert(due.status === 200, `due: got ${due.status}`);
  const all = [...(due.json?.overdue ?? []), ...(due.json?.next_30_days ?? [])];
  assert(all.some((x) => x.id === created.maintTaskId), "created maintenance task not present in due list");
});

step("MCP: initialize carries instructions; tools/list + list_lists", async () => {
  const init = await request("POST", "/mcp", {
    token: apiToken,
    body: {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
    },
  });
  assert(init.status === 200 && typeof init.json?.result?.instructions === "string"
    && init.json.result.instructions.length > 0,
    `initialize: got ${init.status}, instructions missing`);
  const list = await request("POST", "/mcp", { token: apiToken, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
  const names = (list.json?.result?.tools ?? []).map((t) => t.name);
  assert(names.includes("list_lists"), `tools/list missing list_lists (got ${names.length} tools)`);
  const call = await request("POST", "/mcp", {
    token: apiToken,
    body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_lists", arguments: {} } },
  });
  const lists = call.json?.result?.structuredContent?.lists ?? [];
  assert(lists.some((l) => l.id === created.listId), "list_lists does not include the smoke list");
});

step("negative: no-auth API call is 401; admin endpoint refuses the token (401) and a non-admin session (404)", async () => {
  const noAuth = await request("GET", "/api/v1/modules");
  assert(noAuth.status === 401, `no-auth modules: got ${noAuth.status}`);
  const admin = await request("GET", "/api/v1/admin/overview", { token: apiToken });
  assert(admin.status === 401, `admin overview with a bearer token: got ${admin.status}`);
  const adminSession = await request("GET", "/api/v1/admin/overview", { cookie: sessionCookie });
  assert(adminSession.status === 404, `admin overview with non-admin session: got ${adminSession.status}`);
});

console.log(`smoke account for this run: ${SMOKE_EMAIL}`);
let failed = null;
for (const [name, fn] of steps) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed = { name, err };
    break;
  }
}
await cleanup();
if (failed) {
  console.error(`SMOKE FAIL: ${failed.name}: ${failed.err?.message ?? failed.err}`);
  process.exit(1);
}
console.log(`SMOKE PASS: ${steps.length} steps against ${BASE} (run ${RUN_ID}, account ${SMOKE_EMAIL})`);
