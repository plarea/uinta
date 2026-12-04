// Page assets (issue #74, A4): the pages' JavaScript and CSS, served
// by the Worker as same-origin static responses so the pages can run
// under `script-src 'self'` / `style-src 'self'` (issue #46).
//
//   GET /assets/pages.css  — the shared stylesheet (TOOLBOX_CSS from
//                            core/page-style.js, the single source).
//   GET /assets/<name>.js  — one of the page scripts whose canonical
//                            source is src/page-scripts/<name>.js,
//                            shipped via the generated module
//                            core/page-assets-content.js (see
//                            scripts/build-page-assets.mjs).
//
// URLs carry a content version (?v=…, see assetUrl in
// core/page-style.js), so responses are cached immutably for a year:
// a content change is a new URL. Requests are answered at the
// deployed entry (src/worker.js) before the OAuth provider/app, like
// a static-asset binding would; the handler returns null for any
// non-asset path so the caller falls through to the app.

import { PAGE_ASSETS } from "./page-assets-content.js";
import { TOOLBOX_CSS } from "./page-style.js";

const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
const SCRIPT_PATH = /^\/assets\/([a-z0-9][a-z0-9.-]*\.js)$/;

function assetResponse(body, contentType) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": ASSET_CACHE_CONTROL,
    },
  });
}

export function handlePageAsset(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname } = new URL(request.url);
  if (pathname === "/assets/pages.css") {
    return assetResponse(TOOLBOX_CSS, "text/css; charset=utf-8");
  }
  const script = SCRIPT_PATH.exec(pathname);
  if (script && Object.hasOwn(PAGE_ASSETS, script[1])) {
    return assetResponse(PAGE_ASSETS[script[1]], "text/javascript; charset=utf-8");
  }
  if (pathname.startsWith("/assets/")) {
    return new Response("not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return null;
}
