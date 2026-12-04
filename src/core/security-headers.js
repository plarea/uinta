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

const INVITE_PATH = /^\/invite\/[^/]+/;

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
  if (isNoStoreRequest(request)) {
    headers.set("cache-control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
