// In-memory KV namespace stub for local dev and tests — the same role
// src/local/d1-adapter.js plays for D1. It implements exactly the
// surface @cloudflare/workers-oauth-provider (1.4.0) uses, verified
// against the installed dist source:
//
//   get(key)                    -> string | null
//   get(key, { type: "json" })  -> parsed value | null
//   put(key, value, { expirationTtl, expiration, metadata })
//   delete(key)
//   list({ prefix, limit, cursor })
//     -> { keys: [{ name, metadata?, expiration? }], list_complete, cursor? }
//
// Expiration is honored lazily (an expired key reads as absent), which
// is all the provider relies on. List returns keys in lexicographic
// order like real KV; the cursor is the last returned key name.

export function createMemoryKv() {
  const store = new Map(); // key -> { value, metadata, expiresAt (unix seconds) | null }

  function live(key) {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Math.floor(Date.now() / 1000)) {
      store.delete(key);
      return null;
    }
    return entry;
  }

  return {
    async get(key, options = {}) {
      const entry = live(key);
      if (!entry) return null;
      if (options?.type === "json") {
        try {
          return JSON.parse(entry.value);
        } catch {
          return null;
        }
      }
      return entry.value;
    },

    async put(key, value, options = {}) {
      let expiresAt = null;
      if (typeof options.expiration === "number") expiresAt = options.expiration;
      else if (typeof options.expirationTtl === "number") {
        expiresAt = Math.floor(Date.now() / 1000) + options.expirationTtl;
      }
      store.set(key, { value: String(value), metadata: options.metadata ?? null, expiresAt });
    },

    async delete(key) {
      store.delete(key);
    },

    async list(options = {}) {
      const prefix = options.prefix ?? "";
      const limit = options.limit ?? 1000;
      const names = [...store.keys()].filter((k) => k.startsWith(prefix) && live(k)).sort();
      let start = 0;
      if (options.cursor) {
        const idx = names.indexOf(options.cursor);
        start = idx === -1 ? 0 : idx + 1;
      }
      const page = names.slice(start, start + limit);
      const complete = start + page.length >= names.length;
      return {
        keys: page.map((name) => {
          const entry = store.get(name);
          const out = { name };
          if (entry.metadata !== null && entry.metadata !== undefined) out.metadata = entry.metadata;
          if (entry.expiresAt !== null) out.expiration = entry.expiresAt;
          return out;
        }),
        list_complete: complete,
        ...(complete || page.length === 0 ? {} : { cursor: page[page.length - 1] }),
      };
    },

    // Test/debug convenience; not part of the KV surface.
    _store: store,
  };
}
