// OAuth 2.1 (Part 3 of the OAuth/sessions build), against the real
// @cloudflare/workers-oauth-provider with an in-memory KV stub:
//   - discovery + RFC 9728 resource metadata shapes
//   - unauthenticated /mcp gets the provider's 401 challenge
//   - DCR registration of a public client
//   - full authorization-code + PKCE S256 flow: session-gated consent,
//     approve, token exchange, the access token on /mcp and on REST,
//     and a refresh-token grant
//   - consent deny -> error=access_denied back to the client
//   - signed-out authorize redirects to /connect, and the magic-link
//     round trip lands back on the authorize URL (continuation)
//   - tb_ bearer regression through the provider on /mcp AND REST
//
// The provider imports `cloudflare:workers`, which only exists in the
// Workers runtime, so the specifier is stubbed first (see
// cloudflare-workers-hook.mjs) and the provider is imported
// dynamically, after registration.

import { register } from "node:module";
register("./cloudflare-workers-hook.mjs", import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createLocalDb, applyMigrations } from "../src/local/d1-adapter.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { setSetting } from "../src/core/observability.js";
import { run } from "../src/core/db.js";
import { createMemoryKv } from "../src/local/kv-stub.js";
import { registry } from "../src/index.js";

const { createOAuthProvider } = await import("../src/oauth.js");

// CIMD support is gated on this compatibility flag in the Workers
// runtime; the library reads it off the global. Mirror it here.
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const BASE = "https://toolbox.txe.app";
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;
const REDIRECT_URI = "https://client.example.com/callback";

async function harness(envExtra = {}) {
  const db = createLocalDb(":memory:");
  await applyMigrations(db, MIGRATIONS);
  // #47: fresh databases fail closed; the round-trip test signs up a
  // brand-new user, so the harness enables signups explicitly.
  await setSetting(db, "signups_enabled", "true");
  const sent = [];
  const env = {
    DB: db,
    OAUTH_KV: createMemoryKv(),
    EMAIL: { async send(message) { sent.push(message); } },
    APP_BASE_URL: BASE,
    ...envExtra,
  };
  const provider = createOAuthProvider(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = (request) => provider.fetch(request, env, ctx);
  return { db, env, sent, provider, call };
}

async function makeUser(h, { email = "tyler@example.com", calories = true } = {}) {
  const user = await createUser(h.db, { name: "Tyler", email });
  if (calories) await registry.setEnabled(h.db, user.id, "calories", true);
  const { token } = await createSession(h.db, user.id);
  return { user, cookie: `__Host-tb_session=${token}` };
}

async function registerClient(h, origin = BASE) {
  const res = await h.call(new Request(`${origin}/oauth/register`, {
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
  assert.equal(res.status, 201);
  return res.json();
}

function pkce() {
  const verifier = `test-verifier-${"v".repeat(40)}`;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authorizeUrl(clientId, challenge, { scope = "toolbox offline_access", state = "state-123", origin = BASE } = {}) {
  const url = new URL(`${origin}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("scope", scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url;
}

function cookieHeaderFrom(res) {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

// Capture the structured auth-flow log lines (#178) emitted via
// console.log while `fn` runs: parsed lines plus the raw text, so a
// test can assert both the trace shape and that no secret material
// appears anywhere in it.
function captureAuthFlow() {
  const lines = [];
  const raw = [];
  const original = console.log;
  console.log = (...args) => {
    const text = args.map(String).join(" ");
    raw.push(text);
    try {
      const parsed = JSON.parse(text);
      if (parsed?.source === "auth_flow") lines.push(parsed);
    } catch { /* not an auth-flow line */ }
  };
  return { lines, raw, restore() { console.log = original; } };
}

// GET the consent page; returns { res, html, handle, consentCookie }.
async function getConsent(h, clientId, challenge, sessionCookie, origin = BASE) {
  const res = await h.call(new Request(authorizeUrl(clientId, challenge, { origin }), {
    headers: { cookie: sessionCookie },
  }));
  assert.equal(res.status, 200);
  const html = await res.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(handle, "consent page carries the transaction handle");
  return { res, html, handle, consentCookie: cookieHeaderFrom(res) };
}

async function postDecision(h, { handle, consentCookie, sessionCookie, decision, scopes = ["toolbox", "offline_access"], origin = BASE }) {
  const form = new URLSearchParams();
  form.set("handle", handle);
  form.set("decision", decision);
  for (const s of scopes) form.append("scope", s);
  return h.call(new Request(`${origin}/oauth/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `${sessionCookie}; ${consentCookie}`,
    },
    body: form.toString(),
  }));
}

async function exchangeCode(h, clientId, code, verifier, origin = BASE) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
  });
  const res = await h.call(new Request(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }));
  assert.equal(res.status, 200);
  return res.json();
}

