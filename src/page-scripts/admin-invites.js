"use strict";
// Admin page, Invites section (core/admin-page.js): batch invite
// send, resend, and revoke.
const inviteStatusEl = document.getElementById("invite-status");
const inviteResultsEl = document.getElementById("invite-results");
const OUTCOME_LABELS = {
  sent: "sent",
  resent: "resent",
  already_registered: "already registered",
  invalid_email: "invalid email",
};
function showInviteResults(results) {
  inviteResultsEl.textContent = "";
  const head = document.createElement("p");
  head.innerHTML = "<strong>Results</strong>";
  inviteResultsEl.appendChild(head);
  const list = document.createElement("ul");
  for (const r of results) {
    const li = document.createElement("li");
    li.textContent = String(r.email) + " — " + (OUTCOME_LABELS[r.outcome] || r.outcome);
    list.appendChild(li);
  }
  inviteResultsEl.appendChild(list);
}
// Batch outcomes are shown after the post-send reload (below), so the
// invites table is fresh underneath them.
try {
  const saved = sessionStorage.getItem("inviteResults");
  if (saved) {
    sessionStorage.removeItem("inviteResults");
    showInviteResults(JSON.parse(saved));
  }
} catch (e) { /* outcomes are informational only */ }
async function inviteApi(method, path, body) {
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
const sendBtn = document.getElementById("invite-send");
sendBtn.addEventListener("click", async () => {
  const raw = document.getElementById("invite-emails").value;
  const emails = raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  const note = document.getElementById("invite-note").value.trim();
  if (emails.length === 0) {
    inviteStatusEl.textContent = "Enter at least one email address.";
    return;
  }
  sendBtn.disabled = true;
  inviteStatusEl.textContent = "";
  try {
    const data = await inviteApi("POST", "/api/v1/admin/invites",
      note ? { emails, note } : { emails });
    try { sessionStorage.setItem("inviteResults", JSON.stringify(data.results)); } catch (e) {}
    location.reload();
  } catch (e) {
    inviteStatusEl.textContent = "Could not send invites: " + e.message;
    sendBtn.disabled = false;
  }
});
for (const btn of document.querySelectorAll("[data-invite-resend]")) {
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    inviteStatusEl.textContent = "";
    try {
      await inviteApi("POST", "/api/v1/admin/invites/" + encodeURIComponent(btn.dataset.inviteResend) + "/resend");
      location.reload();
    } catch (e) {
      inviteStatusEl.textContent = "Could not resend that invite: " + e.message;
      btn.disabled = false;
    }
  });
}
for (const btn of document.querySelectorAll("[data-invite-revoke]")) {
  btn.addEventListener("click", async () => {
    if (!confirm("Revoke this invite? The link will stop working.")) return;
    btn.disabled = true;
    inviteStatusEl.textContent = "";
    try {
      await inviteApi("DELETE", "/api/v1/admin/invites/" + encodeURIComponent(btn.dataset.inviteRevoke));
      location.reload();
    } catch (e) {
      inviteStatusEl.textContent = "Could not revoke that invite: " + e.message;
      btn.disabled = false;
    }
  });
}
