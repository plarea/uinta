// Bounded failed-auth logging and per-client throttling for the
// unauthenticated surfaces (issue #89, L15; also covers the public
// /invite endpoints, issue #65).
//
// Problem: every failed API auth wrote one core_request_log row, so an
// unauthenticated caller could grow the log and D1 write volume
// without limit, and /auth, /invite and /mcp had no per-client limit.
//
// Decision (docs/tenancy-and-auth.md, "Failed-auth logging and
// throttling"):
//   1. LOGGING (failed API auth that reaches the app: REST everywhere,
//      and /mcp in the app-only dev entry; the deployed entry's /mcp
//      failures are answered by the OAuth provider and were never
//      logged) is bounded in code, per isolate and per minute: at most
//      FAILED_AUTH_LOG_PER_CLIENT rows per client, then one "suppressed"
//      summary row, then nothing; and at most FAILED_AUTH_LOG_GLOBAL
//      rows in total across all clients (a flood from many addresses).
//   2. THROTTLING is two budgets per client per minute: failed API auth
//      (FAILED_AUTH_LIMIT, then 429 instead of 401) and requests to the
//      public /auth/* and /invite/* pages (PUBLIC_LIMIT, then 429). A
//      throttle never blocks a request that authenticates: it applies
//      only after a credential has already failed.
//   3. The counters live in isolate memory, so they are a backstop, not
//      a global limit: Workers run many isolates. The cross-isolate
//      mechanism is the Workers Rate Limiting binding. It is NOT
//      declared yet (an owner decision, see docs/infrastructure.md). When
//      `env.AUTH_RATE_LIMIT` is bound it adds a cross-isolate check
//      (keyed `fail:<client>`, `pub:<client>` and `reg:<client>`) on top of the in-memory
//      counters, which still apply, so it can only tighten the limits.
//
// "Client" is the Cloudflare-supplied connecting IP (IPv6 reduced to its
// /64 so one subscriber cannot rotate addresses), held in memory only:
// the request log has no IP column and never stores one. A request with
// no IP (local dev, tests) is never throttled or sampled.

import { readClientIp } from "./config.js";
import { HttpError, errorResponse, jsonResponse } from "./errors.js";
import { htmlPage, pageShell } from "./page-style.js";

export const WINDOW_MS = 60_000;
export const FAILED_AUTH_LOG_PER_CLIENT = 5;
export const FAILED_AUTH_LOG_GLOBAL = 120;
export const FAILED_AUTH_LIMIT = 30;
export const PUBLIC_LIMIT = 60;
const MAX_KEYS = 10_000;

// Fixed-window counters, cleared when the minute changes. A table that
// reaches MAX_KEYS stops admitting new keys (hit() returns null) so a
// flood of distinct clients cannot grow memory.
export class WindowCounter {
  constructor({ windowMs = WINDOW_MS, maxKeys = MAX_KEYS } = {}) {
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.bucket = -1;
    this.counts = new Map();
  }

  // Count one event for `key`; returns the count in the current window,
  // or null when the table is full and `key` is new.
  hit(key, now = Date.now()) {
    const bucket = Math.floor(now / this.windowMs);
    if (bucket !== this.bucket) {
      this.bucket = bucket;
      this.counts.clear();
    }
    const seen = this.counts.get(key);
    if (seen === undefined && this.counts.size >= this.maxKeys) return null;
    const next = (seen ?? 0) + 1;
    this.counts.set(key, next);
    return next;
  }
}

// The clock is injectable so tests can pin a minute and cross a window
// boundary deterministically (setThrottleClock(null) restores it).
let clock = () => Date.now();
export function setThrottleClock(fn) {
  clock = fn ?? (() => Date.now());
}

const failedByClient = new WindowCounter();
const logsByClient = new WindowCounter();
const logsGlobal = new WindowCounter({ maxKeys: 1 });
const publicByClient = new WindowCounter();
const registerByClient = new WindowCounter();
const throttledSummaries = new WindowCounter();

// Test hook: shrink the per-client tables (failed, public, register) so
// a test can fill them and check that a full table fails open. null
// restores the default.
export function setThrottleMaxKeys(n) {
  for (const c of [failedByClient, publicByClient, registerByClient]) c.maxKeys = n ?? MAX_KEYS;
}

// Test hook: the counters are module state shared by every request in
// the isolate, so tests that count rows reset them between cases.
export function resetThrottleState() {
  for (const c of [failedByClient, logsByClient, logsGlobal, publicByClient, registerByClient, throttledSummaries]) {
    c.bucket = -1;
    c.counts.clear();
  }
}

// The client key: the caller's IP from readClientIp (core/config.js, the
// one source for per-IP accounting, #69), IPv6 reduced to its /64, and an
// IPv4-mapped IPv6 address (::ffff:a.b.c.d, 0:0:0:0:0:ffff:a.b.c.d or
// ::ffff:hhhh:hhhh) keyed as the IPv4 it carries, so every textual form
// of one client shares a bucket. An address that does not parse keeps its
// raw text (deliberate: it still buckets by exactly what was sent).
export function clientKey(request, env) {
  const ip = readClientIp(request, env)?.trim();
  if (!ip) return null;
  if (!ip.includes(":")) return ip;
  const groups = ipv6Groups(ip);
  if (groups === null) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return groups.slice(0, 4).map((g) => g.toString(16)).join(":") + "::/64";
}

