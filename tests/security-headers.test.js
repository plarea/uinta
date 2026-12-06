// Security response headers (issue #46, M3) and externalized page
// assets (issue #74, A4), exercised through the DEPLOYED entry
// (src/worker.js): the OAuth provider fronting the app, with the
// page-asset handler and the security-header wrapper hooked in at
// that entry. The provider imports `cloudflare:workers`, so the
// specifier is stubbed first (tests/cloudflare-workers-hook.mjs),
// exactly as in tests/oauth.test.js.
//
// Asserted here:
//   - the security header set on an HTML page, a JSON API response,
//     a provider-native response (the /mcp 401 challenge, discovery),
//     the OAuth consent page, and the page assets themselves;
//   - Cache-Control: no-store on the secret-bearing responses (the
//     magic-link verify HTML + JSON, POST /api/v1/tokens, the consent
//     page, the invite landing page);
//   - every served page is free of inline executable scripts and
//     inline style attributes, so `script-src 'self'` /
//     `style-src 'self'` hold (the consent page's one legacy style
//     attribute is the exception — it is inert under the CSP and the
//     layout comes from the stylesheet rule scoped to its form);
//   - the assets are served with immutable caching, unknown assets
//     404, and the generated assets module cannot drift from
//     src/page-scripts/.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { createUser } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { setSetting } from "../src/core/observability.js";
import {
  CONTENT_SECURITY_POLICY, allowFormRedirectTo, formActionSourceFor, withSecurityHeaders,
} from "../src/core/security-headers.js";
import { PAGE_ASSETS } from "../src/core/page-assets-content.js";
import { assetsModuleSource, readPageAssets } from "../scripts/build-page-assets.mjs";

globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const worker = (await import("../src/worker.js")).default;

const BASE = "https://toolbox.txe.app";
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const REDIRECT_URI = "https://client.example.com/callback";