async function mcpWith(h, token, method = "tools/list", params = undefined, origin = BASE) {
  const res = await h.call(new Request(`${origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  return { res, json: res.status === 200 ? await res.json() : null };
}

test("discovery: authorization-server metadata has the expected shape", async () => {
  const h = await harness();
  const res = await h.call(new Request(`${BASE}/.well-known/oauth-authorization-server`));
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.equal(meta.issuer, BASE);
  assert.equal(meta.authorization_endpoint, `${BASE}/oauth/authorize`);
  assert.equal(meta.token_endpoint, `${BASE}/oauth/token`);
  assert.equal(meta.registration_endpoint, `${BASE}/oauth/register`);
  assert.ok(meta.code_challenge_methods_supported.includes("S256"));
  assert.ok(meta.scopes_supported.includes("toolbox"));
  assert.ok(meta.scopes_supported.includes("offline_access"));
  assert.equal(meta.client_id_metadata_document_supported, true, "CIMD advertised");
});

test("discovery: RFC 9728 resource metadata names the origin as the resource", async () => {
  const h = await harness();
  const res = await h.call(new Request(`${BASE}/.well-known/oauth-protected-resource`));
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.equal(meta.resource, BASE);
  assert.deepEqual(meta.authorization_servers, [BASE]);
  assert.ok(meta.scopes_supported.includes("toolbox"));
  assert.ok(meta.bearer_methods_supported.includes("header"));
});

test("unauthenticated /mcp gets the OAuth 401 challenge", async () => {
  const h = await harness();
  const { res } = await mcpWith(h, "");
  assert.equal(res.status, 401);
  const challenge = res.headers.get("www-authenticate") ?? "";
  assert.ok(challenge.includes(`${BASE}/.well-known/oauth-protected-resource`), `challenge points at the resource metadata: ${challenge}`);

  const garbage = await mcpWith(h, "not-a-real-token");
  assert.equal(garbage.res.status, 401);
  assert.equal((await garbage.res.json()).error, "invalid_token");
});

test("DCR registers a public client", async () => {
  const h = await harness();
  const client = await registerClient(h);
  assert.equal(typeof client.client_id, "string");
  assert.ok(client.client_id.length >= 8, "an opaque client_id was issued");
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.deepEqual(client.redirect_uris, [REDIRECT_URI]);
});

test("full flow: consent approve -> code + PKCE exchange -> /mcp, REST, refresh", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const client = await registerClient(h);
  const { verifier, challenge } = pkce();

  const { html, handle, consentCookie } = await getConsent(h, client.client_id, challenge, cookie);
  assert.ok(html.includes("Test Client"), "consent names the client");
  assert.ok(html.includes("tyler@example.com"), "consent names the account");
  assert.ok(html.includes("Calories"), "consent lists enabled modules");
  assert.ok(html.includes("toolbox"), "consent shows the requested scope");

  const decision = await postDecision(h, { handle, consentCookie, sessionCookie: cookie, decision: "approve" });
  assert.equal(decision.status, 302);
  const back = new URL(decision.headers.get("location"));
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT_URI);
  assert.equal(back.searchParams.get("state"), "state-123");
  assert.ok(back.searchParams.get("code"), "an authorization code came back");
  assert.equal(back.searchParams.get("iss"), BASE);

  const tokens = await exchangeCode(h, client.client_id, back.searchParams.get("code"), verifier);
  assert.equal(tokens.token_type.toLowerCase(), "bearer");
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token, "refresh token issued");
  assert.ok(tokens.scope.split(" ").includes("toolbox"));

  // The access token on /mcp returns only the enabled module's tools.
  const list = await mcpWith(h, tokens.access_token);
  assert.equal(list.res.status, 200);
  const names = list.json.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "delete_entry", "get_range", "get_settings", "get_today", "get_weights",
    "log_entry", "log_weight", "search_food", "undo_last", "update_target",
  ], "exactly the enabled calories module's tools");

  // …and the same token works on REST, via the app layer.
  const rest = await h.call(new Request(`${BASE}/api/v1/modules`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  }));
  assert.equal(rest.status, 200);
  assert.equal((await rest.json()).modules.find((m) => m.key === "calories").enabled, true);
  const today = await h.call(new Request(`${BASE}/api/v1/today`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  }));
  assert.equal(today.status, 200, "module REST route works with the OAuth token");

  // Refresh grant mints a new working access token.
  const refreshForm = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: client.client_id,
  });
  const refreshedRes = await h.call(new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: refreshForm.toString(),
  }));
  assert.equal(refreshedRes.status, 200);
  const refreshed = await refreshedRes.json();
  assert.ok(refreshed.access_token);
  const relist = await mcpWith(h, refreshed.access_token);
  assert.equal(relist.res.status, 200);
});

test("consent page shows the full, escaped redirect URI and when the client first registered (#88)", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const redirect = "https://client.example.com/cb?x=1&y='2'";
  const reg = await h.call(new Request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Uri Client", redirect_uris: [redirect],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  }));
  assert.equal(reg.status, 201);
  const client = await reg.json();
  const { challenge } = pkce();
  const url = authorizeUrl(client.client_id, challenge);
  url.searchParams.set("redirect_uri", redirect);
  const page = await h.call(new Request(url, { headers: { cookie } }));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("https://client.example.com/cb?x=1&amp;y=&#39;2&#39;"), "the full URI is shown, HTML-escaped");
  assert.ok(!html.includes("cb?x=1&y="), "no unescaped copy of the URI");
  const registeredOn = new Date(client.client_id_issued_at * 1000).toISOString().slice(0, 10);
  assert.ok(html.includes(`first registered with Toolbox on <strong>${registeredOn}</strong>`));
  assert.ok(html.includes("less than a day ago"), "a client registered just now is flagged");
});

test("registrationNotice: date only for an older client, flagged under a day, empty when unknown (#88)", async () => {
  const { registrationNotice } = await import("../src/oauth.js");
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  assert.equal(registrationNotice(null, now), "");
  const old = registrationNotice(Date.UTC(2026, 10, 1), now);
  assert.ok(old.includes("<strong>2026-11-01</strong>"));
  assert.ok(!old.includes("less than a day ago"));
  assert.ok(registrationNotice(now - 3600_000, now).includes("less than a day ago"));
});

test("consent deny redirects with error=access_denied and the client's state", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const client = await registerClient(h);
  const { challenge } = pkce();
  const { handle, consentCookie } = await getConsent(h, client.client_id, challenge, cookie);

  const decision = await postDecision(h, { handle, consentCookie, sessionCookie: cookie, decision: "deny" });
  assert.equal(decision.status, 302);
  const back = new URL(decision.headers.get("location"));
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT_URI);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("state"), "state-123");
});

test("authorize without a session redirects to /connect carrying the authorize URL", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const res = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get("location"), BASE);
  assert.equal(to.pathname, "/connect");
  const next = to.searchParams.get("next");
  assert.ok(next.startsWith("/oauth/authorize?"), "continuation is the authorize path");
  assert.ok(next.includes(`client_id=${client.client_id}`), "continuation keeps the query");
});

test("magic-link round trip lands back on /oauth/authorize (full continuation)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const url = authorizeUrl(client.client_id, challenge);
  const next = url.pathname + url.search;

  const post = await h.call(new Request(`${BASE}/auth/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "fresh@example.com", next }),
  }));
  assert.equal(post.status, 200);
  const mail = h.sent[h.sent.length - 1];
  const mlToken = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];

  const verify = await h.call(new Request(`${BASE}/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: mlToken }).toString(),
  }));
  assert.equal(verify.status, 302);
  assert.equal(verify.headers.get("location"), next, "verify redirects to the authorize URL, query intact");
  const cookie = cookieHeaderFrom(verify);
  assert.ok(cookie.startsWith("__Host-tb_session="), "session cookie set by verify");

  const consent = await h.call(new Request(url, { headers: { cookie } }));
  assert.equal(consent.status, 200);
  const html = await consent.text();
  assert.ok(html.includes("Test Client"));
  assert.ok(html.includes("fresh@example.com"), "the new account is on the consent page");
  assert.ok(html.includes("Calories"), "new accounts have calories enabled");
});

test("auth flow logging: the signed-out flow emits one correlated trace (#178)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  let flowId, mlToken, sessionToken, code;
  try {
    // 1. Signed-out authorize hit -> /connect, continuation carries
    //    the freshly minted flow id.
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    assert.equal(start.status, 302);
    const connectUrl = new URL(start.headers.get("location"), BASE);
    assert.equal(connectUrl.pathname, "/connect");
    const next = connectUrl.searchParams.get("next");
    flowId = new URL(next, BASE).searchParams.get("flow");
    assert.ok(flowId, "the continuation carries a flow id");

    // 2. The /connect form's magic-link request, with that next.
    const post = await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    assert.equal(post.status, 200);
    const mail = h.sent[h.sent.length - 1];
    mlToken = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];

    // 3. Verify -> back on the authorize URL, session cookie set.
    const verify = await h.call(new Request(`${BASE}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: mlToken }).toString(),
    }));
    assert.equal(verify.status, 302);
    assert.equal(verify.headers.get("location"), next, "verify returns to the authorize URL, flow id intact");
    const sessionCookie = cookieHeaderFrom(verify);
    sessionToken = /__Host-tb_session=([^;]+)/.exec(sessionCookie)[1];

    // 4. Consent page: the form carries the same flow id, hidden.
    const consent = await h.call(new Request(`${BASE}${next}`, { headers: { cookie: sessionCookie } }));
    assert.equal(consent.status, 200);
    const html = await consent.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    const flowField = /name="flow" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(handle, "consent page carries the transaction handle");
    assert.equal(flowField, flowId, "consent form carries the flow id");
    const consentCookie = cookieHeaderFrom(consent);

    // 5. Approve -> the code redirect to the client.
    const form = new URLSearchParams();
    form.set("handle", handle);
    form.set("flow", flowField);
    form.set("decision", "approve");
    form.append("scope", "toolbox");
    form.append("scope", "offline_access");
    const decision = await h.call(new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${consentCookie}; ${sessionCookie}`,
      },
      body: form.toString(),
    }));
    assert.equal(decision.status, 302);
    code = new URL(decision.headers.get("location")).searchParams.get("code");
    assert.ok(code, "an authorization code came back");
  } finally {
    cap.restore();
  }

  // The whole attempt reconstructs from the log: every step, in
  // order, under the one flow id.
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "authorize_show:redirected_to_connect",
    "magic_link_requested:sent",
    "magic_link_verified:redirected_to_next",
    "authorize_show:signed_in",
    "consent_shown:",
    "consent_decision:approved",
    "code_redirect_issued:",
  ]);
  assert.ok(cap.lines.every((l) => l.flow_id === flowId), "one flow id across every step");
  const issued = cap.lines.find((l) => l.step === "code_redirect_issued");
  assert.equal(issued.redirect_host, "client.example.com", "only the redirect host is logged");

  // No secret material anywhere in the emitted lines: not the email,
  // not the magic-link token, not the session token, not the code.
  const everything = cap.raw.join("\n");
  for (const secret of ["fresh@example.com", mlToken, sessionToken, code]) {
    assert.ok(secret && !everything.includes(secret), "no secret material in the flow log");
  }
});

test("auth flow logging: an abandoned flow shows only the steps it reached (#178)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    assert.equal(start.status, 302);
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    const post = await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    assert.equal(post.status, 200);
    // The user never clicks the link: the flow stops here.
  } finally {
    cap.restore();
  }
  assert.deepEqual(cap.lines.map((l) => l.step), ["authorize_show", "magic_link_requested"]);
});

test("auth flow logging: a failed email delivery is logged as send_failed, not sent (#178)", async () => {
  const h = await harness({ EMAIL: { async send() { throw new Error("provider down"); } } });
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    assert.equal(start.status, 302);
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    // The response stays the generic 200 (no state leaks through it);
    // only the flow line tells the truth about the delivery.
    const post = await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    assert.equal(post.status, 200);
  } finally {
    cap.restore();
  }
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "authorize_show:redirected_to_connect",
    "magic_link_requested:send_failed",
  ]);
});

test("auth flow logging: a rate-limited link request is logged as rate_limited (#178)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  // Burn the per-email hourly allowance (5) with plain sign-ins.
  for (let i = 0; i < 5; i++) {
    const res = await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com" }),
    }));
    assert.equal(res.status, 200);
  }
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    assert.equal(start.status, 302);
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    const post = await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    assert.equal(post.status, 200, "the response is still the generic 200");
  } finally {
    cap.restore();
  }
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "authorize_show:redirected_to_connect",
    "magic_link_requested:rate_limited",
  ]);
});

test("auth flow logging: a missing EMAIL binding is logged as not_sent (#178)", async () => {
  const h = await harness({ EMAIL: undefined });
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    assert.equal(start.status, 302);
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    const post = await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    assert.equal(post.status, 200);
  } finally {
    cap.restore();
  }
  // sendMagicLinkEmail does not throw for a missing binding — it
  // returns false, and the flow line must say so.
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "authorize_show:redirected_to_connect",
    "magic_link_requested:not_sent",
  ]);
});

test("auth flow logging: verify refused by closed signups still closes the trace (#178)", async () => {
  const h = await harness();
  await setSetting(h.db, "signups_enabled", "false");
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    const mail = h.sent[h.sent.length - 1];
    const mlToken = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];
    const verify = await h.call(new Request(`${BASE}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: mlToken }).toString(),
    }));
    assert.equal(verify.status, 403, "signups closed refuses the new account");
  } finally {
    cap.restore();
  }
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "authorize_show:redirected_to_connect",
    "magic_link_requested:sent",
    "magic_link_verified:signups_disabled",
  ]);
});

