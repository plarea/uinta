// Entitlements v1: invites (issue #15).
//   - signup gate: with open signups off, a pending invite is an
//     entitlement at magic-link verify; without one, creation is
//     refused exactly as before;
//   - batch create: per-email outcomes (sent / resent /
//     already_registered / invalid_email), duplicates inside a batch
//     take the resent path, >100 is a 400 for the whole request;
//   - lifecycle: accept creates the account + session and marks
//     accepted_user_id; existing accounts are signed in, not
//     duplicated; accepted/expired/revoked tokens are refused with
//     one identical generic page at both public endpoints;
//   - revoke of an accepted invite is a 409; resend replaces the
//     token and kills the old link;
//   - admin matrix: anonymous 401, non-admin 404 on every endpoint;
//   - the invite email goes through the EMAIL binding with the right
//     link and expiry text, and only the token hash is stored;
//   - the 256-bit token is the control (#65); the public endpoints
//     share the per-client public budget in core/throttle.js (#89).

import { PUBLIC_LIMIT, setThrottleClock } from "../src/core/throttle.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import util from "node:util";
import { sessionCookie, setup } from "./helpers.js";
import { createUser, issueToken, sha256Hex } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { all, first, run } from "../src/core/db.js";
import { SETUP_LINKS, SETUP_MUSE_LINE, SETUP_MUSE_PAYLOAD } from "../src/core/setup-links.js";

function emailStub() {
  const sent = [];
  return { sent, EMAIL: { send: async (msg) => { sent.push(msg); return { messageId: "test" }; } } };
}

