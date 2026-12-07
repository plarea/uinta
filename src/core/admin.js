// Admin REST endpoints (/api/v1/admin/*): the owner's observability
// surface — and the surface Pip uses to debug the service over REST
// with Tyler's token. Admin endpoints are NEVER MCP tools.
//
// Auth: an authenticated ADMIN account (bearer or session, resolved by
// app.js authenticateAny). Non-admin authenticated users get 404, not
// 403 — the admin surface does not confirm its own existence (house
// style, same as cross-tenant 404s).

import { badRequest, jsonResponse, notFound } from "./errors.js";
import {
  getOverview, getRecentErrors, getSettings, getUsage, getAdminUsers,
  isAdmin, parseSettings, updateSettings,
} from "./observability.js";
import { handleAdminInvitesApi } from "./invites.js";
import { emailDeliveryConfigured } from "./magic-links.js";
import { handleAdminFlagsApi } from "./flags.js";
import { handleAdminFeedbackApi } from "./feedback.js";

export function requireAdmin(user) {
  if (!isAdmin(user)) throw notFound("not_found", "not found");
}

function intParam(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export async function handleAdminApi(db, env, request, url, user, readJson) {
  requireAdmin(user);

  // Invites (issue #15, core/invites.js): batch create/resend, list,
  // revoke, resend. env is needed for the invite email + link base URL.
  if (url.pathname === "/api/v1/admin/invites" || url.pathname.startsWith("/api/v1/admin/invites/")) {
    return handleAdminInvitesApi(db, env, request, url, user, readJson);
  }

  // Feature flags + groups (issue #22, core/flags.js): flag CRUD,
  // targets, groups and membership. Owner-only like everything here.
  if (url.pathname === "/api/v1/admin/flags" || url.pathname.startsWith("/api/v1/admin/flags/")
    || url.pathname === "/api/v1/admin/groups" || url.pathname.startsWith("/api/v1/admin/groups/")) {
    return handleAdminFlagsApi(db, env, request, url, user, readJson);
  }

  // In-product feedback (issue #17, core/feedback.js): the owner's
  // read path for submissions. Readable regardless of the `feedback`
  // flag — the flag gates submissions, never the owner's view.
  if (url.pathname === "/api/v1/admin/feedback") {
    return handleAdminFeedbackApi(db, request, url);
  }

  if (url.pathname === "/api/v1/admin/overview" && request.method === "GET") {
    return jsonResponse(200, {
      ...(await getOverview(db)),
      email_delivery_configured: emailDeliveryConfigured(env),
    });
  }
  if (url.pathname === "/api/v1/admin/errors" && request.method === "GET") {
    const userIdRaw = url.searchParams.get("user_id");
    const userId = userIdRaw === null || userIdRaw === "" ? null : Number(userIdRaw);
    const errors = await getRecentErrors(db, {
      sinceHours: intParam(url, "since_hours", 24, 1, 720),
      name: url.searchParams.get("name") || null,
      userId: Number.isFinite(userId) ? userId : null,
      limit: intParam(url, "limit", 100, 1, 500),
    });
    return jsonResponse(200, { errors });
  }
  if (url.pathname === "/api/v1/admin/usage" && request.method === "GET") {
    return jsonResponse(200, await getUsage(db, intParam(url, "days", 30, 1, 90)));
  }
  if (url.pathname === "/api/v1/admin/users" && request.method === "GET") {
    return jsonResponse(200, { users: await getAdminUsers(db) });
  }
  if (url.pathname === "/api/v1/admin/settings" && request.method === "GET") {
    return jsonResponse(200, { settings: parseSettings(await getSettings(db)) });
  }
  if (url.pathname === "/api/v1/admin/settings" && request.method === "PATCH") {
    const body = await readJson(request);
    const settings = await updateSettings(db, body, badRequest);
    return jsonResponse(200, { settings });
  }
  throw notFound("route_not_found", "route not found");
}
