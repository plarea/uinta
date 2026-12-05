// Same-origin defense in depth for the cookie-authenticated writes and
// the tokenless browser POSTs (issue #87, L13).
//
// The primary CSRF controls are unchanged: the session cookie is
// SameSite=Lax, and session writes also need the X-Toolbox-Page header
// (only same-origin script can set it, because the app sends no CORS
// headers). This adds a second, independent check so that opening CORS
// later, or an XSS that can set headers, does not silently remove all
// protection: a request that says it came from another origin is
// refused.
//
// Rule, in order:
//   1. `Sec-Fetch-Site`, when present (every current browser sends it
//      and page script cannot forge it): `same-origin` and `none`
//      (a user-initiated navigation) are allowed; `same-site` (a
//      sibling subdomain) and `cross-site` are refused. It decides
//      first because the app serves `Referrer-Policy: no-referrer`
//      (security-headers.js), and under that policy browsers send
//      `Origin: null` on EVERY non-CORS POST, same-origin ones too
//      (Fetch spec, "append a request Origin header"). Judging those by
//      Origin alone would refuse the app's own writes.
//   2. Otherwise (no Sec-Fetch-Site: Safari before 16.4, Firefox before
//      90, non-browser clients) take `Origin`; when it is absent, fall
//      back to `Referer`.
//        - neither header: allowed (a non-browser client, or a request
//          whose referrer was suppressed).
//        - an origin: it must be this deployment's (the origin of the
//          request URL, or the configured APP_BASE_URL).
//        - `Origin: null` is opaque. These browsers send it for their
//          OWN same-origin POSTs under no-referrer, so it is not
//          refused on its own: it falls back to `Referer`, which is
//          absent under no-referrer (allowed) or names a foreign
//          origin (refused). ACCEPTED RESIDUAL RISK: on such a browser
//          ANY cross-site page that sets its own no-referrer policy
//          (`<meta name="referrer" content="no-referrer">`, or a
//          sandboxed frame) also sends `Origin: null` and no
//          `Referer`, so it passes this layer. `POST /auth/verify` and
//          `POST /invite/:token/accept` need no cookie and no page
//          header, so there this check is their only CSRF defence and
//          it is bypassable (login CSRF); cookie-authenticated writes
//          still need X-Toolbox-Page, and consent still needs the
//          SameSite cookie and the provider's __Host- binding cookie.
//          The fix would be `Referrer-Policy: same-origin` so same-origin
//          POSTs carry a real Origin and "null" can be refused.
//        - anything unparseable is refused.
//
// Do not open CORS on account or admin APIs without revisiting this
// (docs/tenancy-and-auth.md, "Cross-origin checks").

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function isCrossOrigin(request, env) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null) {
    const site = fetchSite.trim().toLowerCase();
    return site !== "same-origin" && site !== "none";
  }
  let source = request.headers.get("origin");
  if (source === null || source === "null") {
    // Absent, or opaque ("null"): the Referer decides when there is one.
    const referer = request.headers.get("referer");
    if (referer === null) return false;
    source = referer;
  }
  const claimed = originOf(source);
  if (claimed === null || claimed === "null") return true;
  const allowed = new Set([new URL(request.url).origin]);
  const configured = originOf(env?.APP_BASE_URL ?? "");
  if (configured) allowed.add(configured);
  return !allowed.has(claimed);
}
