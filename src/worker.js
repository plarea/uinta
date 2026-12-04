// Toolbox DEPLOYED Worker entry (wrangler.toml `main`): the OAuth 2.1
// provider wrapping the app — see src/oauth.js for the topology and
// src/app.js for the application. Kept separate from src/index.js
// because the provider package imports `cloudflare:workers`, which
// exists only in the Workers runtime; the app entry must stay
// importable in plain Node for local dev and tests.

export { createApp, registry } from "./app.js";
import provider from "./oauth.js";

export default provider;