async function raw(app, method, path, { body, headers = {} } = {}) {
  const res = await app.handle(new Request(`http://test${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function makeAdmin(db, email = "admin@example.com") {
  const user = await createUser(db, { name: "Admin", email });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  const token = await issueToken(db, user.id, "test");
  // Admin endpoints are session-only (issue #39): the cookie value is
  // what the admin page's fetches send; the tb_ token is refused there.
  return { user, token, session: await sessionCookie(db, user.id) };
}

function inviteEmails(stub) {
  return stub.sent.filter((m) => m.subject === "You're invited to Toolbox");
}

function magicLinkEmails(stub) {
  return stub.sent.filter((m) => m.subject === "Your Toolbox sign-in link");
}

function inviteTokenFrom(msg) {
  const m = /\/invite\/(inv_[0-9a-f]+)/.exec(msg.text);
  assert.ok(m, "invite email contains an invite link");
  return m[1];
}

async function inviteViaApi(client, adminSession, emails, note) {
  const r = await client.req("POST", "/api/v1/admin/invites", {
    session: adminSession,
    body: note === undefined ? { emails } : { emails, note },
  });
  assert.equal(r.status, 200);
  return r.json.results;
}

// Full magic-link sign-in for an email; returns the verify response.
async function magicLinkVerify(app, stub, email) {
  const before = magicLinkEmails(stub).length;
  const req = await raw(app, "POST", "/auth/magic-link", { body: { email } });
  assert.equal(req.status, 200);
  const msgs = magicLinkEmails(stub);
  assert.equal(msgs.length, before + 1, "a sign-in email was sent");
  const token = /token=(ml_[0-9a-f]+)/.exec(msgs[msgs.length - 1].text)[1];
  return raw(app, "POST", "/auth/verify", { body: { token }, headers: { accept: "application/json" } });
}

test("signup gate: signups off + pending invite creates the account at verify; no invite refuses", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);

  const results = await inviteViaApi(client, adminSession, ["invited@example.com"]);
  assert.deepEqual(results, [{ email: "invited@example.com", outcome: "sent" }]);

  const off = await client.req("PATCH", "/api/v1/admin/settings", {
    session: adminSession, body: { signups_enabled: false },
  });
  assert.equal(off.status, 200);

  // Invited: account creation goes through.
  const ok = await magicLinkVerify(app, stub, "invited@example.com");
  assert.equal(ok.status, 200);
  const created = await first(db, "SELECT * FROM core_users WHERE email = ?", "invited@example.com");
  assert.ok(created, "invited user was created with signups off");

  // Not invited: refused exactly as before the invites build.
  const refused = await magicLinkVerify(app, stub, "stranger@example.com");
  assert.equal(refused.status, 403);
  assert.equal(JSON.parse(refused.text).error.code, "signups_disabled");
  assert.equal(await first(db, "SELECT id FROM core_users WHERE email = ?", "stranger@example.com"), null);
});

test("magic-link signup spends the pending invite; the invite URL is then dead (#147)", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["joined@example.com", "other@example.com"]);
  const joinedToken = inviteTokenFrom(inviteEmails(stub)[0]);
  const otherToken = inviteTokenFrom(inviteEmails(stub)[1]);

  const verified = await magicLinkVerify(app, stub, "joined@example.com");
  assert.equal(verified.status, 200);
  const user = await first(db, "SELECT id FROM core_users WHERE email = ?", "joined@example.com");

  const spent = await first(db, "SELECT * FROM core_invites WHERE email = ?", "joined@example.com");
  assert.ok(spent.accepted_at !== null, "invite is marked accepted");
  assert.equal(spent.accepted_user_id, user.id);
  const listed = await client.req("GET", "/api/v1/admin/invites", { session: adminSession });
  assert.equal(listed.json.invites.find((i) => i.email === "joined@example.com").status, "accepted");

  // The invite URL no longer signs anyone in: both endpoints show the
  // generic invalid page and no session cookie is issued.
  const landing = await raw(app, "GET", `/invite/${joinedToken}`);
  assert.equal(landing.status, 400);
  const accept = await raw(app, "POST", `/invite/${joinedToken}/accept`);
  assert.equal(accept.status, 400);
  assert.equal(accept.headers.get("set-cookie"), null);

  // Another email's invite is untouched.
  const other = await first(db, "SELECT accepted_at FROM core_invites WHERE email = ?", "other@example.com");
  assert.equal(other.accepted_at, null);
  assert.equal((await raw(app, "GET", `/invite/${otherToken}`)).status, 200);
});

test("magic-link sign-in by an existing account also spends a leftover pending invite (#147)", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["early2@example.com"]);
  const token = inviteTokenFrom(inviteEmails(stub)[0]);
  const early = await createUser(db, { name: "Early2", email: "early2@example.com" });

  assert.equal((await magicLinkVerify(app, stub, "early2@example.com")).status, 200);
  const invite = await first(db, "SELECT * FROM core_invites WHERE email = ?", "early2@example.com");
  assert.equal(invite.accepted_user_id, early.id);
  assert.equal((await raw(app, "POST", `/invite/${token}/accept`)).status, 400);
});

test("a revoked or expired invite is left as it was by magic-link signup (#147)", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["rev@example.com", "exp@example.com"]);
  await run(db, "UPDATE core_invites SET revoked_at = ? WHERE email = ?", new Date().toISOString(), "rev@example.com");
  await run(db, "UPDATE core_invites SET expires_at = ? WHERE email = ?", "2000-01-01T00:00:00.000Z", "exp@example.com");
  assert.equal((await client.req("PATCH", "/api/v1/admin/settings", {
    session: adminSession, body: { signups_enabled: true } })).status, 200);

  // Both sign-ins must succeed (signups are open), or the spend step
  // is never reached and the assertion below would pass vacuously.
  assert.equal((await magicLinkVerify(app, stub, "rev@example.com")).status, 200);
  assert.equal((await magicLinkVerify(app, stub, "exp@example.com")).status, 200);
  const rows = await all(db, "SELECT email, accepted_at, revoked_at FROM core_invites WHERE email IN ('rev@example.com','exp@example.com') ORDER BY email");
  assert.ok(rows.every((r) => r.accepted_at === null), "neither dead invite is marked accepted");
});

test("batch: mixed outcomes are per-email and independent", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await createUser(db, { name: "Member", email: "member@example.com" });

  // Pre-invite one address so the batch meets a pending invite.
  await inviteViaApi(client, adminSession, ["pending@example.com"]);
  const sentBefore = inviteEmails(stub).length;

  const r = await client.req("POST", "/api/v1/admin/invites", {
    session: adminSession,
    body: {
      emails: ["new@example.com", "PENDING@example.com", "member@example.com", "not-an-email"],
      note: "family",
    },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.results, [
    { email: "new@example.com", outcome: "sent" },
    { email: "pending@example.com", outcome: "resent" },
    { email: "member@example.com", outcome: "already_registered" },
    { email: "not-an-email", outcome: "invalid_email" },
  ]);
  // sent + resent emailed; already_registered and invalid did not.
  assert.equal(inviteEmails(stub).length, sentBefore + 2);
  // The resent path revoked the original pending invite.
  const rows = await all(db, "SELECT * FROM core_invites WHERE email = ? ORDER BY created_at", "pending@example.com");
  assert.equal(rows.length, 2);
  assert.ok(rows[0].revoked_at !== null, "original invite revoked by the resend");
  assert.equal(rows[1].revoked_at, null);
  assert.equal(rows[1].note, "family");
});

test("batch: a duplicate email inside one batch takes the resent path", async () => {
  const stub = emailStub();
  const { db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);

  const results = await inviteViaApi(client, adminSession, ["dup@example.com", "Dup@Example.com"]);
  assert.deepEqual(results, [
    { email: "dup@example.com", outcome: "sent" },
    { email: "dup@example.com", outcome: "resent" },
  ]);
  assert.equal(inviteEmails(stub).length, 2, "both occurrences emailed");
  const rows = await all(db, "SELECT * FROM core_invites WHERE email = ?", "dup@example.com");
  assert.equal(rows.length, 2);
  const pending = rows.filter((r) => r.revoked_at === null && r.accepted_at === null);
  assert.equal(pending.length, 1, "exactly one live invite remains");
});

test("batch: over 100 emails is a 400 for the whole request; malformed bodies are 400", async () => {
  const stub = emailStub();
  const { db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);

  const emails = Array.from({ length: 101 }, (_, i) => `user${i}@example.com`);
  const tooBig = await client.req("POST", "/api/v1/admin/invites", { session: adminSession, body: { emails } });
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.json.error.code, "validation_error");
  assert.equal((await all(db, "SELECT COUNT(*) AS n FROM core_invites"))[0].n, 0, "nothing was created");

  const empty = await client.req("POST", "/api/v1/admin/invites", { session: adminSession, body: { emails: [] } });
  assert.equal(empty.status, 400);
  const notArray = await client.req("POST", "/api/v1/admin/invites", { session: adminSession, body: { emails: "a@example.com" } });
  assert.equal(notArray.status, 400);
});

test("invite email: right link, subject, and expiry text; only the hash is stored", async () => {
  const stub = emailStub();
  const { db, client } = await setup({ env: stub });
  const { session: adminSession, user: admin } = await makeAdmin(db);

  await inviteViaApi(client, adminSession, ["friend@example.com"], "family");
  const msgs = inviteEmails(stub);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].to, "friend@example.com");
  assert.equal(msgs[0].from.email, "auth@txe.app");
  const token = inviteTokenFrom(msgs[0]);
  assert.ok(msgs[0].text.includes(`https://toolbox.txe.app/invite/${token}`));
  assert.ok(msgs[0].text.includes("expires in 30 days"));
  assert.ok(msgs[0].text.includes("personal to friend@example.com"));

  const rows = await all(db, "SELECT * FROM core_invites WHERE email = ?", "friend@example.com");
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, token);
  assert.equal(rows[0].token_hash, await sha256Hex(token));
  assert.equal(rows[0].note, "family");
  assert.equal(rows[0].created_by, admin.id);
  const ttlMs = Date.parse(rows[0].expires_at) - Date.parse(rows[0].created_at);
  assert.equal(ttlMs, 30 * 24 * 60 * 60 * 1000, "30-day expiry");
});

