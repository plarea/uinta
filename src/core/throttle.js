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
//   1. LOGGING (the app-only entry's failed API auth; the deployed
//      entry's /mcp failures are answered by the OAuth provider and
//      were never logged) is bounded in code, per isolate and per minute: at most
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
//      mechanism is the Workers Rate Limiting binding. When
//      `env.AUTH_RATE_LIMIT` is bound the throttle decision comes from
//      it (keyed `fail:<client>` / `pub:<client>`) in addition to the
//      in-memory counters, which still apply. The binding is declared in
//      wrangler config (owner review), see docs/infrastructure.md.
//
// "Client" is the Cloudflare-supplied connecting IP (IPv6 reduced to its
// /64 so one subscriber cannot rotate addresses), held in memory only:
// the request log has no IP column and never stores one. A request with
// no IP (local dev, tests) is never throttled or sampled.

import { HttpError, errorResponse } from "./errors.js";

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
const throttledSummaries = new WindowCounter();

// Test hook: the counters are module state shared by every request in
// the isolate, so tests that count rows reset them between cases.
export function resetThrottleState() {
  for (const c of [failedByClient, logsByClient, logsGlobal, publicByClient, throttledSummaries]) {
    c.bucket = -1;
    c.counts.clear();
  }
}

// The client key: the connecting IP, IPv6 reduced to its /64.
export function clientKey(request) {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  if (!ip) return null;
  if (!ip.includes(":")) return ip;
  return ipv6Prefix64(ip) ?? ip;
}

function ipv6Prefix64(ip) {
  const bare = ip.replace(/%.*$/, "");
  const [head, tail, extra] = bare.split("::");
  if (extra !== undefined) return null;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? left.length !== 8 : missing < 1) return null;
  const groups = tail === undefined ? left : [...left, ...Array(missing).fill("0"), ...right];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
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
// `logging: false` counts the failure without spending log budget (the
// deployed entry, where the provider's failures were never logged).
export async function noteFailedAuth(env, request, { logging = true } = {}) {
  const client = clientKey(request);
  if (client === null) {
    // No IP: not behind Cloudflare (local dev, tests; in production the
    // header is always set and cannot be removed by the caller). Nothing
    // to count by, so nothing is throttled or sampled.
    return { throttled: false, log: "log" };
  }
  const { over } = await overBudget(env, failedByClient, "fail", client, FAILED_AUTH_LIMIT);
  if (over) {
    // One summary row per client per window, whichever of the in-isolate
    // count or the bound limiter tripped first.
    const first = throttledSummaries.hit(client, clock()) === 1;
    return { throttled: true, log: first && logging ? admitLog(client, "throttled") : null };
  }
  return { throttled: false, log: logging ? admitLog(client) : null };
}

// Whether a public /auth/* or /invite/* request is over its budget.
export async function publicOverBudget(env, request) {
  const client = clientKey(request);
  if (client === null) return false;
  return (await overBudget(env, publicByClient, "pub", client, PUBLIC_LIMIT)).over;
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

export function rateLimitedResponse() {
  const res = errorResponse(rateLimitedError());
  res.headers.set("retry-after", "60");
  return res;
}

// The deployed entry (src/worker.js): the OAuth provider authenticates
// /mcp itself, so a bad bearer never reaches the app's authFailure.
// Count the provider's own 401s on /mcp against the failed-auth budget
// (a request that authenticates is never touched), and give the open
// unauthenticated provider endpoints (/oauth/register writes to KV,
// /oauth/token) the public per-client budget before the provider runs.
const PROVIDER_BUDGETED = new Set(["/oauth/register", "/oauth/token"]);
export async function guardProvider(env, request, run) {
  const path = new URL(request.url).pathname;
  if (PROVIDER_BUDGETED.has(path) && await publicOverBudget(env, request)) return rateLimitedResponse();
  const response = await run();
  if (path === "/mcp" && response.status === 401) {
    const verdict = await noteFailedAuth(env, request, { logging: false });
    if (verdict.throttled) return rateLimitedResponse();
  }
  return response;
}

export const SUMMARY_MESSAGES = {
  suppressed: "further failed requests from this client are not logged this minute",
  throttled: "this client exceeded the failed-auth limit and is being answered 429",
};