// Eight 16-bit groups of an IPv6 text form (with "::" compression, an
// optional dotted-IPv4 tail and an optional %zone), or null.
function ipv6Groups(ip) {
  let bare = ip.replace(/%.*$/, "");
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (dotted) {
    const o = dotted.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    bare = dotted[1] + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, tail, extra] = bare.split("::");
  if (extra !== undefined) return null;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : missing < 1) return null;
  const parts = tail === undefined ? left : [...left, ...Array(missing).fill("0"), ...right];
  if (parts.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return parts.map((g) => parseInt(g, 16));
}

// The throttle verdict for one key: over budget when the in-isolate
// count passes `limit`, or when the Workers Rate Limiting binding (if
// bound) says no. The in-isolate count always applies, so binding a
// limiter can only tighten the limit, never loosen it. Fails open on
// any binding error and on a full counter table: throttling must never
// take the service down.
async function overBudget(env, counter, prefix, client, limit) {
  const count = counter.hit(`${prefix}:${client}`, clock());
  let over = count !== null && count > limit;
  const binding = env?.AUTH_RATE_LIMIT;
  if (!over && binding && typeof binding.limit === "function") {
    try {
      const { success } = await binding.limit({ key: `${prefix}:${client}` });
      over = success === false;
    } catch (err) {
      console.error(`[throttle] rate limit binding failed: ${err?.message ?? err}`);
    }
  }
  return { over, count };
}

// A failed API authentication from this request. Returns:
//   { throttled: true }  answer 429; do not log (one summary row is
//                        written when the throttle first trips)
//   { throttled: false, log: null | "log" | "suppressed" | "throttled" }
//                        what to write: nothing, the row, or a summary.
// `logged: false` counts a failure on a path outside the API surface
// without writing a row. `credential: false` is for errors that are not a failed credential
// (a valid token with the wrong scope, a 500): they get the bounded
// log but are never counted toward the throttle, and keep their own
// status and challenge headers.
export async function noteFailedAuth(env, request, { credential = true, logged = true } = {}) {
  const client = clientKey(request, env);
  // `logged: false` is for a path outside the API surface: the failure is
  // still counted (it costs the same token lookup), but writes no row.
  const admit = (kind) => (logged ? admitLog(client, kind) : null);
  if (!credential) return { throttled: false, log: !logged ? null : client === null ? "log" : admitLog(client) };
  if (client === null) {
    // No IP: not behind Cloudflare (local dev, tests; in production the
    // header is always set and cannot be removed by the caller). Nothing
    // to count by, so nothing is throttled or sampled.
    return { throttled: false, log: logged ? "log" : null };
  }
  const { over } = await overBudget(env, failedByClient, "fail", client, FAILED_AUTH_LIMIT);
  if (over) {
    // One summary row per client per window, whichever of the in-isolate
    // count or the bound limiter tripped first.
    // (Only when a row can be written: a throttle that trips on a path
    // with no logging must not use up the slot for the API surface.)
    const first = logged && throttledSummaries.hit(client, clock()) === 1;
    return { throttled: true, log: first ? admit("throttled") : null };
  }
  return { throttled: false, log: admit(null) };
}

// The public paths under the per-client request budget: the endpoints
// that take or check a token, plus the invite pages. Not /auth/logout
// (it guesses nothing, and a stale cookie must always be clearable).
const BUDGETED_AUTH_PATHS = new Set(["/auth/magic-link", "/auth/verify"]);
export function isBudgetedPublicPath(pathname) {
  return BUDGETED_AUTH_PATHS.has(pathname) || pathname.startsWith("/invite/");
}

// Whether a failed credential counts toward the throttle: a tb_ token,
// or any bearer that is not shaped like a token the
// OAuth provider issued (userId:grantId:secret). Only a provider-shaped
// token that is expired or revoked is NOT counted: its 401 is what makes
// a client refresh, and hosted connectors share egress IPs. Any other
// string ("Bearer x") is not a refreshable credential, so it cannot be
// used to opt out of the throttle. A request with NO Authorization header
// is not counted either: it guesses nothing, and the /tools page makes
// exactly such a request on every anonymous load (a 401 it relies on to
// show the sign-in prompt). Those failures are still log-bounded.
const PROVIDER_TOKEN_SHAPE = /^[^:\s]+:[^:\s]+:[^:\s]+$/;
export function isThrottleableCredential(authorization) {
  if (!authorization) return false;
  const m = /^Bearer\s+(\S+)/i.exec(authorization);
  return m === null || m[1].startsWith("tb_") || !PROVIDER_TOKEN_SHAPE.test(m[1]);
}

// Whether a public /auth/* or /invite/* request is over its budget.
export async function publicOverBudget(env, request) {
  const client = clientKey(request, env);
  if (client === null) return false;
  return (await overBudget(env, publicByClient, "pub", client, PUBLIC_LIMIT)).over;
}

