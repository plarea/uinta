// Service configuration (issue #80): the ONE module that lists every
// config value Toolbox reads from its Worker environment, and the one
// place each is validated and normalized.
//
// Every var the service reads:
//
//   APP_BASE_URL            required  This deployment's own origin, a bare
//                                     https origin (http only for loopback
//                                     dev hosts). Absolute links in email
//                                     and the OAuth resource are built
//                                     from it. There is NO fallback: a
//                                     deployment that forgets it fails at
//                                     boot instead of binding OAuth tokens
//                                     to, and emailing links for, another
//                                     deployment's origin.
//   ADMIN_EMAIL             optional  The owner's email (a Worker secret).
//                                     A matching account is promoted to
//                                     admin at sign-in. Trimmed and
//                                     lowercased; unset or empty = none.
//   AUTH_SENDER_EMAIL       optional  From address for sign-in and invite
//                                     mail. Default auth@txe.app.
//   USDA_API_KEY            optional  Enables USDA FoodData Central in
//                                     search_food (a Worker secret).
//   TEST_OUTBOX             optional  "1" enables the staging test outbox
//                                     (issue #23), and only on a staging or
//                                     loopback APP_BASE_URL (issue #55).
//                                     Anything else is off.
//   ALLOW_LOG_SIGNIN_LINKS  optional  "1" lets sign-in and invite links be
//                                     logged when there is no EMAIL binding
//                                     on a non-local origin (issue #79).
//                                     Anything else is off.
//   TRUST_X_FORWARDED_FOR   optional  "1" makes per-IP limits read
//                                     x-forwarded-for instead of
//                                     cf-connecting-ip, and only on a
//                                     loopback APP_BASE_URL (issue #69).
//                                     Anything else is off.
//
// Bindings (DB, EMAIL, OAUTH_KV, OAUTH_PROVIDER) are not config: they
// stay raw on `env` and are used at their binding seams. Config only
// records whether the EMAIL binding is present (emailConfigured).
//
// Errors name the variable and never echo its value (a misconfigured
// var can hold a secret, and boot errors go to Workers Logs).
//
// parseConfig(env) validates everything and returns a frozen object;
// it throws a ConfigError on a missing or invalid value. The Worker
// entries call it before serving anything (configErrorResponse), and
// createApp() calls it on construction. The per-var readers below are
// what parseConfig is built from; deeper helpers that only hold `env`
// (mail senders, admin promotion, the OAuth resource) call the same
// readers, so a value is interpreted identically everywhere.

export class ConfigError extends Error {
  /** @param {string} variable @param {string} problem */
  constructor(variable, problem) {
    super(`${variable} ${problem}`);
    this.name = "ConfigError";
    this.variable = variable;
  }
}

// ---------- origins ----------

// The production and staging origins. Neither is a default for
// anything: they classify a configured APP_BASE_URL.
export const PRODUCTION_ORIGIN = "https://toolbox.txe.app";
export const STAGING_ORIGIN = "https://staging.toolbox.txe.app";
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Parse a configured origin, accepting only a bare http(s) origin.
// Credentials in the URL, or anything beyond a bare origin (path other
// than "/", query, fragment), is not a deliberate origin config;
// refuse (null) rather than guess.
export function parseBareOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url;
}

// Staging, or a loopback dev host: the origins where the test outbox
// may be enabled (issue #55). Anything else, in particular the
// production origin or an unset value, is production-like.
export function isNonProductionOrigin(value) {
  const url = parseBareOrigin(value);
  if (!url) return false;
  if (url.origin === STAGING_ORIGIN) return true;
  return LOCAL_HOSTNAMES.has(url.hostname);
}

// Loopback-only check (issue #79): true for a bare localhost,
// 127.0.0.1, [::1] or *.localhost origin. Unlike isNonProductionOrigin
// it never matches staging, which has Workers Logs on like production.
export function isLocalOrigin(value) {
  const url = parseBareOrigin(value);
  if (!url) return false;
  return LOCAL_HOSTNAMES.has(url.hostname) || url.hostname.endsWith(".localhost");
}

// ---------- per-var readers ----------

