"use strict";
// Connect page, signed-out view (core/connect-page.js): the email
// form requests a magic link whose `next` continuation is carried
// from this page's query string (an in-flight OAuth authorize URL or
// /connect itself), then shows the generic "check your email" state.
const statusEl = document.getElementById("status");
document.getElementById("signin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("email").value.trim();
  const next = new URLSearchParams(location.search).get("next") || "/connect";
  statusEl.textContent = "Sending…";
  try {
    const res = await fetch("/auth/magic-link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, next }),
    });
    if (!res.ok) throw new Error("request failed (" + res.status + ")");
    document.getElementById("signin").style.display = "none";
    statusEl.textContent = "Check your email for a sign-in link. It expires in 15 minutes and can only be used once.";
  } catch (err) {
    statusEl.textContent = "Could not request a sign-in link: " + err.message;
  }
});
