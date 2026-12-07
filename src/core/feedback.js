// In-product feedback (issue #17): a CORE feature, not a module.
// There is no per-user enablement and no /tools toggle; rollout is
// gated by the `feedback` feature flag (migration 0020, default OFF,
// resolved per user by core/flags.js — agents never flip flags).
//
// Surfaces:
//   - MCP tool `submit_feedback` and POST /api/v1/feedback (data
//     class, wired in app.js): an assistant files feedback on its
//     user's behalf. While the flag is off for the user, the tool is
//     not listed and both endpoints answer 404 feature_not_available.
//   - GET /api/v1/admin/feedback + the Feedback section of /admin:
//     the owner's read path. Admin-only, works regardless of the
//     flag (the owner must be able to read what arrived before
//     deciding anything), and NEVER an MCP tool.
//
// Privacy contract (stated in the tool description, enforced here):
// a submission carries ONLY the fields below — category, summary,
// optional detail, optional context the user approved sharing — plus
// the account id and timestamp the storage itself needs. Nothing
// else is accepted (the shared validation kernel rejects unknown
// fields) and nothing is attached implicitly: no user agent, no
// request metadata, no account data.

import { all, first, run } from "./db.js";
import { badRequest, HttpError, jsonResponse, notFound } from "./errors.js";
import { isEnabled } from "./flags.js";
import { isAdmin } from "./observability.js";
import { nextCursor, pageParams } from "./pagination.js";
import { denverDate, denverDayRangeUtc } from "./time.js";
import { validateArgs } from "./validate.js";

export const FEEDBACK_FLAG_KEY = "feedback";
export const FEEDBACK_CATEGORIES = ["bug", "feature_request", "praise", "other"];

// Per-account submission cap (v1): agent-speed filing is the abuse
// this exists to stop, and 20 substantive reports a day is far past
// plausible human use. Admins are exempt, matching the daily call
// cap's convention (app.js). Excess answers 429 feedback_rate_limited.
// The cap is a condition on the INSERT itself (see submitFeedback),
// so concurrent submissions at the boundary cannot overshoot it.
export const FEEDBACK_DAILY_LIMIT = 20;

export async function feedbackEnabled(db, userId) {
  return isEnabled(db, FEEDBACK_FLAG_KEY, userId);
}

// The one argument schema for both surfaces: app.js validates MCP
// calls against the tool def below, and submitFeedback validates
// again so the REST path (which reaches it directly) rejects
// identically — including unknown fields, which is what makes the
// "nothing implicit" half of the privacy contract real.
export const SUBMIT_FEEDBACK_SCHEMA = {
  type: "object",
  properties: {
    category: { type: "string", enum: FEEDBACK_CATEGORIES },
    summary: { type: "string", minLength: 1, maxLength: 500 },
    detail: { type: ["string", "null"], maxLength: 5000 },
    context: { type: ["string", "null"], maxLength: 5000 },
  },
  required: ["category", "summary"],
};