async function harness() {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  // #47: fresh databases fail closed; this harness verifies magic
  // links for new users, so it enables signups explicitly.
  await setSetting(db, "signups_enabled", "true");
  const sent = [];
  const env = {
    DB: db,
    OAUTH_KV: createMemoryKv(),
    EMAIL: { async send(message) { sent.push(message); } },
    APP_BASE_URL: BASE,
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = (request) => worker.fetch(request, env, ctx);
  return { db, env, sent, call };
}

// `referrer` is "same-origin" only for the two token landing pages that post a
// form back (#87); everything else is no-referrer.
// `csp` is the bare policy except on the consent page, which also names its
// redirect target's origin in form-action (see "consent page" tests below).
function assertSecurityHeaders(res, label, { referrer = "no-referrer", csp = CONTENT_SECURITY_POLICY } = {}) {
  assert.equal(res.headers.get("content-security-policy"), csp, `${label}: CSP`);
  assert.equal(res.headers.get("x-toolbox-form-action-uri"), null, `${label}: internal mark never leaves the Worker`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: nosniff`);
  assert.equal(res.headers.get("referrer-policy"), referrer, `${label}: referrer policy`);
  assert.match(res.headers.get("strict-transport-security") ?? "", /max-age=31536000/, `${label}: HSTS`);
  assert.equal(res.headers.get("x-frame-options"), "DENY", `${label}: frame options`);
}

function assertNoInline(html, label, { allowStyleAttr = false } = {}) {
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), `${label}: no inline <script> blocks`);
  assert.ok(!/<style[\s>]/i.test(html), `${label}: no <style> elements`);
  if (!allowStyleAttr) {
    assert.ok(!/\sstyle="/i.test(html), `${label}: no style attributes`);
  }
  assert.match(html, /<link rel="stylesheet" href="\/assets\/pages\.css\?v=[0-9a-f]+">/, `${label}: stylesheet is an asset`);
}

async function sessionCookie(h, { email, admin = false }) {
  const user = await createUser(h.db, { name: "Test", email });
  if (admin) {
    await h.db.prepare("UPDATE core_users SET is_admin = 1 WHERE id = ?").bind(user.id).run();
  }
  const { token } = await createSession(h.db, user.id);
  return { user, cookie: `tb_session=${token}` };
}

test("security headers on pages, JSON APIs, provider responses, and assets", async () => {
  const h = await harness();

  const landing = await h.call(new Request(`${BASE}/`));
  assert.equal(landing.status, 200);
  assertSecurityHeaders(landing, "landing page");
  assertNoInline(await landing.text(), "landing page");

  const api = await h.call(new Request(`${BASE}/api/v1/modules`));
  assert.equal(api.status, 401);
  assert.match(api.headers.get("content-type") ?? "", /application\/json/);
  assertSecurityHeaders(api, "JSON API 401");

  // Provider-native responses never touch the app; the wrapper at the
  // Worker entry is the only thing that can header them.
  const challenge = await h.call(new Request(`${BASE}/mcp`, { method: "POST" }));
  assert.equal(challenge.status, 401);
  assert.ok(challenge.headers.get("www-authenticate"), "MCP challenge present");
  assertSecurityHeaders(challenge, "MCP 401 challenge");

  const discovery = await h.call(new Request(`${BASE}/.well-known/oauth-protected-resource`));
  assert.equal(discovery.status, 200);
  assertSecurityHeaders(discovery, "resource metadata");

  const health = await h.call(new Request(`${BASE}/health`));
  assert.equal(health.status, 200);
  assertSecurityHeaders(health, "health");
});

test("page assets: served same-origin with immutable caching; unknown assets 404; no drift", async () => {
  const h = await harness();

  const css = await h.call(new Request(`${BASE}/assets/pages.css?v=anything`));
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /text\/css/);
  assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.match(await css.text(), /--accent: #3d5a80/);
  assertSecurityHeaders(css, "stylesheet asset");

  for (const [name, source] of Object.entries(PAGE_ASSETS)) {
    const res = await h.call(new Request(`${BASE}/assets/${name}`));
    assert.equal(res.status, 200, name);
    assert.match(res.headers.get("content-type") ?? "", /text\/javascript/, name);
    assert.equal(await res.text(), source, name);
  }

  const missing = await h.call(new Request(`${BASE}/assets/nope.js`));
  assert.equal(missing.status, 404);
  assertSecurityHeaders(missing, "unknown asset");

  // Drift guard: the generated module must equal a fresh generation
  // from src/page-scripts/ (same pattern as the agent guide).
  const onDisk = await readPageAssets(new URL("../src/page-scripts/", import.meta.url));
  const generated = await readFile(new URL("../src/core/page-assets-content.js", import.meta.url), "utf8");
  assert.equal(generated, assetsModuleSource(onDisk));
});

test("every served page is free of inline scripts and style attributes", async () => {
  const h = await harness();
  const anonPages = ["/", "/connect", "/tools", "/docs"];
  for (const path of anonPages) {
    const res = await h.call(new Request(`${BASE}${path}`));
    assert.equal(res.status, 200, path);
    assertSecurityHeaders(res, path);
    assertNoInline(await res.text(), path);
  }

  const { cookie } = await sessionCookie(h, { email: "pages@example.com", admin: true });
  const authedPages = ["/connect", "/tools", "/account", "/admin"];
  for (const path of authedPages) {
    const res = await h.call(new Request(`${BASE}${path}`, { headers: { cookie } }));
    assert.equal(res.status, 200, path);
    assertSecurityHeaders(res, path);
    const html = await res.text();
    assertNoInline(html, path);
    assert.match(html, /\/assets\/site\.js\?v=[0-9a-f]+/, `${path}: sign-out script is an asset`);
  }
});

test("no-store on the secret-bearing responses", async () => {
  const h = await harness();

  // Magic-link verify, HTML variant: the redeemed page displays a fresh API
  // token, and its session cookie must survive the header wrapper.
  await h.call(new Request(`${BASE}/auth/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "verify@example.com" }),
  }));
  assert.equal(h.sent.length, 1);
  const link = /https:\/\/toolbox\.txe\.app\/auth\/verify\?token=\S+/.exec(h.sent[0].text)?.[0];
  assert.ok(link, "sign-in email carries the verify link");
  // GET only renders the confirmation form (#44): no token, no cookie.
  const confirm = await h.call(new Request(link));
  assert.equal(confirm.status, 200);
  assert.equal(confirm.headers.get("cache-control"), "no-store");
  assertSecurityHeaders(confirm, "verify confirmation page", { referrer: "same-origin" });
  const confirmHtml = await confirm.text();
  assertNoInline(confirmHtml, "verify confirmation page");
  assert.doesNotMatch(confirmHtml, /tb_[0-9a-f]{64}/);
  assert.equal(confirm.headers.getSetCookie().length, 0, "GET sets no cookie");
  const verify = await h.call(new Request(`${BASE}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: new URL(link).searchParams.get("token") }).toString(),
  }));
  assert.equal(verify.status, 200);
  assert.equal(verify.headers.get("cache-control"), "no-store");
  assertSecurityHeaders(verify, "verify page");
  const verifyHtml = await verify.text();
  assert.match(verifyHtml, /tb_[0-9a-f]{64}/);
  assertNoInline(verifyHtml, "verify page");
  assert.ok(verify.headers.getSetCookie().some((c) => c.startsWith("__Host-tb_session=")), "session cookie preserved");

  // Creating a token from the signed-in session (token management is
  // session-only, issue #39) is no-store: the response body is a secret
  // shown once.
  const cookie = verify.headers.getSetCookie().find((c) => c.startsWith("__Host-tb_session=")).split(";")[0];
  const created = await h.call(new Request(`${BASE}/api/v1/tokens`, {
    method: "POST",
    headers: { cookie, "x-toolbox-page": "1", "content-type": "application/json" },
    body: JSON.stringify({ label: "test" }),
  }));
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("cache-control"), "no-store");
  assertSecurityHeaders(created, "POST /api/v1/tokens");

  // The token LIST carries no secrets and is not forced no-store.
  const list = await h.call(new Request(`${BASE}/api/v1/tokens`, {
    headers: { cookie },
  }));
  assert.equal(list.status, 200);
  assert.notEqual(list.headers.get("cache-control"), "no-store");

  // Invite landing page: the URL itself carries the invite token.
  await h.call(new Request(`${BASE}/auth/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "inviter@example.com" }),
  }));
  const { issueInvite } = await import("../src/core/invites.js");
  const admin = await createUser(h.db, { name: "Admin", email: "admin@example.com" });
  const sentBefore = h.sent.length;
  await issueInvite(h.db, h.env, { email: "guest@example.com", createdBy: admin.id });
  const inviteLink = /https:\/\/toolbox\.txe\.app\/invite\/\S+/.exec(h.sent[sentBefore].text)?.[0];
  assert.ok(inviteLink, "invite email carries the invite link");
  const invite = await h.call(new Request(inviteLink));
  assert.equal(invite.status, 200);
  assert.equal(invite.headers.get("cache-control"), "no-store");
  assertSecurityHeaders(invite, "invite page", { referrer: "same-origin" });
  assertNoInline(await invite.text(), "invite page");
});