test("auth flow logging: a decision POST without a session logs session_expired (#178)", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const client = await registerClient(h);
  const { challenge } = pkce();
  const { html, handle, consentCookie } = await getConsent(h, client.client_id, challenge, cookie);
  const flowField = /name="flow" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(flowField, "consent form carries the flow id");
  const cap = captureAuthFlow();
  try {
    // Same consent transaction and form, but the session cookie is
    // gone (browser restarted, session expired): the decision
    // refuses — and the flow line still lands, because the form is
    // parsed before the session check.
    const form = new URLSearchParams();
    form.set("handle", handle);
    form.set("flow", flowField);
    form.set("decision", "approve");
    form.append("scope", "toolbox");
    const decision = await h.call(new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: consentCookie },
      body: form.toString(),
    }));
    assert.equal(decision.status, 400);
  } finally {
    cap.restore();
  }
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "consent_decision:session_expired",
  ]);
});

test("auth flow logging: a decision with a stale handle logs failed (#178)", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const consent = await h.call(new Request(authorizeUrl(client.client_id, challenge), {
      headers: { cookie },
    }));
    assert.equal(consent.status, 200);
    const html = await consent.text();
    const flowField = /name="flow" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(flowField);
    const form = new URLSearchParams();
    form.set("handle", "stale-handle");
    form.set("flow", flowField);
    form.set("decision", "approve");
    form.append("scope", "toolbox");
    const decision = await h.call(new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${cookieHeaderFrom(consent)}; ${cookie}`,
      },
      body: form.toString(),
    }));
    assert.equal(decision.status, 400, "the stale transaction is refused");
  } finally {
    cap.restore();
  }
  const last = cap.lines[cap.lines.length - 1];
  assert.deepEqual(
    { step: last.step, outcome: last.outcome },
    { step: "consent_decision", outcome: "failed" },
    "the flow closes with a failed decision, not silence",
  );
});

test("auth flow logging: a denied consent is the last step of its flow (#178)", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const consent = await h.call(new Request(authorizeUrl(client.client_id, challenge), {
      headers: { cookie },
    }));
    assert.equal(consent.status, 200);
    const html = await consent.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    const flowField = /name="flow" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(handle && flowField, "consent page carries handle and flow id");
    const form = new URLSearchParams();
    form.set("handle", handle);
    form.set("flow", flowField);
    form.set("decision", "deny");
    const decision = await h.call(new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${cookieHeaderFrom(consent)}; ${cookie}`,
      },
      body: form.toString(),
    }));
    assert.equal(decision.status, 302);
  } finally {
    cap.restore();
  }
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), [
    "authorize_show:signed_in",
    "consent_shown:",
    "consent_decision:denied",
  ]);
});

