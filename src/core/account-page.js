// GET /account: account self-service, session-gated (anonymous
// visitors are redirected to the landing page). Tabs as in the approved
// mockup: Profile, Sessions, Connections (#76), Billing, Delete account.
//
// The shell is server-rendered; the data comes from the account API
// (core/account.js) over the session cookie, with the X-Toolbox-Page
// header on writes (the CSRF guard). Billing is a static panel: the
// current plan state and where subscription management will live —
// no buttons, because there is nothing behind them yet.

import { resolveSession } from "./sessions.js";
import { escapeHtml } from "./magic-links.js";
import { htmlPage, pageShell, scriptTag } from "./page-style.js";

export async function handleAccountPage(db, request) {
  const resolved = await resolveSession(db, request);
  if (!resolved) {
    return new Response(null, { status: 302, headers: { location: "/" } });
  }
  const user = resolved.user;
  // Landing notices: invite acceptance (core/invites.js) redirects
  // here with one of these after starting the session.
  const noticeParam = new URL(request.url).searchParams.get("notice");
  const notice = noticeParam === "invite-welcome"
    ? `<div class="notice">Welcome to Toolbox. Your account is ready.
To connect your assistant, head to
<a href="/tools">Modules &amp; tokens</a>.</div>`
    : noticeParam === "invite-existing"
      ? `<div class="notice">You already had a Toolbox account, so your
invite has been marked as accepted and you are signed in to that
account.</div>`
      : "";
  return htmlPage(200, pageShell({
    title: "Toolbox — Account",
    user,
    current: "account",
    content: `${notice}
<h1>Account</h1>
<p class="muted">Signed in as <strong>${escapeHtml(user.email ?? user.name ?? "")}</strong>.</p>

<div class="tabs" role="tablist">
<button role="tab" id="tab-profile" aria-selected="true" data-tab="profile">Profile</button>
<button role="tab" id="tab-sessions" aria-selected="false" data-tab="sessions">Sessions</button>
<button role="tab" id="tab-connections" aria-selected="false" data-tab="connections">Connections</button>
<button role="tab" id="tab-billing" aria-selected="false" data-tab="billing">Billing</button>
<button role="tab" id="tab-delete" aria-selected="false" data-tab="delete">Delete account</button>
</div>

<section id="panel-profile" role="tabpanel">
<dl class="fields">
<dt>Email</dt><dd id="p-email">…</dd>
<dt>Account created</dt><dd id="p-created">…</dd>
<dt>Account ID</dt><dd id="p-id" class="mono">…</dd>
<dt>Role</dt><dd id="p-role">…</dd>
</dl>
<p class="muted">Your email is your sign-in identity. It cannot be
changed here.</p>
</section>

<section id="panel-sessions" role="tabpanel" hidden>
<p>These are the browsers signed in to your account. Revoking one
session signs that browser out; it does not affect your access
tokens or assistant connections.</p>
<div id="sessions"></div>
<p><button id="revoke-all" type="button">Sign out everywhere</button></p>
<p class="muted">Sign out everywhere signs out every browser, including
this one, <strong>and disconnects every connected assistant</strong>
(see Connections). API tokens are not affected; revoke those on
<a href="/tools">Modules &amp; tokens</a>.</p>
</section>

<section id="panel-connections" role="tabpanel" hidden>
<p>These are the assistants and apps you connected to Toolbox by
signing in and approving them. Disconnecting one revokes its access
right away; to use it again you approve it again. API tokens you
pasted into an assistant are listed on
<a href="/tools">Modules &amp; tokens</a> instead.</p>
<div id="connections"></div>
<p><button id="connections-more" type="button" hidden>Show more</button></p>
</section>

<section id="panel-billing" role="tabpanel" hidden>
<dl class="fields">
<dt>Plan</dt><dd>Free — invite beta</dd>
</dl>
<p class="muted">Toolbox is free while it is in invite beta. When paid
plans launch, subscription management — plan, payment method, and
cancellation — will live on this tab.</p>
</section>

<section id="panel-delete" role="tabpanel" hidden>
<p><strong>Deleting your account deletes everything.</strong> Your
profile, access tokens, sessions, and all module data (calories,
tasks, maintenance) are permanently removed, and your assistant
connections stop working. This cannot be undone.</p>
<label class="field"><span>Type DELETE to confirm</span>
<input id="delete-confirm" type="text" autocomplete="off" size="20"></label>
<p><button id="delete-account" class="danger" type="button" disabled>Delete my account</button></p>
</section>

<p id="status" role="alert" class="error-text"></p>
${scriptTag("account.js")}`,
  }));
}