test("OAuth consent page: headers, no-store, no inline scripts; approve flow intact", async () => {
  const h = await harness();

  const reg = await h.call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  }));
  assert.equal(reg.status, 201);
  const client = await reg.json();

  const { cookie } = await sessionCookie(h, { email: "consent@example.com" });
  const verifier = `test-verifier-${"v".repeat(40)}`;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(`${BASE}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("scope", "toolbox offline_access");
  url.searchParams.set("state", "state-123");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");

  const res = await h.call(new Request(url, { headers: { cookie } }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assertSecurityHeaders(res, "consent page", {
    csp: CONTENT_SECURITY_POLICY.replace("form-action 'self'", "form-action 'self' https://client.example.com"),
  });
  const html = await res.text();
  // The consent page's scope labels carry one legacy inline style
  // attribute from src/oauth.js; it is inert under style-src 'self'
  // and the layout is provided by the stylesheet rule scoped to the
  // consent form. Everything else must be asset-only.
  assertNoInline(html, "consent page", { allowStyleAttr: true });

  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(handle, "consent page carries the transaction handle");
  const consentCookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  const form = new URLSearchParams();
  form.set("handle", handle);
  form.set("decision", "approve");
  form.append("scope", "toolbox");
  form.append("scope", "offline_access");
  const decision = await h.call(new Request(`${BASE}/oauth/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `${cookie}; ${consentCookie}`,
    },
    body: form.toString(),
  }));
  assert.equal(decision.status, 302);
  const location = decision.headers.get("location") ?? "";
  assert.ok(location.startsWith(REDIRECT_URI), "approve redirects to the client");
  assert.match(location, /[?&]code=/, "redirect carries the authorization code");
  assert.equal(decision.headers.get("cache-control"), "no-store");
  assertSecurityHeaders(decision, "consent decision");
});

// ---------- consent page: redirect origin in form-action ----------
//
// Chromium applies form-action to the redirect that answers a form POST.
// The consent decision answers 302 to the client's redirect URI, so a
// bare `form-action 'self'` made the browser silently block it: Approve
// did nothing and a CLI client (Codex, a loopback callback) never got
// its code. The consent page therefore names the one redirect origin.

