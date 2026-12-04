// Toolbox DEPLOYED Worker entry (wrangler.toml `main`): the OAuth 2.1
// provider wrapping the app — see src/oauth.js for the topology and
// src/app.js for the application. Kept separate from src/index.js
// because the provider package imports `cloudflare:workers`, which
// exists only in the Workers runtime; the app entry must stay
// importable in plain Node for local dev and tests.
//
// The default export wraps the provider instance so the Worker also
// carries the daily `scheduled` handler (Cron Trigger in
// wrangler.toml): fetch delegates to the provider unchanged; the cron
// runs the observability maintenance job (usage rollup + log prune,
// src/core/observability.js).

export { createApp, registry } from "./app.js";
import provider from "./oauth.js";
import { runDailyMaintenance } from "./core/observability.js";

export default {
  fetch(request, env, ctx) {
    return provider.fetch(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    const job = runDailyMaintenance(env.DB);
    if (ctx?.waitUntil) ctx.waitUntil(job);
    else await job;
  },
};
