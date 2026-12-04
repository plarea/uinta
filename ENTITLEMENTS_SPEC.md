# Entitlements v1: Invites (issue #15)

Tyler's direction 2026-12-04: invites are next, and the admin screen must let
him send batch invitations by email. This spec is the build contract. Follow
repo conventions (house error shape, hash-only tokens, admin surfaces are
REST + server-rendered page only, NEVER MCP tools; tests for everything).

## Model

Migration `0009_invites.sql`, table `core_invites`:
- id (uuid), email (normalized lowercase), token_hash (SHA-256 of the token,
  hash-only like magic links), note (nullable, admin's label e.g. "family"),
  created_by (admin user id), created_at, expires_at,
  accepted_at (nullable), accepted_user_id (nullable), revoked_at (nullable).
- Index on email and on token_hash.

Token: same generation as magic links. The invite link is
`https://toolbox.txe.app/invite/<token>`.

## Signup gating (the one behavior change)

At magic-link verify, account creation is allowed when EITHER:
- `signups_enabled` is true (open signups, current behavior), OR
- a valid invite exists for that email: pending (not accepted, not revoked,
  not expired).

Otherwise creation is refused exactly as today (403 `signups_disabled`,
no enumeration leak). Existing users are never affected.

Note the deliberate interaction, which the admin page copy must state
plainly: invites always work; open signups are a separate switch. Going
invite-only = turn open signups off in Settings; invites keep flowing.
Fully closed = signups off and no pending invites (plus service_paused for
emergencies). Do NOT change the meaning of signups_enabled.

## Invite acceptance

- GET /invite/:token — landing page in the shared design system: explains
  the invite ("You've been invited to Toolbox"), shows the invited email,
  one button: "Accept invite and sign in". Invalid/expired/revoked token →
  plain error page, no detail about which case.
- POST /invite/:token/accept — verifies the token, then:
  - If an account with that email exists: mark accepted (accepted_user_id =
    that account), start a session for it, land on /account with a notice
    that they already had an account.
  - Else: create the account (standard defaults: calories module enabled),
    mark accepted with the new user id, start a session, land on /account
    with a welcome notice pointing at Modules & tokens for connecting an
    assistant.
  - Single use: a second accept attempt on an accepted token signs the
    matching account in ONLY if a session flow can prove the email... no:
    keep it strict, accepted tokens are dead; the user uses a magic link.
- Rate-limit the accept endpoints like other auth surfaces.

## Admin API (admin-only, non-admin 404, anonymous 401; session writes need
the X-Toolbox-Page header; bearer accepted like other admin endpoints)

- POST /api/v1/admin/invites — body { emails: [..], note?: string }.
  Batch semantics: process each email independently, return per-email
  results: { email, outcome } where outcome is one of:
  - "sent" (new invite created and emailed)
  - "resent" (a pending invite existed: revoke it, issue a fresh token and
    expiry, email it)
  - "already_registered" (account exists; no email sent)
  - "invalid_email"
  The batch never fails wholesale for per-email problems. Cap a batch at
  100 emails; over that, 400 for the whole request.
- GET /api/v1/admin/invites — list, newest first, with status derived:
  pending | accepted | expired | revoked; include note, created_at,
  expires_at, accepted_at.
- DELETE /api/v1/admin/invites/:id — revoke a pending invite (accepted
  invites: 409, history stays).
- POST /api/v1/admin/invites/:id/resend — same as the batch "resent" path
  for one invite.
- Invite expiry: 30 days from issue, fixed for v1.

## Invite email

Sent via the existing Cloudflare send_email binding from auth@txe.app,
same sender machinery as magic links. Plain, short, factual (house style,
no marketing): subject "You're invited to Toolbox", body says who it's
for, what Toolbox is in one sentence, the link, the 30-day expiry, and
that the link is personal to that email address. Text + minimal HTML like
the magic-link email.

## Admin page UI (/admin)

New "Invites" section on /admin, shared design system:
- Batch form: textarea (one email per line or comma-separated), optional
  note field, "Send invites" button. After submit, show the per-email
  outcome list plainly (sent / resent / already registered / invalid).
- Invites table: email, status tag, note, sent, expires, accepted;
  per-row actions: Resend, Revoke (pending rows only), with a confirm on
  revoke.
- A line of copy near the section stating the gating rule (invites always
  work; open signups are the Settings switch) so future-Tyler doesn't have
  to remember it.

## Out of scope
- Waitlist on plarea.dev (separate property, later; issue #15 stays open
  for it), member-issued invites, Stripe/subscriptions, per-invite expiry
  choices, invite codes typed by hand (link only).

## Tests and acceptance
- Gating: signups off + valid invite → account created at magic-link
  verify; signups off + no invite → refused; signups on → unchanged.
- Batch: mixed batch returns the four outcomes correctly; duplicate email
  inside one batch handled (second occurrence = resent path or deduped,
  pick one and document it); >100 rejected.
- Lifecycle: accept creates account + session and marks accepted_user_id;
  accept for existing account; accepted token cannot be reused; expired
  and revoked tokens refused at both the landing and accept endpoints;
  revoke of accepted invite → 409.
- Admin matrix: non-admin 404, anonymous 401 on all invite endpoints.
- Email: invite email is sent through the mail stub with the correct link
  and expiry text.
- Report: ENTITLEMENTS_REPORT.md in the PR — gating rule as implemented,
  batch dedupe choice, deviations with reasons.