test("auth flow logging: an authorize hit that fails to parse still logs when it carries a flow id (#178)", async () => {
  const h = await harness();
  const flowId = crypto.randomUUID();
  const cap = captureAuthFlow();
  let res, resNoFlow;
  try {
    res = await h.call(new Request(
      `${BASE}/oauth/authorize?response_type=code&client_id=no-such-client&redirect_uri=${encodeURIComponent("https://example.com/callback")}&flow=${flowId}`,
    ));
    resNoFlow = await h.call(new Request(
      `${BASE}/oauth/authorize?response_type=code&client_id=no-such-client&redirect_uri=${encodeURIComponent("https://example.com/callback")}`,
    ));
  } finally {
    cap.restore();
  }
  assert.equal(res.status, 400, "unknown client is an error page");
  assert.equal(resNoFlow.status, 400);
  // Only the hit that carried an id logs; a failed parse mints nothing.
  assert.deepEqual(cap.lines.map((l) => `${l.step}:${l.outcome ?? ""}`), ["authorize_show:invalid_request"]);
  assert.equal(cap.lines[0].flow_id, flowId, "the line carries the id the URL carried");
});

test("a decision POST with a non-form body and no session is a 400, not a throw (#179)", async () => {
  const h = await harness();
  const res = await h.call(new Request(`${BASE}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "approve" }),
  }));
  assert.equal(res.status, 400, "malformed anonymous POST gets the expired-session page");
});

test("auth flow logging: reusing a redeemed link logs already_used (#178)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    const mail = h.sent[h.sent.length - 1];
    const mlToken = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];
    const body = new URLSearchParams({ token: mlToken }).toString();
    const first = await h.call(new Request(`${BASE}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }));
    assert.equal(first.status, 302, "first redeem signs in");
    const second = await h.call(new Request(`${BASE}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }));
    assert.notEqual(second.status, 302, "second redeem is refused");
  } finally {
    cap.restore();
  }
  const verified = cap.lines.filter((l) => l.step === "magic_link_verified").map((l) => l.outcome);
  assert.deepEqual(verified, ["redirected_to_next", "already_used"]);
});

test("auth flow logging: a JSON verify logs signed_in_json (#178)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    const mail = h.sent[h.sent.length - 1];
    const mlToken = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];
    const verify = await h.call(new Request(`${BASE}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ token: mlToken }).toString(),
    }));
    assert.equal(verify.status, 200, "JSON verify signs in without redirecting");
  } finally {
    cap.restore();
  }
  const verified = cap.lines.filter((l) => l.step === "magic_link_verified").map((l) => l.outcome);
  assert.deepEqual(verified, ["signed_in_json"]);
});