test("invite email: 'Set up with your AI' links in both parts (#156)", async () => {
  const stub = emailStub();
  const { db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);

  await inviteViaApi(client, adminSession, ["friend@example.com"], "family");
  const msgs = inviteEmails(stub);
  assert.equal(msgs.length, 1);
  assert.ok(msgs[0].text.includes("Fastest way in: let your AI set it up"), "text part has the heading");
  assert.ok(msgs[0].html.includes("Fastest way in: let your AI set it up"), "HTML part has the heading");
  for (const { name, url } of SETUP_LINKS) {
    assert.ok(msgs[0].text.includes(`${name}: ${url}`), `text part carries the raw ${name} URL`);
    assert.ok(msgs[0].html.includes(`href="${url}"`), `HTML part links ${name} with its built href`);
    assert.ok(msgs[0].html.includes(`Set up with ${name}`), `HTML part labels the ${name} link`);
  }
  assert.ok(msgs[0].text.includes(SETUP_MUSE_LINE), "text part carries the Muse instruction line");
  // The HTML part presents the bare payload in a monospace, boxed
  // block so it is easy to select and copy into Muse (#156).
  assert.ok(msgs[0].html.includes(SETUP_MUSE_PAYLOAD), "HTML part carries the Muse payload");
  const boxAt = msgs[0].html.indexOf("border: 1px solid #d0d7de");
  assert.ok(boxAt !== -1 && msgs[0].html.includes("monospace"), "HTML part boxes the Muse payload");
  assert.ok(boxAt < msgs[0].html.indexOf(SETUP_MUSE_PAYLOAD), "the payload sits inside the boxed block");
  // The manual path stays: the accept link is still in both parts.
  const token = inviteTokenFrom(msgs[0]);
  assert.ok(msgs[0].html.includes(`https://toolbox.txe.app/invite/${token}`), "HTML part keeps the accept link");
});

