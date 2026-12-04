# Entitlements v1: Invites — Build Report (issue #15)

Built to `ENTITLEMENTS_SPEC.md` on branch `invites`. The waitlist half
of issue #15 (plarea.dev) and everything Stripe remain out of scope;
the issue stays open for them.

## What shipped

- **Migration `0009_invites.sql`** — `core_invites` exactly as specced
  (uuid id, normalized email, SHA-256 `token_hash` only, nullable note,
  `created_by`, `created_at`, `expires_at`, `accepted_at`,
  `accepted_user_id`, `revoked_at`; indexes on email and token_hash).
  Status is derived from the timestamps, never stored.
- **`src/core/invites.js`** — issuance, the admin API, the public
  landing/accept handlers, and the invite email (via the existing
  `send_email` binding from auth@txe.app; subject "You're invited to
  Toolbox", link, personal-to note, 30-day expiry, text + minimal HTML
  modeled on the magic-link email).
- **Admin API** (admin-only; non-admin 404, anonymous 401, session
  writes keep the X-Toolbox-Page rule via the existing admin dispatch):
  - `POST /api/v1/admin/invites` — batch, per-email outcomes
    (`sent` / `resent` / `already_registered` / `invalid_email`),
    cap 100 per batch (over → 400 for the whole request).
  - `GET /api/v1/admin/invites` — newest first, derived status.
  - `DELETE /api/v1/admin/invites/:id` — revoke; accepted → 409.
  - `POST /api/v1/admin/invites/:id/resend` — revoke-and-replace for
    one invite; the note carries over.
- **Public acceptance** — `GET /invite/:token` landing page in the
  shared design system (invited email shown, one accept button);
  `POST /invite/:token/accept` find-or-creates the account (calories
  enabled for brand-new accounts, same as magic-link creation), claims
  the invite atomically, starts a session, and lands on `/account`
  with a notice (`invite-welcome` / `invite-existing`; notice support
  added to `account-page.js`). Accepted tokens are dead: reuse gets
  the one generic error page that unknown, expired, and revoked
  tokens also get, at both endpoints.
- **`/admin` Invites section** — gating-rule copy as specced, batch
  form (textarea, one email per line or comma-separated, plus optional
  note), per-email outcome list after submit, and the invites table
  (email, status tag, note, sent, expires, accepted) with Resend and
  Revoke (with confirm) on pending rows.

## The gating rule, as implemented

At magic-link verify — the one place accounts come into existence —
creation for a new email is allowed when **either** `signups_enabled`
is `"true"` **or** a pending invite exists for that email (not
accepted, not revoked, `expires_at` in the future). Otherwise the
refusal is byte-for-byte the pre-existing one (403 `signups_disabled`,
same page/JSON, no enumeration change). Existing users never reach
the check. The meaning of `signups_enabled` is unchanged, and the
verify path does **not** consume the invite: it stays pending until
accepted through its own link (which is what records
`accepted_user_id`), revoked, or expired. The predicate is inlined in
`magic-links.js` with a comment pointing here, because `invites.js`
imports helpers from `magic-links.js` and a return import would close
a cycle.

## Within-batch duplicates: the resent path

Duplicates are **not** deduped. The batch processes emails
sequentially, so a second occurrence of an address meets the pending
invite its first occurrence just created and takes the normal "resent"
path: the first token is revoked, a fresh token and expiry are issued,
and a second email is sent. The invitee ends with exactly one live
link — the latest email's. Outcomes read `sent` then `resent`, using
only the four specced outcome values. (Two emails is the cost; a
distinct "duplicate" outcome would have invented a fifth value the
spec's outcome list does not include.)

## Deviations and judgment calls

1. **`handleAdminApi` gained an `env` parameter** (app.js call site
   updated). The admin dispatch previously received no env, and invite
   issuance needs it for the EMAIL binding and the link base URL. No
   behavior change for existing endpoints.
2. **Accept-endpoint rate limiting is an in-memory, per-isolate,
   per-IP counter** (100 attempts/hour across both public invite
   endpoints, then a plain 429 page). The spec says "like other auth
   surfaces": the only DB-counted precedent is magic-link *requests*,
   which create a row per request to count; magic-link *verify* — the
   closest analog — has no limiter, and invite tokens are 256-bit
   random values, so this is defense in depth against scanning, not
   the primary control. No schema was added for it.
3. **Single-resend edge cases the spec leaves open**: resending an
   invite whose email has since registered returns 409
   `already_registered` (no email sent), mirroring the batch outcome;
   the success body is `{ ok, outcome: "resent", invite }`. Revoking
   an already-revoked invite is an idempotent 200 (the spec pins only
   accepted → 409).
4. **Invite acceptance promotes admin on an `ADMIN_EMAIL` match**,
   exactly as magic-link verify does (`promoteAdminIfMatches`). The
   spec doesn't mention it; leaving it out would have made an invited
   owner-email account silently non-admin until its next magic-link
   sign-in.
5. **Admin page batch outcomes survive the post-submit reload via
   `sessionStorage`**, so the results list renders above a fresh
   invites table (the table is server-rendered). Resend/Revoke reload
   directly. One small addition to the shared stylesheet: a `textarea`
   rule in the same design tokens (the batch form is the first
   textarea in the product).
6. **Invite tokens carry an `inv_` prefix**, parallel to `ml_` /
   `tb_` / `ts_`, so log lines and emails are self-describing.
7. **Noted, not changed**: account deletion (issue #26) does not touch
   `core_invites`. An accepted invite's `accepted_user_id` and an
   admin's `created_by` are the owner's invite history rather than the
   deleted user's data store; flagging in case Tyler wants deletion to
   scrub them too.

## Tests

156 passing / 0 failing — 143 pre-existing, all green, plus 13 new in
`tests/invites.test.js`: the signup gate (invited creates, uninvited
refused, with signups off), mixed-batch outcomes, within-batch
duplicate → resent, the 100 cap and malformed bodies, email content
and hash-only storage, accept creating account + session with
calories enabled, accept for an existing account, identical refusal
pages for expired/revoked/unknown at both endpoints, revoke rules
(pending 200, accepted 409), resend semantics, the admin
401/404 matrix on all four endpoints, the per-IP rate limit, and the
/admin Invites section rendering. Also smoke-tested over real HTTP
via the local dev server (`/` 200, bogus invite landing/accept 400
with the generic page, `/health` 200).

No dashboard changes, no new secrets, and no live settings were
touched — `signups_enabled` in production remains whatever it was.