test("auth flow logging: an expired link logs expired (#178)", async () => {
  const h = await harness();
  const client = await registerClient(h);
  const { challenge } = pkce();
  const cap = captureAuthFlow();
  try {
    const start = await h.call(new Request(authorizeUrl(client.client_id, challenge)));
    const next = new URL(start.headers.get("location"), BASE).searchParams.get("next");
    await h.call(new Request(`${BASE}/auth/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fresh@example.com", next }),
    }));
    const mail = h.sent[h.sent.length - 1];
    const mlToken = /token=(ml_[0-9a-f]+)/.exec(mail.text ?? mail.html)[1];
    await run(h.db, "UPDATE core_magic_links SET expires_at = ? WHERE email = ?", "2000-01-01T00:00:00.000Z", "fresh@example.com");
    const verify = await h.call(new Request(`${BASE}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: mlToken }).toString(),
    }));
    assert.notEqual(verify.status, 302, "expired link is refused");
  } finally {
    cap.restore();
  }
  const verified = cap.lines.filter((l) => l.step === "magic_link_verified").map((l) => l.outcome);
  assert.deepEqual(verified, ["expired"]);
});

test("tb_ bearer regression through the provider: /mcp and REST", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Legacy", email: "legacy@example.com" });
  await registry.setEnabled(h.db, user.id, "calories", true);
  const tb = await issueToken(h.db, user.id, "test");

  const list = await mcpWith(h, tb);
  assert.equal(list.res.status, 200, "tb_ token still works on /mcp");
  assert.equal(list.json.result.tools.length, 10, "the same enabled-tools list as OAuth");

  const rest = await h.call(new Request(`${BASE}/api/v1/modules`, {
    headers: { authorization: `Bearer ${tb}` },
  }));
  assert.equal(rest.status, 200, "tb_ token still works on REST");

  // A revoked tb_ token stops working through the provider too.
  const { run } = await import("../src/core/db.js");
  await run(h.db, "UPDATE core_api_tokens SET revoked_at = ? WHERE user_id = ?", new Date().toISOString(), user.id);
  const dead = await mcpWith(h, tb);
  assert.equal(dead.res.status, 401);
});