test("accept: creates the account and session, marks the invite, enables calories", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["newbie@example.com"]);
  const token = inviteTokenFrom(inviteEmails(stub)[0]);

  const landing = await raw(app, "GET", `/invite/${token}`);
  assert.equal(landing.status, 200);
  assert.ok(landing.text.includes("You've been invited to Toolbox"));
  assert.ok(landing.text.includes("newbie@example.com"));
  assert.ok(landing.text.includes("Accept invite and sign in"));

  const accept = await raw(app, "POST", `/invite/${token}/accept`);
  assert.equal(accept.status, 302);
  assert.equal(accept.headers.get("location"), "/account?notice=invite-welcome");
  const cookie = /__Host-tb_session=([^;]+)/.exec(accept.headers.get("set-cookie") ?? "");
  assert.ok(cookie, "a session cookie was set");

  const user = await first(db, "SELECT * FROM core_users WHERE email = ?", "newbie@example.com");
  assert.ok(user);
  assert.equal(user.name, "newbie");
  const invite = await first(db, "SELECT * FROM core_invites WHERE email = ?", "newbie@example.com");
  assert.ok(invite.accepted_at !== null);
  assert.equal(invite.accepted_user_id, user.id);
  const cal = await first(db, "SELECT enabled FROM core_user_tools WHERE user_id = ? AND tool_key = 'calories'", user.id);
  assert.equal(cal?.enabled, 1, "calories enabled by default for the new account");

  // The session works: /account renders with the welcome notice.
  const account = await raw(app, "GET", "/account?notice=invite-welcome", {
    headers: { cookie: `__Host-tb_session=${cookie[1]}` },
  });
  assert.equal(account.status, 200);
  assert.ok(account.text.includes("Welcome to Toolbox"));

  // Accepted tokens are dead at both endpoints.
  const again = await raw(app, "POST", `/invite/${token}/accept`);
  assert.equal(again.status, 400);
  const landingAgain = await raw(app, "GET", `/invite/${token}`);
  assert.equal(landingAgain.status, 400);
});

