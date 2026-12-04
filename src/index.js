// Toolbox application entry: the app itself (src/app.js), used
// directly by the local dev server and the test suite.
//
// The DEPLOYED Worker entry is src/worker.js (wrangler.toml `main`),
// which wraps this app with the OAuth 2.1 provider. The provider
// package imports `cloudflare:workers`, which only exists in the
// Workers runtime, so it is deliberately kept out of this module
// graph: everything importable in plain Node stays importable.

import { createApp } from "./app.js";

export { createApp, registry } from "./app.js";

export default {
  fetch(request, env) {
    const app = createApp({ db: env.DB, env });
    return app.handle(request);
  },
};