// ---------------------------------------------------------------------------
// Non-production origins (issue #23 staging regression). The deployed
// staging Worker runs this same provider at
// https://staging.toolbox.txe.app, where APP_BASE_URL names that
// origin. The provider checks token audiences against the actual
// request URL, so when the canonical resource was pinned to the
// production origin, EVERY /mcp token check 401'd on staging
// ("Token audience does not match resource server") while REST —
// which never passes that check — kept working; the hosted smoke run
// of Deploy 47430010112 failed exactly there. These tests pin the
// per-deployment resource: each deployment is its own resource
// server, and audiences stay bound to it.

const STAGING = "https://staging.toolbox.txe.app";
const INIT_PARAMS = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "test", version: "1" },
};

test("non-production origin: resource metadata names the deployment's own origin", async () => {
  const h = await harness({ APP_BASE_URL: STAGING });
  const res = await h.call(new Request(`${STAGING}/.well-known/oauth-protected-resource`));
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.equal(meta.resource, STAGING);
  assert.deepEqual(meta.authorization_servers, [STAGING]);
});

test("non-production origin: tb_ token initialize, tools/list, tools/call on /mcp", async () => {
  const h = await harness({ APP_BASE_URL: STAGING });
  const user = await createUser(h.db, { name: "Smoke", email: "smoke@toolbox.txe.app" });
  await registry.setEnabled(h.db, user.id, "tasks", true);
  const tb = await issueToken(h.db, user.id, "smoke");

  const init = await mcpWith(h, tb, "initialize", INIT_PARAMS, STAGING);
  assert.equal(init.res.status, 200, "initialize succeeds at the staging origin");
  assert.ok(typeof init.json.result.instructions === "string" && init.json.result.instructions.length > 0,
    "initialize carries instructions");

  const list = await mcpWith(h, tb, "tools/list", undefined, STAGING);
  assert.equal(list.res.status, 200);
  const names = list.json.result.tools.map((t) => t.name);
  assert.ok(names.includes("list_lists"), `tools/list includes list_lists (got ${names.length} tools)`);

  const call = await mcpWith(h, tb, "tools/call", { name: "list_lists", arguments: {} }, STAGING);
  assert.equal(call.res.status, 200, "tools/call list_lists succeeds");

  // The same token presented at the production origin is rejected by
  // this staging-configured provider: audiences stay bound.
  const cross = await mcpWith(h, tb, "tools/list", undefined, BASE);
  assert.equal(cross.res.status, 401, "staging token is not valid at the production origin");
});

