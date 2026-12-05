"use strict";
// Connect page, signed-in view (core/connect-page.js): module
// toggles, token list with revoke buttons, and the create-token form
// (the new token is shown exactly once, in page memory only).
const statusEl = document.getElementById("status");
function setStatus(msg) { statusEl.textContent = msg || ""; }

async function api(method, path, body) {
  const headers = { "x-toolbox-page": "1" };
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON response */ }
  if (!res.ok) {
    const err = new Error((data && data.error && data.error.message) || ("request failed (" + res.status + ")"));
    err.status = res.status;
    throw err;
  }
  return data;
}

for (const box of document.querySelectorAll("input[data-module]")) {
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      const r = await api("PATCH", "/api/v1/modules", { key: box.dataset.module, enabled: box.checked });
      box.checked = r.module.enabled;
      const tag = document.querySelector('[data-tag="' + box.dataset.module + '"]');
      if (tag) {
        tag.className = "tag" + (r.module.enabled ? " on" : "");
        tag.textContent = r.module.enabled ? "Enabled" : "Disabled";
      }
      setStatus("");
    } catch (e) {
      box.checked = !box.checked;
      setStatus("Could not save that change: " + e.message);
    }
    box.disabled = false;
  });
}

for (const btn of document.querySelectorAll("button[data-revoke]")) {
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api("DELETE", "/api/v1/tokens/" + encodeURIComponent(btn.dataset.revoke));
      location.reload();
    } catch (e) {
      btn.disabled = false;
      setStatus("Could not revoke that token: " + e.message);
    }
  });
}

document.getElementById("create-token").addEventListener("submit", async (e) => {
  e.preventDefault();
  const label = document.getElementById("token-label").value.trim() || "api";
  try {
    const r = await api("POST", "/api/v1/tokens", { label });
    const pre = document.getElementById("new-token");
    pre.textContent = r.token;
    pre.hidden = false;
    setStatus("Token created. Copy it now — it will not be shown again. Reloading this page adds it to the list above.");
  } catch (e) {
    setStatus("Could not create a token: " + e.message);
  }
});

// "Set up with your AI" (#156): the Copy button next to the Muse
// line copies the bare instruction (its data-copy attribute) so the
// user can paste it straight into Muse, which has no deep link.
const museCopyBtn = document.getElementById("copy-muse");
if (museCopyBtn) {
  museCopyBtn.addEventListener("click", async () => {
    const text = museCopyBtn.dataset.copy || "";
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (e) {
      // Fallback for contexts without the async clipboard API: select
      // the payload in a scratch textarea and use the legacy command.
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.append(ta);
        ta.select();
        copied = document.execCommand("copy");
        ta.remove();
      } catch (e2) { /* leave copied false; the status line explains */ }
    }
    if (copied) {
      const original = museCopyBtn.textContent;
      museCopyBtn.textContent = "Copied";
      museCopyBtn.disabled = true;
      setTimeout(() => {
        museCopyBtn.textContent = original;
        museCopyBtn.disabled = false;
      }, 2000);
    } else {
      setStatus("Copy failed — select the Muse instruction above and copy it manually.");
    }
  });
}

document.getElementById("logout").addEventListener("click", async () => {
  try { await api("POST", "/auth/logout"); } catch (e) { /* session is gone either way */ }
  location = "/connect";
});