// Same shape as magic-links.js EMAIL_RE (kept local to avoid an import
// cycle: magic-links.js reads its config from here).
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function optionalString(env, name) {
  const value = env?.[name];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ConfigError(name, "must be a string");
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// APP_BASE_URL: required, a bare http(s) origin, normalized to
// `scheme://host[:port]` with no trailing slash. Trailing slashes are
// tolerated (and dropped); a path, query, fragment or credentials are
// not. Plain http is accepted only for loopback dev hosts.
export function readAppBaseUrl(env) {
  const raw = optionalString(env, "APP_BASE_URL");
  if (raw === null) {
    throw new ConfigError("APP_BASE_URL", "is required (this deployment's own origin, e.g. https://toolbox.txe.app)");
  }
  const url = parseBareOrigin(raw.replace(/\/+$/, ""));
  if (!url) {
    throw new ConfigError("APP_BASE_URL", "must be a bare http(s) origin (scheme and host only: no path, query, fragment or credentials)");
  }
  if (url.protocol !== "https:" && !isLocalOrigin(url.origin)) {
    throw new ConfigError("APP_BASE_URL", "must use https (plain http is accepted only for localhost)");
  }
  return url.origin;
}

// ADMIN_EMAIL: optional; trimmed and lowercased. A set value that is
// not an email address is a misconfiguration, not "no admin".
export function readAdminEmail(env) {
  const value = optionalString(env, "ADMIN_EMAIL");
  if (value === null) return null;
  if (!EMAIL_SHAPE.test(value)) throw new ConfigError("ADMIN_EMAIL", "must be an email address");
  return value.toLowerCase();
}

// AUTH_SENDER_EMAIL: optional From address for auth mail.
export const DEFAULT_AUTH_SENDER_EMAIL = "auth@txe.app";
export function readAuthSenderEmail(env) {
  const value = optionalString(env, "AUTH_SENDER_EMAIL");
  if (value === null) return DEFAULT_AUTH_SENDER_EMAIL;
  if (!EMAIL_SHAPE.test(value)) throw new ConfigError("AUTH_SENDER_EMAIL", "must be an email address");
  return value;
}

// USDA_API_KEY: optional; null when unset or blank.
export function readUsdaApiKey(env) {
  return optionalString(env, "USDA_API_KEY");
}

// TEST_OUTBOX: the issue #55 runtime guard. On only for exactly "1"
// AND an explicitly non-production APP_BASE_URL (staging or loopback),
// so a dashboard var or `wrangler secret put` on production cannot
// turn it on. Fails closed (false, never a throw) on any other value.
export function readTestOutbox(env) {
  return env?.TEST_OUTBOX === "1" && isNonProductionOrigin(env?.APP_BASE_URL);
}

// ALLOW_LOG_SIGNIN_LINKS, combined with the origin (issue #79): links
// may be written to the console when the EMAIL binding is missing
// only for a local APP_BASE_URL, or with the explicit "1" opt-in.
// Fails closed on any other value.
export function readMayLogSignInLinks(env) {
  return env?.ALLOW_LOG_SIGNIN_LINKS === "1" || isLocalOrigin(env?.APP_BASE_URL);
}

// The caller's IP for per-IP accounting (issue #69). On Cloudflare
// `cf-connecting-ip` is always present and set by the edge, so it is
// the only source in a deployed Worker: `x-forwarded-for` is a client
// header there and trivially spoofable, which would let a caller dodge
// a per-IP limit by rotating the value. With TRUST_X_FORWARDED_FOR=1
// AND a local APP_BASE_URL (a local reverse proxy in front of the dev
// server) the roles flip: the proxy sets `x-forwarded-for`, and a
// client-sent `cf-connecting-ip` is just another spoofable header, so
// only `x-forwarded-for` is read (its last entry). A request with no usable IP is null:
// per-IP limits skip it.
export function readClientIp(request, env) {
  if (env?.TRUST_X_FORWARDED_FOR === "1" && isLocalOrigin(env?.APP_BASE_URL)) {
    // One trusted proxy hop: proxies append to x-forwarded-for, so the
    // LAST entry is the address that proxy saw; earlier entries are
    // whatever the client sent.
    return request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || null;
  }
  return request.headers.get("cf-connecting-ip") || null;
}

// Whether the EMAIL send_email binding is present (the same test the
// senders use before calling it).
export function readEmailConfigured(env) {
  return Boolean(env?.EMAIL && typeof env.EMAIL.send === "function");
}

// ---------- the parsed config ----------

/**
 * @typedef {Readonly<{
 *   appBaseUrl: string,
 *   adminEmail: string | null,
 *   authSenderEmail: string,
 *   usdaApiKey: string | null,
 *   testOutbox: boolean,
 *   mayLogSignInLinks: boolean,
 *   emailConfigured: boolean,
 * }>} Config
 */

/** @returns {Config} */
export function parseConfig(env) {
  return Object.freeze({
    appBaseUrl: readAppBaseUrl(env),
    adminEmail: readAdminEmail(env),
    authSenderEmail: readAuthSenderEmail(env),
    usdaApiKey: readUsdaApiKey(env),
    testOutbox: readTestOutbox(env),
    mayLogSignInLinks: readMayLogSignInLinks(env),
    emailConfigured: readEmailConfigured(env),
  });
}

// Boot check for the Worker entries: null when the config parses,
// otherwise a 500 for EVERY request (health check included, so the
// deploy pipeline's health check fails a misconfigured lane) and an
// error log line naming the variable. The response body is generic;
// the variable name is in the log only. Never serve with a wrong origin.
export function configErrorResponse(env) {
  try {
    parseConfig(env);
    return null;
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[config] invalid configuration, refusing to serve: ${err.message}`);
    return new Response(
      JSON.stringify({ error: { code: "misconfigured", message: "this deployment is misconfigured" } }),
      { status: 500, headers: { "content-type": "application/json" } },
    );
  }
}
