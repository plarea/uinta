// @ts-nocheck — issue #63: module handlers receive untyped arg objects; JSDoc annotation of the module seam is the held-cleanup ratchet.
// Notes module: free-form notes with tags and text search (uinta issue #18).
// Follows the tasks/calories patterns exactly: every query scoped by
// user_id with cross-tenant access returning 404, soft deletes via
// deleted_at, the shared idempotency convention on creates, and
// REST/MCP parity over one set of operations.

import { all, first, run } from "../../core/db.js";
import { badRequest, notFound } from "../../core/errors.js";
import { createIdempotency } from "../../core/idempotency.js";
import { validateArgs } from "../../core/validate.js";
import { PAGE_SCHEMA_PROPS, pageParams, nextCursor } from "../../core/pagination.js";

// Argument validation lives in the shared kernel (core/validate.js,
// #82): MCP calls are checked against the schemas below in app.js,
// and the REST wrappers at the bottom run the same schemas over the
// arguments they build. `tags` is declared with the kernel's array
// type; normalizeTags() below, in the handler both surfaces share,
// remains the semantic layer on top (trim, de-duplicate, drop
// empties) — REST and MCP still accept and reject identically.

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 50;

// ---------- tags ----------

// Normalize a tags argument into the stored shape: an array of
// trimmed, non-empty, de-duplicated strings (first occurrence wins).
// null clears to []. Anything that is not an array of strings, a tag
// over the length cap, or more tags than the cap is a 400.
function normalizeTags(value) {
  if (value === null) return [];
  if (!Array.isArray(value)) throw badRequest("tags must be an array of strings");
  const out = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw badRequest("tags must be an array of strings");
    const tag = raw.trim();
    if (tag === "") continue;
    if (tag.length > MAX_TAG_LENGTH) {
      throw badRequest(`tags must be at most ${MAX_TAG_LENGTH} characters each`);
    }
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > MAX_TAGS) throw badRequest(`tags must have at most ${MAX_TAGS} entries`);
  return out;
}

// ---------- row shaping ----------

function noteFromRow(r) {
  let tags = [];
  try {
    const parsed = JSON.parse(r.tags ?? "[]");
    if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === "string");
  } catch {
    tags = [];
  }
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    tags,
    created_at: r.created_at,
    updated_at: r.updated_at,
    deleted_at: r.deleted_at,
  };
}

async function getNoteRow(db, userId, noteId) {
  const row = await first(
    db,
    "SELECT * FROM notes_notes WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    noteId, userId,
  );
  // Another user's note is indistinguishable from a missing one: 404.
  if (!row) throw notFound("note_not_found", "note not found");
  return row;
}

// ---------- idempotency (shared helper, A7 #77) ----------

const idempotency = createIdempotency("notes_idempotency");

// ---------- operations (shared by REST and MCP) ----------

