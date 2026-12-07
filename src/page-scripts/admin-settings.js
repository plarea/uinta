"use strict";
// Admin page, Settings section (core/admin-page.js): the kill-switch
// toggles (signups enabled, service paused).
const statusEl = document.getElementById("status");
// The rail's status line (core/admin-page.js) is server-rendered
// once; keep it truthful after an in-place save by recomputing it
// from the saved settings, in the server's wording.
function refreshAdminStatus(s) {
  const el = document.querySelector("[data-admin-status]");
  if (!el) return;
  el.textContent =
    "Service: " + (s.service_paused ? "paused" : "live") +
    " · Signups: " + (s.signups_enabled ? "on" : "off");
}
async function save(key, value) {
  const res = await fetch("/api/v1/admin/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-toolbox-page": "1" },
    body: JSON.stringify({ [key]: value }),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON response */ }
  if (!res.ok) {
    throw new Error((data && data.error && data.error.message) || ("request failed (" + res.status + ")"));
  }
  return data.settings;
}
for (const id of ["signups_enabled", "service_paused"]) {
  const box = document.getElementById(id);
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      const s = await save(id, box.checked);
      box.checked = s[id];
      refreshAdminStatus(s);
      statusEl.textContent = "";
    } catch (e) {
      box.checked = !box.checked;
      statusEl.textContent = "Could not save that change: " + e.message;
    }
    box.disabled = false;
  });
}
