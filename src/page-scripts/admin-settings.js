"use strict";
// Admin page, Settings section (core/admin-page.js): the kill-switch
// toggles (signups enabled, service paused).
const statusEl = document.getElementById("status");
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
      statusEl.textContent = "";
    } catch (e) {
      box.checked = !box.checked;
      statusEl.textContent = "Could not save that change: " + e.message;
    }
    box.disabled = false;
  });
}
