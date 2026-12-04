"use strict";
// Landing page (core/landing-page.js): the anonymous sign-in form.
// Posts to POST /auth/magic-link with next=/account and renders the
// endpoint's states: inline error for a malformed email, "check your
// email" (with resend) otherwise.
const statusEl = document.getElementById("status");
const form = document.getElementById("signin");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
async function sendLink() {
  const email = document.getElementById("email").value.trim();
  if (!EMAIL_RE.test(email)) {
    statusEl.textContent = "Enter a valid email address.";
    return;
  }
  statusEl.textContent = "";
  try {
    const res = await fetch("/auth/magic-link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, next: "/account" }),
    });
    if (!res.ok) {
      let msg = "request failed (" + res.status + ")";
      try {
        const data = await res.json();
        if (data && data.error && data.error.message) msg = data.error.message;
      } catch (e) { /* keep the generic message */ }
      statusEl.textContent = "Could not request a sign-in link: " + msg;
      return;
    }
    form.hidden = true;
    document.getElementById("sent").hidden = false;
  } catch (err) {
    statusEl.textContent = "Could not request a sign-in link: " + err.message;
  }
}
form.addEventListener("submit", (e) => { e.preventDefault(); sendLink(); });
document.getElementById("resend").addEventListener("click", sendLink);
