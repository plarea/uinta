"use strict";
// Admin page, Feature flags section (core/admin-page.js): flag and
// group creation, flag defaults, target add/flip/remove, and group
// membership. Administration lives only here and in the admin API.
const flagStatusEl = document.getElementById("flag-status");
async function flagApi(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-toolbox-page": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON response */ }
  if (!res.ok) {
    throw new Error((data && data.error && data.error.message) || ("request failed (" + res.status + ")"));
  }
  return data;
}
async function flagAction(fn) {
  flagStatusEl.textContent = "";
  try {
    await fn();
    location.reload();
  } catch (e) {
    flagStatusEl.textContent = "Could not save that change: " + e.message;
  }
}
document.getElementById("flag-create").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const key = document.getElementById("flag-key").value.trim();
  const description = document.getElementById("flag-description").value.trim();
  const def = document.getElementById("flag-default").checked;
  if (!key) { flagStatusEl.textContent = "Enter a flag key."; return; }
  flagAction(() => flagApi("POST", "/api/v1/admin/flags",
    { key, description: description || undefined, default_enabled: def }));
});
document.getElementById("group-create").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const name = document.getElementById("group-name").value.trim();
  const description = document.getElementById("group-description").value.trim();
  if (!name) { flagStatusEl.textContent = "Enter a group name."; return; }
  flagAction(() => flagApi("POST", "/api/v1/admin/groups",
    { name, description: description || undefined }));
});
for (const box of document.querySelectorAll("[data-flag-default]")) {
  box.addEventListener("change", () => {
    box.disabled = true;
    flagAction(() => flagApi("PATCH", "/api/v1/admin/flags/" + box.dataset.flagDefault,
      { default_enabled: box.checked }));
  });
}
for (const btn of document.querySelectorAll("[data-flag-delete]")) {
  btn.addEventListener("click", () => {
    if (!confirm("Delete this flag and all its targets?")) return;
    flagAction(() => flagApi("DELETE", "/api/v1/admin/flags/" + btn.dataset.flagDelete));
  });
}
for (const btn of document.querySelectorAll("[data-target-remove]")) {
  btn.addEventListener("click", () => {
    flagAction(() => flagApi("DELETE",
      "/api/v1/admin/flags/" + btn.dataset.flagId + "/targets/" + btn.dataset.targetId));
  });
}
for (const btn of document.querySelectorAll("[data-target-flip]")) {
  btn.addEventListener("click", () => {
    const enabled = btn.dataset.enabled !== "1";
    const body = btn.dataset.targetType === "user"
      ? { target_type: "user", user_id: Number(btn.dataset.userId), enabled }
      : { target_type: "group", group_id: Number(btn.dataset.groupId), enabled };
    flagAction(() => flagApi("POST", "/api/v1/admin/flags/" + btn.dataset.flagId + "/targets", body));
  });
}
for (const form of document.querySelectorAll("[data-target-form]")) {
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const email = form.querySelector("[data-target-email]").value.trim();
    const enabled = form.querySelector("[data-target-user-enabled]").checked;
    if (!email) { flagStatusEl.textContent = "Enter a user email."; return; }
    flagAction(() => flagApi("POST", "/api/v1/admin/flags/" + form.dataset.flagId + "/targets",
      { target_type: "user", email, enabled }));
  });
}
for (const form of document.querySelectorAll("[data-target-group-form]")) {
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const groupId = Number(form.querySelector("[data-target-group]").value);
    const enabled = form.querySelector("[data-target-group-enabled]").checked;
    flagAction(() => flagApi("POST", "/api/v1/admin/flags/" + form.dataset.flagId + "/targets",
      { target_type: "group", group_id: groupId, enabled }));
  });
}
for (const form of document.querySelectorAll("[data-target-percent-form]")) {
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const percent = Number(form.querySelector("[data-target-percent]").value);
    flagAction(() => flagApi("POST", "/api/v1/admin/flags/" + form.dataset.flagId + "/targets",
      { target_type: "percent", percent }));
  });
}
for (const form of document.querySelectorAll("[data-member-form]")) {
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const email = form.querySelector("[data-member-email]").value.trim();
    if (!email) { flagStatusEl.textContent = "Enter a member email."; return; }
    flagAction(() => flagApi("POST", "/api/v1/admin/groups/" + form.dataset.groupId + "/members",
      { email }));
  });
}
for (const btn of document.querySelectorAll("[data-member-remove]")) {
  btn.addEventListener("click", () => {
    flagAction(() => flagApi("DELETE",
      "/api/v1/admin/groups/" + btn.dataset.groupId + "/members/" + btn.dataset.userId));
  });
}
for (const btn of document.querySelectorAll("[data-group-delete]")) {
  btn.addEventListener("click", () => {
    if (!confirm("Delete this group? Its flag targets are removed too.")) return;
    flagAction(() => flagApi("DELETE", "/api/v1/admin/groups/" + btn.dataset.groupDelete));
  });
}
// Flags revamp (#172): card expand/collapse plus client-side search
// and state/kind filtering. Pure presentation: filtering only hides
// cards, and every action above keeps working exactly as before (a
// successful change reloads the page anyway).
for (const btn of document.querySelectorAll("[data-flag-expand]")) {
  btn.addEventListener("click", () => {
    const card = btn.closest("[data-flag-card]");
    const panel = card && card.querySelector("[data-flag-targeting]");
    if (!panel) return;
    const open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  });
}
const flagSearchInput = document.getElementById("flag-search");
if (flagSearchInput) {
  let stateFilter = "all";
  let kindFilter = "all";
  const flagCards = document.querySelectorAll("[data-flag-card]");
  function applyFlagFilters() {
    const q = flagSearchInput.value.trim().toLowerCase();
    for (const card of flagCards) {
      const show = (q === "" || card.dataset.flagSearch.includes(q))
        && (stateFilter === "all" || card.dataset.flagState === stateFilter)
        && (kindFilter === "all" || card.dataset.flagKind === kindFilter);
      card.hidden = !show;
    }
    for (const group of document.querySelectorAll("[data-flag-group]")) {
      group.hidden = ![...group.querySelectorAll("[data-flag-card]")]
        .some((card) => !card.hidden);
    }
    const nomatch = document.querySelector("[data-flag-nomatch]");
    if (nomatch) nomatch.hidden = [...flagCards].some((card) => !card.hidden);
  }
  flagSearchInput.addEventListener("input", applyFlagFilters);
  function chipGroup(attr, set) {
    for (const chip of document.querySelectorAll("[" + attr + "]")) {
      chip.addEventListener("click", () => {
        set(chip.getAttribute(attr));
        for (const other of document.querySelectorAll("[" + attr + "]")) {
          other.setAttribute("aria-pressed", String(other === chip));
        }
        applyFlagFilters();
      });
    }
  }
  chipGroup("data-flag-filter-state", (v) => { stateFilter = v; });
  chipGroup("data-flag-filter-kind", (v) => { kindFilter = v; });
}
