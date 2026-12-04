// GET /: the landing page. Anonymous visitors get a short plain
// description of Toolbox and the email sign-in form (the magic-link
// form that used to live only on /connect). Signed-in visitors (valid
// session cookie) get their email and the links to the account pages.
//
// The form posts to the existing POST /auth/magic-link endpoint with
// next=/account; the endpoint's generic, enumeration-proof response is
// unchanged — this page just renders its states: inline error for a
// malformed email, "check your email" (with resend) otherwise. When
// signups are disabled the same flow still signs existing users in and
// the page says nothing different (no enumeration leak).

import { resolveSession } from "./sessions.js";
import { isAdmin } from "./observability.js";
import { escapeHtml } from "./magic-links.js";
import { htmlPage, pageShell, scriptTag } from "./page-style.js";

export async function handleLandingPage(db, request) {
  const url = new URL(request.url);
  const resolved = await resolveSession(db, request);
  const notice = url.searchParams.get("notice") === "account-deleted"
    ? `<div class="notice">Your account has been deleted.</div>`
    : "";

  if (!resolved) {
    return htmlPage(200, pageShell({
      title: "Toolbox",
      content: `${notice}
<h1>Toolbox</h1>
<p>Toolbox is a set of small tools — calories, tasks, and maintenance
tracking — that your AI assistant uses on your behalf. Your data lives
here, in one place, so switching assistants means reconnecting one
endpoint and picking up where you left off.</p>
<p>Sign in with your email. We will send you a link; there is no
password.</p>
<p>For agents: <a href="/docs">the agent guide</a> covers how an
assistant connects and what it can do.</p>
<form id="signin">
<label class="field"><span>Email</span>
<input id="email" type="email" autocomplete="email" required size="40"></label>
<p><button class="primary" type="submit">Email me a sign-in link</button></p>
</form>
<div id="sent" hidden>
<p>Check your email for a sign-in link. It expires in 15 minutes and
can only be used once.</p>
<p><button id="resend" type="button">Send another link</button></p>
</div>
<p id="status" role="alert" class="error-text"></p>
${scriptTag("landing.js")}`,
    }));
  }

  const user = resolved.user;
  return htmlPage(200, pageShell({
    title: "Toolbox",
    user,
    content: `${notice}
<h1>Toolbox</h1>
<p>Signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.</p>
<ul>
<li><a href="/account">Account</a> — profile, sessions, and account settings.</li>
<li><a href="/tools">Modules &amp; tokens</a> — choose which modules your assistant can use, and manage access tokens.</li>
${isAdmin(user) ? `<li><a href="/admin">Admin</a> — usage, errors, and service settings.</li>` : ""}
<li><a href="/docs">Agent guide</a> — how assistants connect and what they can do.</li>
</ul>`,
  }));
}
