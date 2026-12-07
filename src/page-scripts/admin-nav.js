"use strict";
// Admin page (core/admin-page.js): left-rail panel switching. The
// rail links are hash links, so opening or sharing /admin#flags lands
// on that panel; this script keeps the visible panel and the rail's
// current item in step with the hash.
const adminPanels = document.querySelectorAll("[data-admin-panel]");
const adminPanelNames = new Set(
  Array.from(adminPanels, (panel) => panel.dataset.adminPanel),
);

function adminPanelFromHash() {
  const name = window.location.hash.replace(/^#/, "");
  return adminPanelNames.has(name) ? name : "overview";
}

function showAdminPanel(name) {
  for (const panel of adminPanels) {
    panel.hidden = panel.dataset.adminPanel !== name;
  }
  for (const link of document.querySelectorAll("[data-admin-nav]")) {
    if (link.dataset.adminNav === name) {
      link.setAttribute("aria-current", "true");
    } else {
      link.removeAttribute("aria-current");
    }
  }
}

window.addEventListener("hashchange", () => showAdminPanel(adminPanelFromHash()));
showAdminPanel(adminPanelFromHash());