async function consentFor(h, redirectUri, email) {
  const reg = await h.call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "CLI Client", redirect_uris: [redirectUri],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  assert.equal(reg.status, 201);
  const client = await reg.json();
  const { cookie } = await sessionCookie(h, { email });
  const challenge = createHash("sha256").update(`test-verifier-${"v".repeat(40)}`).digest("base64url");
  const url = new URL(`${BASE}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, scope: "toolbox",
    state: "s", code_challenge: challenge, code_challenge_method: "S256",
  })) url.searchParams.set(k, v);
  const res = await h.call(new Request(url, { headers: { cookie } }));
  return { res, cookie, html: await res.text() };
}

test("consent page allows a loopback redirect (CLI clients such as Codex) in form-action, pinned to its port", async () => {
  const h = await harness();
  for (const [uri, source] of [
    ["http://127.0.0.1:1455/auth/callback", "http://127.0.0.1:1455"],
    ["http://localhost:8123/cb", "http://localhost:8123"],
  ]) {
    const { res } = await consentFor(h, uri, `loopback-${new URL(uri).hostname}@example.com`);
    assert.equal(res.status, 200, uri);
    assert.equal(
      res.headers.get("content-security-policy"),
      CONTENT_SECURITY_POLICY.replace("form-action 'self'", `form-action 'self' ${source}`),
      `${uri}: form-action names exactly the redirect origin`,
    );
    assert.equal(res.headers.get("x-toolbox-form-action-uri"), null);
    // Nothing else is loosened.
    assert.ok(res.headers.get("content-security-policy").includes("script-src 'self';"));
    assert.ok(res.headers.get("content-security-policy").includes("frame-ancestors 'none'"));
  }
});

test("the provider rejects custom-scheme redirects at registration, so only http(s) ever reaches the consent page", async () => {
  // If this starts failing, the provider (or its allowPrivateUseRedirectUris
  // option) now lets a private-use scheme through: extend formActionSourceFor
  // to name its scheme and add a consentFor() case that asserts the page's
  // form-action, or the consent redirect will be blocked the way Codex's was.
  const h = await harness();
  for (const uri of ["myapp://oauth/callback", "com.example.app:/cb"]) {
    const reg = await h.call(new Request(`${BASE}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Native Client", redirect_uris: [uri],
        grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
      }),
    }));
    assert.equal(reg.status, 400, uri);
    assert.equal((await reg.json()).error, "invalid_client_metadata", uri);
  }
});

test("a wildcard-host redirect the provider accepts never widens the consent page's form-action", async () => {
  const h = await harness();
  for (const [uri, email] of [["https://*/cb", "wild1@example.com"], ["https://*.evil.example/cb", "wild2@example.com"]]) {
    const { res } = await consentFor(h, uri, email);
    assert.equal(res.status, 200, uri);
    assert.equal(res.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY, `${uri}: bare policy`);
  }
});

test("only the consent page is widened: its decision POST and every other response keep the bare policy", async () => {
  const h = await harness();
  const { cookie } = await consentFor(h, "http://127.0.0.1:1455/auth/callback", "bare@example.com");
  for (const path of ["/", "/health", "/api/v1/modules", "/.well-known/oauth-authorization-server"]) {
    const res = await h.call(new Request(`${BASE}${path}`, { headers: { cookie } }));
    assert.equal(res.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY, path);
  }
});

test("an unsafe or unparseable redirect never widens form-action; the mark cannot widen other responses", () => {
  assert.equal(formActionSourceFor("http://127.0.0.1:1455/auth/callback?x=1"), "http://127.0.0.1:1455");
  assert.equal(formActionSourceFor("https://client.example.com/cb"), "https://client.example.com");
  // No CSP syntax exists for an IPv6 literal and Chromium discards one, so it
  // is not named (known gap, documented in security-headers.js).
  assert.equal(formActionSourceFor("http://[::1]:9000/cb"), null);
  assert.equal(formActionSourceFor("https://bücher.example/cb"), "https://xn--bcher-kva.example");
  for (const bad of [
    // Wildcard hosts parse as origins but CSP would read them as wildcard sources.
    "https://*/cb", "https://*.evil.example/cb", "https://a.*/cb", "https://exa_mple.com/cb",
    "javascript:alert(1)", "data:text/html,x", "blob:https://a/b", "file:///etc/passwd",
    "com.example.app:/cb", "myapp://oauth/callback", "not a uri", "", null, undefined,
  ]) {
    assert.equal(formActionSourceFor(bad), null, String(bad));
  }

  const consent = (extra) => {
    const response = new Response("ok", { status: 200, headers: extra });
    return withSecurityHeaders(new Request(`${BASE}/oauth/authorize`), response);
  };
  // Unsafe mark on the consent page: bare policy, mark stripped.
  const unsafe = consent({ "x-toolbox-form-action-uri": "javascript:alert(1)" });
  assert.equal(unsafe.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
  assert.equal(unsafe.headers.get("x-toolbox-form-action-uri"), null);

  // The mark is honored only on the 200 GET consent page.
  const spoof = (path, init = {}, status = 200) => {
    const response = allowFormRedirectTo(new Response("ok", { status }), "https://evil.example");
    return withSecurityHeaders(new Request(`${BASE}${path}`, init), response);
  };
  for (const res of [
    spoof("/api/v1/modules"),
    spoof("/account"),
    spoof("/oauth/authorize", { method: "POST" }),
    spoof("/oauth/authorize", {}, 302),
  ]) {
    assert.equal(res.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
    assert.equal(res.headers.get("x-toolbox-form-action-uri"), null);
  }
});