test("accept: an existing account is signed in and marked, never duplicated", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  const existing = await createUser(db, { name: "Member", email: "member2@example.com" });

  // Inviting a registered email via the batch reports already_registered,
  // so issue this invite directly in the DB state the resend path would
  // leave: a pending invite created before the account existed is not
  // reachable that way — create the invite first, then the account.
  const results = await inviteViaApi(client, adminSession, ["early@example.com"]);
  assert.equal(results[0].outcome, "sent");
  const early = await createUser(db, { name: "Early", email: "early@example.com" });
  const token = inviteTokenFrom(inviteEmails(stub)[0]);

  const accept = await raw(app, "POST", `/invite/${token}/accept`);
  assert.equal(accept.status, 302);
  assert.equal(accept.headers.get("location"), "/account?notice=invite-existing");
  const invite = await first(db, "SELECT * FROM core_invites WHERE email = ?", "early@example.com");
  assert.equal(invite.accepted_user_id, early.id);
  const users = await all(db, "SELECT * FROM core_users WHERE email = ?", "early@example.com");
  assert.equal(users.length, 1, "no duplicate account");
  assert.ok(existing.id !== early.id);
});

test("expired, revoked, and unknown tokens get one identical error page at both endpoints", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["expired@example.com", "revoked@example.com"]);
  const msgs = inviteEmails(stub);
  const expiredToken = inviteTokenFrom(msgs[0]);
  const revokedToken = inviteTokenFrom(msgs[1]);

  await run(db, "UPDATE core_invites SET expires_at = ? WHERE email = ?",
    new Date(Date.now() - 1000).toISOString(), "expired@example.com");
  const list = await client.req("GET", "/api/v1/admin/invites", { session: adminSession });
  const revokedRow = list.json.invites.find((i) => i.email === "revoked@example.com");
  const del = await client.req("DELETE", `/api/v1/admin/invites/${revokedRow.id}`, { session: adminSession });
  assert.equal(del.status, 200);

  const pages = [];
  for (const t of [expiredToken, revokedToken, "inv_0000000000000000000000000000000000000000000000000000000000000000"]) {
    const landing = await raw(app, "GET", `/invite/${t}`);
    assert.equal(landing.status, 400);
    pages.push(landing.text);
    const accept = await raw(app, "POST", `/invite/${t}/accept`);
    assert.equal(accept.status, 400);
    pages.push(accept.text);
  }
  for (const p of pages) assert.equal(p, pages[0], "no oracle detail distinguishing the cases");
  assert.ok(pages[0].includes("Invite link invalid or expired"));
});

test("revoke: pending revokes and lists as revoked; accepted is a 409", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["gone@example.com", "joined@example.com"]);
  const msgs = inviteEmails(stub);

  let list = await client.req("GET", "/api/v1/admin/invites", { session: adminSession });
  assert.equal(list.status, 200);
  const gone = list.json.invites.find((i) => i.email === "gone@example.com");
  assert.equal(gone.status, "pending");

  const del = await client.req("DELETE", `/api/v1/admin/invites/${gone.id}`, { session: adminSession });
  assert.equal(del.status, 200);
  list = await client.req("GET", "/api/v1/admin/invites", { session: adminSession });
  assert.equal(list.json.invites.find((i) => i.email === "gone@example.com").status, "revoked");

  // Accept the other invite, then revoking it must be a 409.
  const joinedToken = inviteTokenFrom(msgs[1]);
  const accept = await raw(app, "POST", `/invite/${joinedToken}/accept`);
  assert.equal(accept.status, 302);
  const joined = list.json.invites.find((i) => i.email === "joined@example.com");
  const delAccepted = await client.req("DELETE", `/api/v1/admin/invites/${joined.id}`, { session: adminSession });
  assert.equal(delAccepted.status, 409);
  assert.equal(delAccepted.json.error.code, "invite_already_accepted");

  const missing = await client.req("DELETE", "/api/v1/admin/invites/no-such-id", { session: adminSession });
  assert.equal(missing.status, 404);
});