export const SUBMIT_FEEDBACK_TOOL = {
  def: {
    name: "submit_feedback",
    title: "Submit feedback",
    description:
      "File feedback with the Toolbox owner on your human's behalf: a bug, a feature request, praise, or other. "
      + "Privacy contract: include ONLY what your human approved sharing. Nothing from their account is attached "
      + "silently — a submission carries just the fields you pass, their account id, and the time. If detail or "
      + "context would reveal anything about their data, ask them first. Rate limit: 20 submissions per day.",
    inputSchema: SUBMIT_FEEDBACK_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  handler: (ctx, args) => submitFeedback(ctx, args),
};

function feedbackShape(r) {
  return {
    id: r.id,
    category: r.category,
    summary: r.summary,
    detail: r.detail ?? null,
    context: r.context ?? null,
    created_at: r.created_at,
  };
}

const blankToNull = (v) => {
  if (v === undefined || v === null) return null;
  const t = v.trim();
  return t === "" ? null : t;
};

// How many feedback rows this user has filed in the Denver day
// containing `now` — the rate-limit count, read from the table
// itself (feedback volume is tiny; no separate counter is
// warranted). submitFeedback does not gate on this count directly —
// its INSERT carries the same count as a condition, atomically —
// but the count is the cap's definition, and tests pin the daily
// reset against it.
export async function countFeedbackToday(db, userId, now = new Date()) {
  const { start, end } = denverDayRangeUtc(denverDate(now));
  const row = await first(
    db,
    "SELECT COUNT(*) AS n FROM core_feedback WHERE user_id = ? AND created_at >= ? AND created_at < ?",
    userId, start, end,
  );
  return row?.n ?? 0;
}

// The shared submission path for MCP and REST. ctx is the data
// context ({ db, user, env, ... }); args are the raw arguments.
// Returns { status, body } like a module operation.
//
// One clock drives the whole submission: ctx.now when the caller
// supplies one (tests pin the instant), else the current time. The
// cap's day window and the stored created_at both derive from that
// one instant, so they can never disagree about which Denver day a
// submission belongs to.
//
// The cap is enforced atomically: for non-admins the INSERT itself
// is conditional on the day's count still being under the limit, so
// parallel submissions at the boundary cannot each pass a separate
// count-then-insert check and overshoot. Zero rows written means
// the cap was already reached.
export async function submitFeedback(ctx, args = {}) {
  const { db, user } = ctx;
  if (!(await feedbackEnabled(db, user.id))) {
    throw notFound("feature_not_available", "feedback is not available for this account");
  }
  validateArgs(SUBMIT_FEEDBACK_SCHEMA, args);
  const now = ctx.now ?? new Date();
  const values = [
    user.id,
    args.category,
    args.summary.trim(),
    blankToNull(args.detail),
    blankToNull(args.context),
    now.toISOString(),
  ];
  let res;
  if (isAdmin(user)) {
    res = await run(
      db,
      `INSERT INTO core_feedback (user_id, category, summary, detail, context, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ...values,
    );
  } else {
    const { start, end } = denverDayRangeUtc(denverDate(now));
    res = await run(
      db,
      `INSERT INTO core_feedback (user_id, category, summary, detail, context, created_at)
       SELECT ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM core_feedback
                WHERE user_id = ? AND created_at >= ? AND created_at < ?) < ?`,
      ...values, user.id, start, end, FEEDBACK_DAILY_LIMIT,
    );
    if ((res.meta?.changes ?? 0) === 0) {
      throw new HttpError(
        429,
        "feedback_rate_limited",
        `feedback limit of ${FEEDBACK_DAILY_LIMIT} submissions per day reached; try again tomorrow`,
      );
    }
  }
  const row = await first(db, "SELECT * FROM core_feedback WHERE id = ?", res.meta.last_row_id);
  return { status: 201, body: feedbackShape(row) };
}

// ---------- owner read path (admin only) ----------

// Newest first; the owner's triage order. The submitter's email is
// joined in for the owner only — it never leaves through any
// user-facing surface (there is none).
export async function listFeedback(db, page = {}, { category = null } = {}) {
  const { limit, offset } = pageParams(page);
  const rows = await all(
    db,
    `SELECT f.id, f.user_id, u.email AS user_email, f.category, f.summary,
            f.detail, f.context, f.created_at
       FROM core_feedback f
       LEFT JOIN core_users u ON u.id = f.user_id
      ${category ? "WHERE f.category = ?" : ""}
      ORDER BY f.created_at DESC, f.id DESC
      LIMIT ? OFFSET ?`,
    ...(category ? [category, limit, offset] : [limit, offset]),
  );
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    user_email: r.user_email ?? null,
    category: r.category,
    summary: r.summary,
    detail: r.detail ?? null,
    context: r.context ?? null,
    created_at: r.created_at,
  }));
}

// The total number of submissions ever received — the /admin rail
// badge count, where listFeedback's page cap must not read as the
// total.
export async function countFeedback(db) {
  const row = await first(db, "SELECT COUNT(*) AS n FROM core_feedback");
  return row?.n ?? 0;
}

// Dispatch for /api/v1/admin/feedback. The caller (core/admin.js)
// has already applied requireAdmin.
export async function handleAdminFeedbackApi(db, request, url) {
  if (url.pathname === "/api/v1/admin/feedback" && request.method === "GET") {
    const category = url.searchParams.get("category");
    if (category !== null && !FEEDBACK_CATEGORIES.includes(category)) {
      throw badRequest(`category must be one of ${FEEDBACK_CATEGORIES.join("|")}`);
    }
    const page = pageParams({
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const feedback = await listFeedback(db, page, { category });
    return jsonResponse(200, { feedback, next_cursor: nextCursor(feedback.length, page) });
  }
  throw notFound("route_not_found", "route not found");
}
