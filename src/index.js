// Toolbox application entry: the app itself (src/app.js), used
// directly by the local dev server and the test suite.
//
// The DEPLOYED Worker entry is src/worker.js (wrangler.toml `main`),
// which wraps this app with the OAuth 2.1 provider. The provider
// package imports `cloudflare:workers`, which only exists in the
// Workers runtime, so it is deliberately kept out of this module
// graph: everything importable in plain Node stays importable.

import { createApp } from "./app.js";
import { runDailyMaintenance } from "./core/observability.js";
import { configErrorResponse } from "./core/config.js";

export { createApp, registry } from "./app.js";
export { runDailyMaintenance } from "./core/observability.js";

export default {
  fetch(request, env, ctx) {
    // Same boot check as src/worker.js (issue #80): never serve with a
    // missing or invalid config var.
    const misconfigured = configErrorResponse(env);
    if (misconfigured) return misconfigured;
    const app = createApp({ db: env.DB, env, waitUntil: ctx?.waitUntil?.bind(ctx) ?? null });
    return app.handle(request);
  },
  // Daily Cron Trigger (wrangler.toml [triggers]): roll the previous
  // Denver day into core_usage_daily and prune the request log.
  async scheduled(event, env, ctx) {
    const job = runDailyMaintenance(env.DB);
    if (ctx?.waitUntil) ctx.waitUntil(job);
    else await job;
  },
};
