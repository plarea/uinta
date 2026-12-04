// Minimal stand-in for the `cloudflare:workers` module, which exists
// only in the Workers runtime. @cloudflare/workers-oauth-provider
// imports { WorkerEntrypoint } from it; the provider's fetch(request,
// env, ctx) works without the runtime, so the class only needs the
// constructor shape. Wired in by tests/cloudflare-workers-hook.mjs.
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