test("resend: fresh token replaces the old one; resending an accepted invite is a 409", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["friend2@example.com"], "coworker");
  const firstToken = inviteTokenFrom(inviteEmails(stub)[0]);

  const list = await client.req("GET", "/api/v1/admin/invites", { session: adminSession });
  const original = list.json.invites.find((i) => i.email === "friend2@example.com");

  const resend = await client.req("POST", `/api/v1/admin/invites/${original.id}/resend`, { session: adminSession, body: {} });
  assert.equal(resend.status, 200);
  assert.equal(resend.json.outcome, "resent");
  assert.notEqual(resend.json.invite.id, original.id);
  assert.equal(resend.json.invite.note, "coworker", "the note carries over");

  const msgs = inviteEmails(stub);
  assert.equal(msgs.length, 2);
  const secondToken = inviteTokenFrom(msgs[1]);
  assert.notEqual(secondToken, firstToken);

  const oldLanding = await raw(app, "GET", `/invite/${firstToken}`);
  assert.equal(oldLanding.status, 400, "the old link is dead");
  const accept = await raw(app, "POST", `/invite/${secondToken}/accept`);
  assert.equal(accept.status, 302, "the fresh link works");

  const resendAccepted = await client.req("POST", `/api/v1/admin/invites/${resend.json.invite.id}/resend`, { session: adminSession, body: {} });
  assert.equal(resendAccepted.status, 409);
});

test("admin matrix: anonymous 401 and non-admin 404 on every invite endpoint", async () => {
  const stub = emailStub();
  const { db, client, users } = await setup({ env: stub });
  const admin = await makeAdmin(db);
  const { session: adminSession } = admin;
  const aSession = await sessionCookie(db, users.a.id);
  await inviteViaApi(client, adminSession, ["someone@example.com"]);
  const list = await client.req("GET", "/api/v1/admin/invites", { session: adminSession });
  const id = list.json.invites[0].id;

  const attempts = [
    ["POST", "/api/v1/admin/invites", { emails: ["x@example.com"] }],
    ["GET", "/api/v1/admin/invites", undefined],
    ["DELETE", `/api/v1/admin/invites/${id}`, undefined],
    ["POST", `/api/v1/admin/invites/${id}/resend`, {}],
  ];
  for (const [method, path, body] of attempts) {
    const anon = await client.req(method, path, { body });
    assert.equal(anon.status, 401, `${method} ${path} anonymous`);
    const nonAdmin = await client.req(method, path, { session: aSession, body });
    assert.equal(nonAdmin.status, 404, `${method} ${path} non-admin`);
    const viaBearer = await client.req(method, path, { token: admin.token, body });
    assert.equal(viaBearer.status, 401, `${method} ${path} admin's bearer token is refused`);
  }
});

test("invite endpoints: the per-client public budget (#89) replaces the removed in-memory limiter (#65)", async (t) => {
  t.after(() => setThrottleClock(null));
  const { app } = await setup({ env: emailStub() });
  // Pinned so a minute boundary cannot fall inside the loop.
  setThrottleClock(() => Date.UTC(2026, 11, 5, 12, 0, 30));
  const ip = { "cf-connecting-ip": "198.51.100.9" };
  for (let i = 0; i < PUBLIC_LIMIT; i++) {
    const res = await raw(app, "POST", "/invite/inv_deadbeef/accept", { headers: ip });
    assert.equal(res.status, 400, `attempt ${i + 1}: a generic invalid-link page`);
  }
  const over = await raw(app, "GET", "/invite/inv_deadbeef", { headers: ip });
  assert.equal(over.status, 429, "the budget is shared by both invite endpoints");
  const other = await raw(app, "GET", "/invite/inv_deadbeef", { headers: { "cf-connecting-ip": "198.51.100.10" } });
  assert.equal(other.status, 400, "another client is unaffected");
});

