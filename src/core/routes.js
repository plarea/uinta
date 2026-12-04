// Declarative routing: every route of the app is one entry in a table
// that STATES its auth class. No auth decision depends on where a
// branch sits (issue #56): a request is matched to a route, and the
// route's declared class decides which credentials may reach it.
//
// Auth classes (the single definition; app.js enforces exactly this):
//
//   public   no credential. The handler may still look at a session to
//            render (page shells) or carry its own secret (invite and
//            magic-link tokens), but nothing here authenticates a user.
//   session  the browser session cookie ONLY. Non-GET requests also need
//            the X-Toolbox-Page header (CSRF guard, core/sessions.js).
//            Bearer and OAuth credentials are refused outright.
//   data     a tb_ API token, or an OAuth access token whose scope
//            includes `toolbox` and whose audience is this deployment.
//            The assistant-facing data plane: /mcp, module REST routes,
//            the read endpoints. No session cookie.
//   admin    session + is_admin. Never any bearer/OAuth credential.
//
// A route's `auth` is one class or a list of classes it accepts
// ("session" and "data" together for the read endpoints the pages and
// assistants both call). Listing classes only ever ADDS credential
// kinds a route accepts; it is never implied by position.

export const AUTH_CLASSES = Object.freeze(["public", "session", "data", "admin"]);

// Which credential kinds each class accepts. Informational: the pinned
// tests assert this table, and app.js's authenticator implements it.
export const ACCEPTS = Object.freeze({
  public: [],
  session: ["session"],
  data: ["tb_token", "oauth_token"],
  admin: ["session"],
});

// "/api/v1/tokens/:id"  -> exact path, one capture per :param
// "/api/v1/admin/*"     -> the base path itself and everything under it
export function compilePath(path) {
  if (path.endsWith("/*")) {
    const base = path.slice(0, -2).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${base}(?:/.*)?$`);
  }
  const source = path.split("/").map((seg) => (
    seg.startsWith(":") ? "([^/]+)" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  )).join("/");
  return new RegExp(`^${source}$`);
}

// Validate and compile a list of route definitions:
//   { method: "GET" | "POST" | ... | "*", path | pattern, auth, handler }
// `pattern` is for module routes, which arrive as RegExps.
export function defineRoutes(defs) {
  return defs.map((def) => {
    const auth = Array.isArray(def.auth) ? [...def.auth] : [def.auth];
    if (auth.length === 0 || !auth.every((a) => AUTH_CLASSES.includes(a))) {
      throw new Error(`route ${def.method} ${def.path ?? def.pattern}: auth must be one or more of ${AUTH_CLASSES.join(", ")}`);
    }
    if (auth.includes("public") && auth.length > 1) {
      throw new Error(`route ${def.method} ${def.path ?? def.pattern}: public cannot be combined with other classes`);
    }
    if (auth.includes("admin") && auth.length > 1) {
      throw new Error(`route ${def.method} ${def.path ?? def.pattern}: admin cannot be combined with other classes`);
    }
    if (typeof def.handler !== "function") {
      throw new Error(`route ${def.method} ${def.path ?? def.pattern}: handler is required`);
    }
    return {
      method: def.method,
      path: def.path ?? def.pattern.source,
      pattern: def.pattern ?? compilePath(def.path),
      auth,
      module: def.module ?? null,
      handler: def.handler,
    };
  });
}

// All routes that claim (method, pathname). More than one claim is a
// table bug (and tested for): with exactly one claimant the result can
// never depend on the table's order.
export function matchRoutes(routes, method, pathname) {
  const hits = [];
  for (const route of routes) {
    if (route.method !== "*" && route.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (match) hits.push({ route, match });
  }
  return hits;
}

export function matchRoute(routes, method, pathname) {
  return matchRoutes(routes, method, pathname)[0] ?? null;
}

// The table without handlers, for tests and docs.
export function describeRoutes(routes) {
  return routes.map((r) => ({ method: r.method, path: r.path, auth: [...r.auth] }));
}
