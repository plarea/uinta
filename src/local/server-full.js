// Local FULL-ENTRY server: serves the DEPLOYED entry (src/worker.js —
// the OAuth 2.1 provider fronting the app) over node:http, with the
// local SQLite-backed D1 adapter and an in-memory OAUTH_KV stub.
//
// Why this exists: src/local/server.js serves the app directly
// (src/index.js), bypassing the OAuth provider entirely — so a local
// smoke run through it cannot catch provider-path failures. It missed
// exactly one: the staging smoke failure of Deploy 47430010112, where
// /mcp 401'd on the hosted staging Worker (token audiences pinned to
// the production origin) while every local check was green. Before
// merging auth- or pipeline-touching changes, run the smoke suite
// against THIS server (see the header of scripts/smoke.mjs).
//
// The provider package imports `cloudflare:workers`, which only
// exists in the Workers runtime; the tests' module hook stubs it (the
// same stub tests/oauth.test.js uses). OAUTH_KV is in-memory, so
// OAuth grants do not survive a restart — fine for smoke runs, which
// authenticate with magic links and tb_ tokens.
//
// Usage (fresh DB so staging settings apply; migrations themselves
// now apply on every start, #92):
//   rm -f /tmp/toolbox-full.db
//   TOOLBOX_DB=/tmp/toolbox-full.db TEST_OUTBOX=1 PORT=8791 npm run dev:full
//   sqlite3 /tmp/toolbox-full.db < scripts/staging-settings.sql  (signups are
//     closed on a fresh DB; staging opens them the same way, #47)
//   SMOKE_BASE_URL=http://localhost:8791 npm run smoke

import { register } from "node:module";
import { resolveDevHost } from "./dev-host.js";
register("../../tests/cloudflare-workers-hook.mjs", import.meta.url);

// CIMD support is gated on this compatibility flag in the Workers
// runtime; the library reads it off the global. Mirror it here.
// @ts-expect-error — issue #63: the Workers runtime injects this global; the local full server mirrors it deliberately.
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };

const { createServer } = await import("node:http");
const { createLocalDb, applyMigrations } = await import("./d1-adapter.js");
const { createMemoryKv } = await import("./kv-stub.js");
const worker = (await import("../worker.js")).default;

const port = Number(process.env.PORT ?? 8788);
// Loopback only by default; TOOLBOX_HOST=0.0.0.0 opts in (issue #69).
const host = resolveDevHost(process.env);
const dbPath = process.env.TOOLBOX_DB ?? "./toolbox-full-dev.db";
const db = createLocalDb(dbPath);
// Pending migrations apply on every start (tracked in _migrations),
// same as server.js (#92).
await applyMigrations(db, new URL("../../migrations", import.meta.url).pathname);

const env = {
  ...process.env,
  DB: db,
  OAUTH_KV: createMemoryKv(),
  APP_BASE_URL: process.env.APP_BASE_URL ?? `http://localhost:${port}`,
};
const ctx = { waitUntil() {}, passThroughOnException() {} };

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const request = new Request(`http://localhost:${port}${req.url}`, {
    method: req.method,
    // @ts-expect-error — issue #63: Node's IncomingHttpHeaders bridged to the Workers HeadersInit shape on purpose in the local dev server.
    headers: req.headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
  });
  try {
    const response = await worker.fetch(request, env, ctx);
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(await response.text());
  } catch (err) {
    console.error(err);
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("internal error");
  }
}).listen(port, host, () => console.log(
  `toolbox FULL-ENTRY dev server on http://localhost:${port} (bound to ${host}, db: ${dbPath}, APP_BASE_URL: ${env.APP_BASE_URL})`,
));
