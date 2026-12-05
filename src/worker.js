// Toolbox DEPLOYED Worker entry (wrangler.toml `main`): the OAuth 2.1
// provider wrapping the app — see src/oauth.js for the topology and
// src/app.js for the application. Kept separate from src/index.js
// because the provider package imports `cloudflare:workers`, which
// exists only in the Workers runtime; the app entry must stay
// importable in plain Node for local dev and tests.
//
// The default export wraps the provider so the Worker also carries
// the daily `scheduled` handler (Cron Trigger in wrangler.toml): fetch
// delegates to the provider for this deployment (providerForEnv — the
// provider's canonical resource is the deployment's own origin, so it
// is resolved from env per request, never a module-level singleton);
// the cron runs the observability maintenance job (usage rollup + log
// prune, src/core/observability.js).
//
// Two cross-cutting concerns are hooked in at this entry (issues #46
// and #74 — the sanctioned crossing for both): page assets under
// /assets/ are answered before the provider (core/page-assets.js),
// and EVERY response — the provider's own included — leaves through
// the security-header wrapper (core/security-headers.js).

export { createApp, registry } from "./app.js";
import { providerForEnv } from "./oauth.js";
import { runDailyMaintenance } from "./core/observability.js";
import { handlePageAsset } from "./core/page-assets.js";
import { withSecurityHeaders } from "./core/security-headers.js";
import { configErrorResponse } from "./core/config.js";
import { guardProvider } from "./core/throttle.js";

export default {
  async fetch(request, env, ctx) {
    // Boot check (issue #80): a missing or invalid config var (e.g.
    // APP_BASE_URL) answers 500 on EVERY request, /health and page
    // assets included, with a log line naming the variable. Checked
    // before providerForEnv, which derives the OAuth resource from it.
    const misconfigured = configErrorResponse(env);
    if (misconfigured) return withSecurityHeaders(request, misconfigured);
    // Per-client budget around the provider (#89): the open
    // /oauth/register endpoint, and /mcp 401s for credentials that cannot
    // be refreshed (tb_ or non-provider-shaped bearers). Provider-shaped
    // /mcp 401s and /oauth/token are deliberately not budgeted (see
    // guardProvider in core/throttle.js).
    const response = handlePageAsset(request)
      ?? await guardProvider(env, request, () => providerForEnv(env).fetch(request, env, ctx));
    return withSecurityHeaders(request, response);
  },
  async scheduled(event, env, ctx) {
    const job = runDailyMaintenance(env.DB);
    if (ctx?.waitUntil) ctx.waitUntil(job);
    else await job;
  },
};