// Whether a /oauth/register request is over its own budget (not shared
// with the sign-in and invite pages).
async function registerOverBudget(env, request) {
  const client = clientKey(request, env);
  if (client === null) return false;
  return (await overBudget(env, registerByClient, "reg", client, PUBLIC_LIMIT)).over;
}

// Log admission: per-client budget first, then the global budget.
function admitLog(client, summary = null) {
  const used = logsByClient.hit(client, clock());
  let kind;
  if (summary) kind = summary;
  else if (used === null) kind = null;
  else if (used <= FAILED_AUTH_LOG_PER_CLIENT) kind = "log";
  else if (used === FAILED_AUTH_LOG_PER_CLIENT + 1) kind = "suppressed";
  else kind = null;
  if (kind === null) return null;
  const global = logsGlobal.hit("all", clock());
  if (global === null || global > FAILED_AUTH_LOG_GLOBAL) return null;
  return kind;
}

export function rateLimitedError() {
  return new HttpError(429, "rate_limited", "too many requests from this client; try again in a minute");
}

// The browser-facing budgeted pages (the emailed sign-in link and the
// invite landing/accept forms) answer an over-budget visitor with a page,
// not a raw JSON error. Everything else (e.g. POST /auth/magic-link, which
// script calls) and any request that asks for JSON keeps the JSON 429.
export function wantsRateLimitedPage(request) {
  const { pathname } = new URL(request.url);
  if (pathname !== "/auth/verify" && !pathname.startsWith("/invite/")) return false;
  const accept = request.headers.get("accept") ?? "";
  const type = request.headers.get("content-type") ?? "";
  return !accept.includes("application/json") && !type.includes("application/json");
}

export function rateLimitedPage() {
  const res = htmlPage(429, pageShell({
    title: "Toolbox",
    content: `
<h1>Too many requests</h1>
<p>There have been too many requests from your network in the last minute.
Wait a minute, then reload this page or open your link again.</p>`,
  }));
  res.headers.set("retry-after", "60");
  res.headers.set("cache-control", "no-store");
  res.headers.set("referrer-policy", "no-referrer");
  return res;
}

// The 429 the deployed-entry guard answers (outside the app, so there is
// no dispatch request id): the standard error body with a fresh
// request_id the client can quote. No request-log row is written for it,
// by design (logging every throttled probe would grow the log).
export function rateLimitedResponse() {
  const err = rateLimitedError();
  const res = jsonResponse(err.status, {
    error: { code: err.code, message: err.message, request_id: crypto.randomUUID() },
  });
  res.headers.set("retry-after", "60");
  return res;
}

// The deployed entry (src/worker.js): the OAuth provider authenticates
// /mcp itself, so a bad bearer never reaches the app's authFailure.
//   - A 401 for a credential that cannot be refreshed (a tb_ token or any
//     bearer not shaped like a provider token; the provider checks tb_
//     bearers against D1) counts toward the same per-client failed-auth
//     budget as REST, and is answered 429 once it is over.
//   - A 401 for a provider-shaped token (userId:grantId:secret), or for no
//     Authorization header, is NOT counted or rewritten: it costs KV reads
//     only, and a 429 instead of the provider's 401 + WWW-Authenticate
//     challenge would stop a client with an expired token from
//     refreshing, and hosted MCP connectors share egress IPs, so one bad
//     client could do that to the others.
//   A per-client cap on the rest of /mcp belongs in a Cloudflare WAF
//   rate-limiting rule (docs/infrastructure.md).
// The one open, unauthenticated provider endpoint that writes
// (/oauth/register, to KV) gets its own per-client budget (the "reg"
// counter, same size as the public one) before the provider runs, so a
// registration flood from an IP cannot lock that IP out of sign-in. /oauth/token is deliberately NOT budgeted: hosted
// connectors refresh tokens from shared egress IPs, and a 429 in the
// app's error shape is not an RFC 6749 token error.
const PROVIDER_BUDGETED = new Set(["/oauth/register"]);
// The provider's own rule for apiRoute "/mcp" (workers-oauth-provider
// matchApiRoute): the path itself or anything under it. So "/mcp/" and
// "/mcp/x" reach the provider (and its D1 lookup) too and must be
// counted; "/mcpx" does not match.
const isMcpPath = (path) => path === "/mcp" || path.startsWith("/mcp/");
export async function guardProvider(env, request, run) {
  const path = new URL(request.url).pathname;
  if (PROVIDER_BUDGETED.has(path) && await registerOverBudget(env, request)) return rateLimitedResponse();
  if (!isMcpPath(path) || !isThrottleableCredential(request.headers.get("authorization"))) return run();
  const res = await run();
  if (res.status !== 401) return res;
  const client = clientKey(request, env);
  if (client === null) return res;
  const { over } = await overBudget(env, failedByClient, "fail", client, FAILED_AUTH_LIMIT);
  return over ? rateLimitedResponse() : res;
}

export const SUMMARY_MESSAGES = {
  suppressed: "further failed requests from this client are not logged this minute",
  throttled: "this client exceeded the failed-auth limit and is being answered 429",
};
