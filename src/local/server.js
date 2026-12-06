// Local dev server: serves the same app over node:http using the local
// SQLite-backed D1 adapter. Run `npm run seed` first, then `npm run dev`.

import { createServer } from "node:http";
import { createLocalDb, applyMigrations } from "./d1-adapter.js";
import { createApp } from "../index.js";
import { resolveDevHost } from "./dev-host.js";

const dbPath = process.env.TOOLBOX_DB ?? "./toolbox-dev.db";
const db = createLocalDb(dbPath);
// Pending migrations apply on every start (tracked in _migrations), so
// an existing dev DB picks up new migrations instead of silently
// keeping its old schema (#92).
await applyMigrations(db, new URL("../../migrations", import.meta.url).pathname);

const port = Number(process.env.PORT ?? 8787);
// Loopback only by default: the seeded dev tokens must not be reachable
// from the LAN. Set TOOLBOX_HOST=0.0.0.0 to opt in (issue #69).
const host = resolveDevHost(process.env);
// Default APP_BASE_URL to this server's own origin (like server-full.js)
// so sign-in links point here, and are printed to the console when no
// EMAIL binding exists (only local origins may log links; issue #79).
const app = createApp({ db, env: { APP_BASE_URL: `http://localhost:${port}`, ...process.env } });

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
  const response = await app.handle(request);
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(await response.text());
}).listen(port, host, () => console.log(`toolbox dev server on http://localhost:${port} (bound to ${host}, db: ${dbPath})`));
