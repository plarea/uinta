// Node module customization hook: resolves the Workers-only
// `cloudflare:workers` specifier (imported by
// @cloudflare/workers-oauth-provider) to a local stub so the OAuth
// tests can import the provider in plain Node. Registered at the top
// of tests/oauth.test.js via node:module's register(), before the
// provider is (dynamically) imported. No other test file is affected.

const stubUrl = new URL("./stubs/cloudflare-workers.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return { url: stubUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
