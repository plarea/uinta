// Auth-flow correlation logging (issue #178, ADR 0001).
//
// Platform traces (Cloudflare Workers tracing) are per-request: they
// show what one invocation did, but not that five separate requests
// were one user's connect attempt. This module ties a connect attempt
// together with a flow id: a UUID minted at the first
// /oauth/authorize hit and carried in the authorize URL through the
// /connect + magic-link `next` round trip, then through the consent
// form as a hidden field.
//
// Each step emits ONE structured JSON line via console.log, which
// Workers Logs captures and indexes (ADR 0001: operational telemetry
// lives on the platform layer). No D1 writes: the D1 request log is
// domain telemetry and deliberately does not grow an auth surface.
//
// Metadata only, by construction: the only fields ever emitted are
// the step name, the flow id, an outcome word, the OAuth client id,
// granted/requested scopes, and a redirect HOST. Never tokens, codes,
// emails, session material, or full redirect URIs (the URI carries
// the authorization code).

const FLOW_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A client-supplied or form-carried flow id is only ever a
// correlation label, never a credential — but it is still validated
// as a UUID before it is trusted into a log line or a URL, so a
// crafted value cannot smuggle arbitrary text into either.
export function validFlowId(value) {
  return typeof value === "string" && FLOW_ID_RE.test(value) ? value : null;
}

// The flow id on a URL's `flow` query parameter, or null.
export function flowIdFromParams(searchParams) {
  return validFlowId(searchParams?.get("flow"));
}

// The flow id for this authorize hit: the one the URL already carries
// (a resumed flow), or a freshly minted one (a new flow).
export function flowIdForParams(searchParams) {
  return flowIdFromParams(searchParams) ?? crypto.randomUUID();
}

// The flow id inside a magic-link `next` continuation (the authorize
// URL rides inside it), or null when the continuation is not an
// authorize URL carrying one — plain sign-ins have no flow.
export function flowIdFromNext(next) {
  if (typeof next !== "string" || next.length === 0) return null;
  try {
    const url = new URL(next, "https://toolbox.txe.app");
    // Only an authorize continuation carries a flow id. validateNextPath
    // also allows /tools, /connect and /account, and a `flow` param
    // there was never an authorize flow — reading it would emit trace
    // lines under an id nothing else uses.
    if (url.pathname !== "/oauth/authorize") return null;
    return flowIdFromParams(url.searchParams);
  } catch {
    return null;
  }
}

// The host of a redirect target, or null when unparseable. The full
// URI is never logged: on the code redirect it carries the code.
export function redirectHostOf(location) {
  try {
    return new URL(location).host || null;
  } catch {
    return null;
  }
}

// Emit one step line. Undefined fields are dropped by JSON.stringify,
// so callers pass only what the step knows.
export function logAuthFlowStep(step, fields = {}) {
  console.log(JSON.stringify({ source: "auth_flow", step, ...fields }));
}
