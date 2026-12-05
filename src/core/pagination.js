// Shared list pagination (A8, #78). One convention for every list
// operation, on REST and MCP alike, so a long-lived user's lists can
// never dump an unbounded payload into an agent's context:
//
//   limit:  page size. Default 50, hard max 200. Tool inputSchemas
//           declare it (integer, minimum 1, maximum 200) so the shared
//           validation kernel (core/validate.js) enforces it
//           identically on both surfaces; the core list functions,
//           which have no schema, normalize through pageParams().
//   cursor: opaque string encoding the next page's offset. Clients
//           pass back the response's next_cursor verbatim; they never
//           construct one.
//   next_cursor: in every list response. Non-null when the returned
//           page is full (the standard full-page heuristic: a full
//           page MAY be followed by one empty final page), null when
//           the page is short, i.e. the list is exhausted.
//
// Offset cursors are deliberate: several list orderings are compound
// (Inbox first, then creation; due date with NULLs last, then
// position), and a keyset cursor over each would be a bespoke,
// error-prone encoding per operation. At these bounds (max 200 rows
// a page, personal-scale data) an offset is exact and simple; the
// only cost is the usual drift if rows are inserted or deleted
// between pages of one scan.

import { badRequest } from "./errors.js";

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 200;

// The inputSchema fragment every paginated tool declares. Spread it
// into a tool's properties so REST and MCP enforce the same bounds.
export const PAGE_SCHEMA_PROPS = {
  limit: { type: "integer", minimum: 1, maximum: PAGE_LIMIT_MAX },
  cursor: { type: "string", maxLength: 64 },
};

export function encodeCursor(offset) {
  return btoa(String(offset)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  let text;
  try {
    text = atob(String(cursor).replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    throw badRequest("cursor is not valid");
  }
  if (!/^\d+$/.test(text)) throw badRequest("cursor is not valid");
  const offset = Number(text);
  if (!Number.isSafeInteger(offset)) throw badRequest("cursor is not valid");
  return offset;
}

// Normalize page arguments into { limit, offset }. Accepts either
// raw arguments { limit, cursor } (tool args, query parameters) or
// an already-normalized { limit, offset } (a REST handler that
// normalized first so it can also compute the response's
// next_cursor passes its result through to the list function).
// A limit above the max is clamped (the kernel has already rejected
// it on schema'd surfaces; core callers get the same effective
// bound); a limit that is not a positive integer is a 400.
export function pageParams(args = {}) {
  let limit = args.limit;
  if (limit === undefined || limit === null) {
    limit = PAGE_LIMIT_DEFAULT;
  } else {
    if (typeof limit === "string" && /^\d+$/.test(limit.trim())) limit = Number(limit);
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      throw badRequest("limit must be a positive integer");
    }
    if (limit > PAGE_LIMIT_MAX) limit = PAGE_LIMIT_MAX;
  }
  let offset;
  if (args.cursor !== undefined && args.cursor !== null) {
    offset = decodeCursor(args.cursor);
  } else if (args.offset !== undefined) {
    if (!Number.isInteger(args.offset) || args.offset < 0) throw badRequest("cursor is not valid");
    offset = args.offset;
  } else {
    offset = 0;
  }
  return { limit, offset };
}

// The next_cursor for a page: non-null iff the page came back full.
export function nextCursor(rowsReturned, page) {
  return rowsReturned >= page.limit ? encodeCursor(page.offset + page.limit) : null;
}