async function createNote(ctx, args = {}) {
  const { db, user } = ctx;
  // Normalize tags BEFORE the idempotency lookup, so the hashed
  // payload is the payload as it will actually be stored: a retry
  // whose raw tags differ but normalize identically ([" home ",
  // "home"] vs ["home"]) replays instead of returning a 409, and an
  // invalid-tags retry against a used key surfaces the 400 here
  // rather than a conflict.
  const tags = normalizeTags(args.tags ?? []);
  const payload = { ...args, tags };
  delete payload.idempotency_key;
  const idem = await idempotency.lookup(db, user.id, "create_note", args.idempotency_key, payload);
  if (idem?.replay) return idem.replay;

  const now = new Date().toISOString();
  const note = {
    id: crypto.randomUUID(),
    title: args.title,
    body: args.body ?? null,
    tags,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const body = { note, idempotent_replay: false };
  const replay = await idempotency.commit(db, [
    db.prepare(
      `INSERT INTO notes_notes (id, user_id, title, body, tags, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(note.id, user.id, note.title, note.body, JSON.stringify(tags), note.created_at, note.updated_at),
    idempotency.statement(db, user.id, "create_note", args.idempotency_key, idem?.hash, 201, body),
  ], idem?.claim);
  if (replay) return replay;
  return { status: 201, body };
}

async function listNotes(ctx, args = {}) {
  const { db, user } = ctx;
  const page = pageParams(args);
  // Sort on created_at, never updated_at: offset cursors assume the
  // sort key is stable, and an edit bumps updated_at — sorting on it
  // made an edited note jump to the front mid-pagination, so later
  // pages repeated or skipped notes. created_at never changes, like
  // every other module's sort key. updated_at is still returned.
  const rows = await all(
    db,
    `SELECT * FROM notes_notes WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?`,
    user.id, page.limit, page.offset,
  );
  return { status: 200, body: { notes: rows.map(noteFromRow), next_cursor: nextCursor(rows.length, page) } };
}

// Escape LIKE wildcards in user input so the query text matches
// literally; the search query below declares ESCAPE '\' to match.
// Same helper as the calories cache lookup (#72) — it is not exported
// from that module, so it lives here too until a shared home exists.
function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function searchNotes(ctx, args = {}) {
  const { db, user } = ctx;
  // A whitespace-only query would trim to an empty pattern and
  // quietly turn into list_notes; reject it, as calories searchFood
  // treats a blank q as missing.
  if (args.q.trim() === "") throw badRequest("q must not be blank");
  // Plain LIKE, no case folding on either side: SQLite LIKE folds
  // ASCII case natively, while SQL LOWER() folds ASCII only and JS
  // toLowerCase() folds full Unicode — pairing them made exact-case
  // non-ASCII text (É, Ö, Cyrillic) unfindable. Tags match on their
  // VALUES via json_each, never on the serialized JSON, so JSON
  // punctuation in a query cannot match and matches cannot span
  // tag boundaries.
  const pattern = `%${escapeLike(args.q.trim())}%`;
  const page = pageParams(args);
  const rows = await all(
    db,
    `SELECT * FROM notes_notes WHERE user_id = ? AND deleted_at IS NULL
       AND (title LIKE ? ESCAPE '\\'
         OR body LIKE ? ESCAPE '\\'
         OR EXISTS (SELECT 1 FROM json_each(notes_notes.tags) WHERE json_each.value LIKE ? ESCAPE '\\'))
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?`,
    user.id, pattern, pattern, pattern, page.limit, page.offset,
  );
  return { status: 200, body: { notes: rows.map(noteFromRow), next_cursor: nextCursor(rows.length, page) } };
}

async function getNote(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getNoteRow(db, user.id, args.id);
  return { status: 200, body: { note: noteFromRow(row) } };
}

async function updateNote(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getNoteRow(db, user.id, args.id);

  const next = { title: row.title, body: row.body, tags: row.tags };
  if (has(args, "title")) next.title = args.title;
  if (has(args, "body")) next.body = args.body;
  if (has(args, "tags")) next.tags = JSON.stringify(normalizeTags(args.tags));

  const now = new Date().toISOString();
  await run(
    db,
    "UPDATE notes_notes SET title = ?, body = ?, tags = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    next.title, next.body, next.tags, now, row.id, user.id,
  );
  return { status: 200, body: { note: noteFromRow({ ...row, ...next, updated_at: now }) } };
}

async function deleteNote(ctx, args = {}) {
  const { db, user } = ctx;
  const row = await getNoteRow(db, user.id, args.id);
  const now = new Date().toISOString();
  await run(db, "UPDATE notes_notes SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    now, now, row.id, user.id);
  return { status: 200, body: { deleted: noteFromRow({ ...row, deleted_at: now, updated_at: now }) } };
}

// ---------- MCP tool definitions (terse on purpose: token-minimal) ----------

// `tags` uses the kernel's array type (as the recipes module's
// string lists do, #166): the kernel checks the shape — an array of
// strings, at most MAX_TAGS items of at most MAX_TAG_LENGTH
// characters, null allowed because null clears tags — and
// normalizeTags() applies the semantics on top (trim, de-duplicate,
// drop empties). The description stays so MCP clients building
// arguments from inputSchema see the shape in words too.
const TAGS_PROP = {
  type: ["array", "null"],
  maxItems: MAX_TAGS,
  items: { type: "string", maxLength: MAX_TAG_LENGTH },
  description: "array of strings",
};

const TOOLS = [
  {
    def: {
      name: "create_note",
      description: "Create a note (markdown body, optional tags).",
      inputSchema: {
        type: "object",
        properties: {
          idempotency_key: { type: "string", maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          body: { type: ["string", "null"], maxLength: 50000 },
          tags: TAGS_PROP,
        },
        required: ["title"],
      },
    },
    handler: createNote,
  },
  {
    def: { name: "list_notes", description: "List notes, newest first (paginated: limit/cursor, see next_cursor).", inputSchema: { type: "object", properties: { ...PAGE_SCHEMA_PROPS } } },
    handler: listNotes,
  },
  {
    def: {
      name: "search_notes",
      description: "Search notes by text (title, body, tags), newest first (paginated: limit/cursor, see next_cursor).",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string", minLength: 1, maxLength: 200 }, ...PAGE_SCHEMA_PROPS },
        required: ["q"],
      },
    },
    handler: searchNotes,
  },
  {
    def: { name: "get_note", description: "Get one note by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: getNote,
  },
  {
    def: {
      name: "update_note",
      description: "Partially update a note. Null clears body; null or [] clears tags.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", maxLength: 128 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          body: { type: ["string", "null"], maxLength: 50000 },
          tags: TAGS_PROP,
        },
        required: ["id"],
      },
    },
    handler: updateNote,
  },
  {
    def: { name: "delete_note", description: "Soft-delete a note by id.", inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 128 } }, required: ["id"] } },
    handler: deleteNote,
  },
];

// ---------- REST routes (same operations, same shapes) ----------

// Every wrapper validates the arguments it builds against the same
// schema the MCP surface enforces (#82), so REST and MCP reject
// identically. There is no GET /notes/search route: its pattern
// would overlap GET /notes/<id> (the registry refuses overlapping
// routes), so search is the collection route with a `q` parameter —
// GET /api/v1/notes?q=<text> searches, without `q` it lists.
const S = (name) => TOOLS.find((t) => t.def.name === name).def.inputSchema;

// List endpoints take limit/cursor as query parameters; limit is
// coerced with Number(...) and the kernel then applies the same
// integer rule an MCP caller faces (the calories search precedent).
const pageQuery = (url) => ({
  limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
  cursor: url.searchParams.get("cursor") ?? undefined,
});

const ROUTES = [
  {
    method: "GET", pattern: /^\/api\/v1\/notes$/,
    run: (ctx, m, body, url) => url.searchParams.has("q")
      ? searchNotes(ctx, validateArgs(S("search_notes"), { q: url.searchParams.get("q"), ...pageQuery(url) }))
      : listNotes(ctx, validateArgs(S("list_notes"), pageQuery(url))),
  },
  { method: "POST", pattern: /^\/api\/v1\/notes$/, run: (ctx, m, body) => createNote(ctx, validateArgs(S("create_note"), body ?? {})) },
  { method: "GET", pattern: /^\/api\/v1\/notes\/([^/]+)$/, run: (ctx, m) => getNote(ctx, validateArgs(S("get_note"), { id: decodeURIComponent(m[1]) })) },
  { method: "PATCH", pattern: /^\/api\/v1\/notes\/([^/]+)$/, run: (ctx, m, body) => updateNote(ctx, validateArgs(S("update_note"), { ...(body ?? {}), id: decodeURIComponent(m[1]) })) },
  { method: "DELETE", pattern: /^\/api\/v1\/notes\/([^/]+)$/, run: (ctx, m) => deleteNote(ctx, validateArgs(S("delete_note"), { id: decodeURIComponent(m[1]) })) },
];

export const notesModule = {
  key: "notes",
  name: "Notes",
  description: "Free-form notes with tags and text search.",
  implemented: true,
  // User-data tables this module owns (A5, #58): both reference
  // core_users only, so order between them does not matter.
  userTables: ["notes_notes", "notes_idempotency"],
  mcpTools: TOOLS,
  routes: ROUTES,
};
