"use strict";
// Shared header script (core/page-style.js siteHeader): the sign-out
// button rendered for every signed-in page. Served as a static asset
// so the pages can run under a strict script-src 'self' CSP (#74).
document.querySelector("[data-signout]").addEventListener("click", async () => {
  try {
    await fetch("/auth/logout", { method: "POST", headers: { "x-toolbox-page": "1" } });
  } catch (e) { /* the session is gone either way */ }
  location = "/";
});
