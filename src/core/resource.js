// The OAuth resource identity and scope vocabulary, kept free of any
// import of the provider package (src/oauth.js imports
// @cloudflare/workers-oauth-provider, which needs `cloudflare:workers`
// and so cannot load in plain Node). src/app.js needs these to confine
// OAuth access tokens to the data plane (issue #39), and src/oauth.js
// re-exports them for the Worker entry and the tests.

import { PRODUCTION_ORIGIN, readAppBaseUrl } from "./config.js";

// The production origin. Not a default for anything (#80): each
// deployment's resource is its own APP_BASE_URL (resourceFromEnv).
export const RESOURCE = PRODUCTION_ORIGIN;

// `toolbox` is the one scope that opens the data plane (/mcp, module
// REST routes, the read endpoints). `offline_access` only asks for a
// refresh token and opens nothing by itself.
export const DATA_SCOPE = "toolbox";
export const SCOPES_SUPPORTED = [DATA_SCOPE, "offline_access"];

// The canonical OAuth resource for THIS deployment: its own origin,
// from APP_BASE_URL (the same source magic-links.js uses for absolute
// links). APP_BASE_URL is required (core/config.js): there is no
// fallback to the production origin, so a deployment that forgets it
// fails instead of binding its tokens to production (#80). Every
// deployment is its own resource server: staging tokens are bound to
// the staging origin, production tokens to the production origin, and
// neither is valid on the other.
export function resourceFromEnv(env) {
  return readAppBaseUrl(env);
}

// A grant's scope as a list of strings. The provider hands scope over
// as an array; a space-separated string (the wire form) is accepted
// too, so a representation change can never turn into an empty or
// character-split list. Anything else is "no scopes" (fail closed).
export function scopeList(scope) {
  if (Array.isArray(scope)) return scope.filter((s) => typeof s === "string");
  if (typeof scope === "string") return scope.split(/\s+/).filter(Boolean);
  return [];
}

// Does a token's audience (a string, an array of strings, or absent)
// name exactly this deployment's resource? An absent audience is NOT
// accepted: a token not bound to this resource is not for us.
export function audienceIsResource(audience, resource) {
  const list = Array.isArray(audience) ? audience : [audience];
  return list.some((a) => typeof a === "string" && a.replace(/\/+$/, "") === resource);
}