test("non-production origin: full OAuth flow token works on /mcp", async () => {
  const h = await harness({ APP_BASE_URL: STAGING });
  const { cookie } = await makeUser(h);
  const client = await registerClient(h, STAGING);
  const { verifier, challenge } = pkce();

  const { handle, consentCookie } = await getConsent(h, client.client_id, challenge, cookie, STAGING);
  const decision = await postDecision(h, { handle, consentCookie, sessionCookie: cookie, decision: "approve", origin: STAGING });
  assert.equal(decision.status, 302);
  const back = new URL(decision.headers.get("location"));
  assert.ok(back.searchParams.get("code"), "an authorization code came back");

  const tokens = await exchangeCode(h, client.client_id, back.searchParams.get("code"), verifier, STAGING);
  assert.ok(tokens.access_token);
  const list = await mcpWith(h, tokens.access_token, "tools/list", undefined, STAGING);
  assert.equal(list.res.status, 200, "provider-issued token works on /mcp at its own origin");
  assert.ok(list.json.result.tools.length > 0);
});

test("audience stays bound: production-configured provider rejects tokens at another origin", async () => {
  const h = await harness();
  const user = await createUser(h.db, { name: "Legacy", email: "legacy2@example.com" });
  await registry.setEnabled(h.db, user.id, "calories", true);
  const tb = await issueToken(h.db, user.id, "test");
  const res = await mcpWith(h, tb, "tools/list", undefined, STAGING);
  assert.equal(res.res.status, 401,
    "a valid tb_ token at a foreign origin is still rejected — the fix binds audiences per deployment, it does not loosen them");
});

// ---------------------------------------------------------------------------
// Issue #39 (H1): OAuth access tokens are DATA-PLANE ONLY. Dynamic client
// registration and CIMD are open, so any client the user approves once
// holds a token; that token must never mint tb_ tokens, delete the
// account, change module enablement, or reach the admin API, and a grant
// approved WITHOUT the `toolbox` scope must open nothing at all.

async function oauthAccessToken(h, cookie, { scopes, origin = BASE } = {}) {
  const client = await registerClient(h, origin);
  const { verifier, challenge } = pkce();
  const { handle, consentCookie } = await getConsent(h, client.client_id, challenge, cookie, origin);
  const decision = await postDecision(h, {
    handle, consentCookie, sessionCookie: cookie, decision: "approve", scopes, origin,
  });
  assert.equal(decision.status, 302);
  const code = new URL(decision.headers.get("location")).searchParams.get("code");
  assert.ok(code, "an authorization code came back");
  return exchangeCode(h, client.client_id, code, verifier, origin);
}

