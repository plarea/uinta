// Security response headers (issue #46, M3): one wrapper applied to
// every response the deployed Worker sends — pages, JSON APIs, the
// OAuth provider's own responses (discovery, token endpoint, the
// /mcp 401 challenge), and the page assets. It is hooked in at the
// deployed entry (src/worker.js) so nothing that reaches a client
// can bypass it.
//
// The CSP is strict because the pages no longer carry inline scripts
// or styles (issue #74: page JS and CSS are same-origin assets):
//   - script-src 'self': only /assets/*.js may run.
//   - style-src 'self': only /assets/pages.css; no style attributes.
//   - frame-ancestors 'none': the consent and account pages can never
//     be framed (X-Frame-Options: DENY is sent too, for older UAs).
//   - default-src 'none' with explicit allows: same-origin fetches
//     (connect-src) and form posts (form-action) only.
// Referrer-Policy: no-referrer because token-bearing URLs exist
// (/auth/verify?token=…, /invite/<token>): a referrer must never
// carry one to another origin (or anywhere).
//
// Cache-Control: no-store is applied to the responses that carry
// secrets: the magic-link verify page and its JSON variant (both
// contain a freshly issued API token), the OAuth consent page and
// its decision posts, the invite landing/accept flow (token in the
// URL), and POST /api/v1/tokens (the one response that returns a new
// token in the body).

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const SECURITY_HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-frame-options": "DENY",
};

// ---------- consent page: the redirect target joins form-action ----------
//
// Chromium-based browsers (and Safari) apply `form-action` to the
// redirects that follow a form submission, not only to the form's own
// URL. The consent page's POST answers `302` to the client's redirect
// URI (the OAuth callback: https://client.example/..., or a loopback
// listener such as http://127.0.0.1:1455/... for CLIs like Codex), so
// with a bare `form-action 'self'` the browser silently refuses to
// follow it: the user clicks Approve, nothing happens, and the client
// never receives its code. Firefox does not enforce this, which is why
// the failure is browser-dependent.
//
// The fix keeps the policy as tight as it can be: ONLY the consent page
// (GET /oauth/authorize, 200) names ONE extra origin in form-action —
// the redirect URI the provider already validated against the
// client's registration — and every other response keeps the bare
// policy. src/oauth.js marks the consent response with the redirect URI
// via allowFormRedirectTo(); this wrapper turns the mark into a CSP
// source and always strips it, so it never reaches a client.

const REDIRECT_MARK = "x-toolbox-form-action-uri";

// The CSP source expression that lets a form submission redirect to
// `uri`: its exact origin (so a loopback port is pinned). Only http(s)
// is ever named: the provider accepts only https, or http on a loopback
// host, as a client redirect URI (private-use schemes such as myapp://
// need its allowPrivateUseRedirectUris option, which this deployment
// does not set; tests/security-headers.test.js pins that). Everything
// else, javascript:/data: included, gets null: the page then keeps the
// bare policy and the redirect is blocked, which fails closed.
//
// Known gap: an IPv6 literal (http://[::1]:PORT/...) also gets null.
// The CSP host-source grammar has no IPv6 syntax, and Chromium discards
// such a source (verified in a browser: the redirect stays blocked), so
// naming it would only look like a fix. A client that registers an
// IPv6-loopback redirect URI still cannot complete consent in Chromium;
// the IPv4 and localhost forms (what Codex and other CLIs use) work.
export function formActionSourceFor(uri) {
  let url;
  try {
    url = new URL(String(uri));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname.startsWith("[")) return null; // IPv6 literal: see above
  // url.origin is scheme://host[:port], already normalized (lowercase,
  // IDN as punycode). The WHATWG parser accepts `*` in a host and the
  // provider accepts `https://*/cb` as a redirect URI, which CSP would
  // read as a WILDCARD host-source (every https origin), so the host is
  // held to plain hostname/IPv4 characters: nothing that could end the
  // directive, add a keyword or widen the match gets through.
  return /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(url.origin) ? url.origin : null;
}

// Mark a response with the redirect URI its form will be sent to.
// Mutates and returns `response` (the consent response is ours).
export function allowFormRedirectTo(response, redirectUri) {
  response.headers.set(REDIRECT_MARK, String(redirectUri));
  return response;
}

function isConsentPage(request, response) {
  if (request.method !== "GET" || response.status !== 200) return false;
  return new URL(request.url).pathname === "/oauth/authorize";
}

function contentSecurityPolicyFor(request, response) {
  const mark = response.headers.get(REDIRECT_MARK);
  if (!mark || !isConsentPage(request, response)) return CONTENT_SECURITY_POLICY;
  const source = formActionSourceFor(mark);
  if (!source) return CONTENT_SECURITY_POLICY;
  return CONTENT_SECURITY_POLICY.replace("form-action 'self'", `form-action 'self' ${source}`);
}

const INVITE_PATH = /^\/invite\/[^/]+/;

// The two confirmation pages that carry a token in the URL and post a
// form back to this app (GET /auth/verify, GET /invite/<token>) may opt
// in to `Referrer-Policy: same-origin` by setting it on the response.
// Under no-referrer a browser sends `Origin: null` on its own form POST,
// which is indistinguishable from a cross-site page with its own
// no-referrer policy (#87); under same-origin it sends the real Origin,
// so the POST endpoints can refuse "null". same-origin still sends
// nothing to any other origin; the full URL goes only to this app's own
// assets. Nothing else gets this: every other response is no-referrer.
function mayUseSameOriginReferrer(request, response) {
  if (request.method !== "GET" || response.status !== 200) return false;
  if (response.headers.get("referrer-policy") !== "same-origin") return false;
  const { pathname } = new URL(request.url);
  return pathname === "/auth/verify" || /^\/invite\/[^/]+$/.test(pathname);
}

export function isNoStoreRequest(request) {
  const url = new URL(request.url);
  if (url.pathname === "/auth/verify") return true;
  if (url.pathname === "/oauth/authorize") return true;
  if (INVITE_PATH.test(url.pathname)) return true;
  if (url.pathname === "/api/v1/tokens" && request.method === "POST") return true;
  return false;
}

// Return a copy of `response` with the security headers set. The body
// and status pass through untouched; existing headers are preserved
// (Set-Cookie included) except the ones this wrapper owns.
export function withSecurityHeaders(request, response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  headers.set("content-security-policy", contentSecurityPolicyFor(request, response));
  headers.delete(REDIRECT_MARK); // internal; never sent to a client
  if (mayUseSameOriginReferrer(request, response)) headers.set("referrer-policy", "same-origin");
  if (isNoStoreRequest(request)) {
    headers.set("cache-control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