async function inviteViaApiStatus(client, adminSession, emails) {
  const r = await client.req("POST", "/api/v1/admin/invites", { session: adminSession, body: { emails } });
  return r.status;
}

test("token URLs (#66): the app's own logs never contain an invite or magic-link token", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { session: adminSession } = await makeAdmin(db);

  // Capture starts before invite issuance: the send path is the only
  // code that prints links, so it must be inside the window.
  const lines = [];
  const orig = Object.fromEntries(["log", "info", "warn", "error", "debug", "trace"].map((k) => [k, console[k]]));
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(util.format(...a));
  const statuses = [];
  let inviteToken;
  let magicToken;
  try {
    statuses.push(["invite issue", (await inviteViaApiStatus(client, adminSession, ["logs@example.com"])), 200]);
    inviteToken = inviteTokenFrom(inviteEmails(stub)[0]);
    statuses.push(["landing", (await raw(app, "GET", `/invite/${inviteToken}`)).status, 200]);
    statuses.push(["accept", (await raw(app, "POST", `/invite/${inviteToken}/accept`)).status, 302]);
    statuses.push(["landing after accept", (await raw(app, "GET", `/invite/${inviteToken}`)).status, 400]);
    statuses.push(["magic-link request",
      (await raw(app, "POST", "/auth/magic-link", { body: { email: "logs@example.com" } })).status, 200]);
    magicToken = /token=(ml_[0-9a-f]+)/.exec(magicLinkEmails(stub).at(-1).text)[1];
    statuses.push(["verify GET", (await raw(app, "GET", `/auth/verify?token=${magicToken}`)).status, 200]);
    const json = { body: { token: magicToken }, headers: { accept: "application/json" } };
    statuses.push(["verify POST", (await raw(app, "POST", "/auth/verify", json)).status, 200]);
    statuses.push(["verify POST again", (await raw(app, "POST", "/auth/verify", json)).status, 400]);
  } finally {
    Object.assign(console, orig);
  }

  // Every step must have run its success or refusal path, or the
  // absence checks below would pass vacuously.
  for (const [step, got, want] of statuses) assert.equal(got, want, step);

  for (const token of [inviteToken, magicToken]) {
    assert.ok(!lines.some((l) => l.includes(token)), "no console output carries the token");
    assert.ok(!lines.some((l) => /\b(inv|ml)_[0-9a-f]{16,}/.test(l)), "no console output carries any token");
    // Page routes are not request-logged today; this only trips if that
    // is widened to log URLs.
    const rows = await all(db, "SELECT * FROM core_request_log");
    assert.ok(!JSON.stringify(rows).includes(token), "core_request_log carries no token");
  }
});

test("admin page: the Invites section renders with the gating copy and batch form", async () => {
  const stub = emailStub();
  const { app, db, client } = await setup({ env: stub });
  const { user: admin, session: adminSession } = await makeAdmin(db);
  await inviteViaApi(client, adminSession, ["listed@example.com"], "family");

  const { token: sessionToken } = await createSession(db, admin.id);
  const page = await raw(app, "GET", "/admin", { headers: { cookie: `__Host-tb_session=${sessionToken}` } });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes("<h2>Invites</h2>"));
  assert.ok(page.text.includes("Invites always work"));
  assert.ok(page.text.includes('id="invite-emails"'));
  assert.ok(page.text.includes("listed@example.com"));
  assert.ok(page.text.includes("family"));
});