async function rest(h, method, path, token, { body, origin = BASE, headers = {} } = {}) {
  const res = await h.call(new Request(`${origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      // The page header proves it is the bearer, not CSRF, that is refused.
      "x-toolbox-page": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { res, status: res.status, json };
}

async function makeAdminUser(h, email = "owner@example.com") {
  const made = await makeUser(h, { email });
  const { run } = await import("../src/core/db.js");
  await run(h.db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", made.user.id);
  return made;
}

async function mcpWithRaw(h, token) {
  return h.call(new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
}

test("H1: an OAuth token cannot mint tokens, delete the account, toggle modules, or use the admin API", async () => {
  const h = await harness();
  const { user, cookie } = await makeAdminUser(h);
  const tokens = await oauthAccessToken(h, cookie, { scopes: ["toolbox", "offline_access"] });
  assert.ok(tokens.scope.split(" ").includes("toolbox"), "the grant HAS the toolbox scope: the refusal below is about the credential kind");
  const { all } = await import("../src/core/db.js");
  const tbBefore = (await all(h.db, "SELECT id FROM core_api_tokens WHERE user_id = ?", user.id)).length;

  const attempts = [
    ["POST", "/api/v1/tokens", { label: "forever" }],
    ["GET", "/api/v1/tokens", undefined],
    ["DELETE", "/api/v1/tokens/some-id", undefined],
    ["DELETE", "/api/v1/account", undefined],
    ["GET", "/api/v1/account", undefined],
    ["GET", "/api/v1/account/sessions", undefined],
    ["DELETE", "/api/v1/account/sessions/some-id", undefined],
    ["POST", "/api/v1/account/sessions/revoke-all", {}],
    ["PATCH", "/api/v1/modules", { key: "tasks", enabled: true }],
    ["GET", "/api/v1/admin/users", undefined],
    ["GET", "/api/v1/admin/overview", undefined],
    ["PATCH", "/api/v1/admin/settings", { signups_enabled: false }],
    ["POST", "/api/v1/admin/invites", { emails: ["x@example.com"] }],
    ["GET", "/api/v1/admin/flags", undefined],
  ];
  for (const [method, path, body] of attempts) {
    const r = await rest(h, method, path, tokens.access_token, { body });
    assert.ok(r.status === 401 || r.status === 403, `${method} ${path} with an OAuth token: got ${r.status}`);
  }

  // Nothing happened: no tb_ token minted, the account still exists,
  // module enablement unchanged.
  assert.equal((await all(h.db, "SELECT id FROM core_api_tokens WHERE user_id = ?", user.id)).length, tbBefore,
    "no permanent tb_ token was minted");
  assert.equal((await all(h.db, "SELECT id FROM core_users WHERE id = ?", user.id)).length, 1, "the account survives");
  assert.deepEqual(await registry.enabledKeys(h.db, user.id), ["calories"], "module enablement untouched");

  // The data plane still works with the same token.
  assert.equal((await rest(h, "GET", "/api/v1/today", tokens.access_token)).status, 200);
  assert.equal((await mcpWith(h, tokens.access_token)).res.status, 200);
});

test("H1: a grant approved with only offline_access is rejected on /mcp and on every data route", async () => {
  const h = await harness();
  const { cookie } = await makeAdminUser(h);
  const tokens = await oauthAccessToken(h, cookie, { scopes: ["offline_access"] });
  assert.ok(!tokens.scope.split(" ").includes("toolbox"), "the grant lacks the toolbox scope");

  // /mcp: 403 insufficient_scope with a re-authorize challenge.
  const mcp = await mcpWithRaw(h, tokens.access_token);
  assert.equal(mcp.status, 403);
  assert.equal((await mcp.json()).error.code, "insufficient_scope");
  const challenge = mcp.headers.get("www-authenticate") ?? "";
  assert.ok(challenge.includes('error="insufficient_scope"') && challenge.includes('scope="toolbox"'), challenge);

  // Module REST routes and the other data routes: same 403.
  for (const [method, path] of [
    ["GET", "/api/v1/today"],
    ["GET", "/api/v1/tools"],
    ["GET", "/api/v1/modules"],
    ["GET", "/api/v1/flags"],
    ["GET", "/api/v1/tasks/lists"],
  ]) {
    const r = await rest(h, method, path, tokens.access_token);
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.equal(r.json.error.code, "insufficient_scope", `${method} ${path}`);
    assert.ok((r.res.headers.get("www-authenticate") ?? "").includes("insufficient_scope"));
  }

  // And still nothing on the account plane.
  const mint = await rest(h, "POST", "/api/v1/tokens", tokens.access_token, { body: {} });
  assert.ok(mint.status === 401 || mint.status === 403);
});

test("H1: an OAuth token bound to another deployment's audience is rejected on REST", async () => {
  const STAGING_BASE = "https://staging.toolbox.txe.app";
  const h = await harness();
  const { cookie } = await makeUser(h);
  const tokens = await oauthAccessToken(h, cookie, { scopes: ["toolbox"] });
  assert.equal((await rest(h, "GET", "/api/v1/today", tokens.access_token)).status, 200, "valid at its own origin");

  // A second deployment sharing the same KV and DB: the token's
  // audience is the production origin, so staging must refuse it.
  const env2 = { ...h.env, APP_BASE_URL: STAGING_BASE };
  delete env2.OAUTH_PROVIDER;
  const provider2 = createOAuthProvider(env2);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const res = await provider2.fetch(new Request(`${STAGING_BASE}/api/v1/today`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  }), env2, ctx);
  assert.equal(res.status, 401, "audience mismatch is refused on the REST path");
});

test("H1: the consent page states exactly what each scope grants", async () => {
  const h = await harness();
  const { cookie } = await makeUser(h);
  const client = await registerClient(h);
  const { challenge } = pkce();
  const { html } = await getConsent(h, client.client_id, challenge, cookie);
  assert.match(html, /cannot create API tokens/i);
  assert.match(html, /change your account/i);
  assert.match(html, /admin/i);
  assert.match(html, /refresh token/i);
  assert.ok(!html.includes("use your enabled Toolbox modules"), "the old vague copy is gone");
});

test("H1: tb_ tokens keep the data plane and lose the account plane", async () => {
  const h = await harness();
  const { user } = await makeAdminUser(h, "tbadmin@example.com");
  const tb = await issueToken(h.db, user.id, "test");
  // Data plane: works on /mcp and module REST.
  assert.equal((await mcpWith(h, tb)).res.status, 200);
  assert.equal((await rest(h, "GET", "/api/v1/today", tb)).status, 200);
  // Account/admin plane: refused even for an admin's own tb_ token.
  for (const [method, path, body] of [
    ["POST", "/api/v1/tokens", { label: "x" }],
    ["DELETE", "/api/v1/account", undefined],
    ["PATCH", "/api/v1/modules", { key: "tasks", enabled: true }],
    ["GET", "/api/v1/admin/users", undefined],
  ]) {
    assert.equal((await rest(h, method, path, tb, { body })).status, 401, `${method} ${path}`);
  }
});
