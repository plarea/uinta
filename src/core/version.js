// One source for the service version and the MCP protocol versions the
// endpoint speaks (issue #70). `SERVER_VERSION` is reported by /health
// and by the MCP `initialize` serverInfo; tests/mcp-protocol.test.js
// pins it to package.json's "version" so the two cannot drift.

export const SERVER_VERSION = "0.1.0";

// Newest first. The first entry is what a client is offered when it
// asks for a version this server does not know. Each is spoken with
// the same tools-only surface; JSON-RPC batches (required by
// 2025-03-26, removed from 2025-06-18) are accepted for all of them.
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

// MCP lifecycle negotiation: reply with the client's version when it
// is supported, otherwise with the latest one this server supports
// (the client then decides whether to continue).
export function negotiateProtocolVersion(requested) {
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
}

// Most messages accepted in one JSON-RPC batch.
export const MAX_MCP_BATCH = 20;
