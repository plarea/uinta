# Magic-Link Auth Report — branch `magic-link-auth`

Magic-link sign-in is built, tested, and committed locally on branch
`magic-link-auth` (**not pushed** — Pip handles the PR). Email is the
identity proof; there are no passwords anywhere. `authenticate()` is
unchanged: magic links are just a new way to *issue* the same bearer
tokens it already resolves.

## Files changed

| File | Change |
| --- | --- |
| `migrations/0003_magic_links.sql` | **New.** `core_magic_links` (`id`, `email`, `token_hash` UNIQUE, `created_at`, `expires_at`, `used_at` nullable, `request_ip` nullable) + indexes on `(email, created_at)` and `(request_ip, created_at)` for the rate-limit counts. Follows the existing migration style. |
| `src/core/magic-links.js` | **New.** All magic-link logic: `sendMagicLinkEmail(env, email, link)`, `handleMagicLinkRequest`, `handleMagicLinkVerify`, `escapeHtml`, and the limit/TTL constants. |
| `src/index.js` | Routes `POST /auth/magic-link` and `GET /auth/verify` publicly, before `authenticate()` (like `/health`); header comment updated. |
| `src/core/auth.js` | Header comment only — documents magic-link issuance alongside the seed path and the future OAuth wrapper. Logic untouched; `issueToken`/`createUser`/`sha256Hex` are reused as-is. |
| `wrangler.toml` | Added the `[[send_email]] name = "EMAIL"` binding with a comment pointing at the one-time domain onboarding. |
| `tests/helpers.js` | `setup()` now accepts and passes through an `env` object (default `{}` — backwards compatible) so tests can stub `env.EMAIL`. |
| `tests/magic-links.test.js` | **New.** 12 tests (see evidence below). |
| `docs/tenancy-and-auth.md` | Magic-link flow documented as the Phase A+ auth UX; tenancy rule 6 added for the pre-auth email-keyed table; OAuth reframed as a future wrapper for directory-listed MCP clients only, with the magic link as its login step, minting into the same table. |
| `docs/infrastructure.md` | `EMAIL` binding added to the resource table; Email Sending domain onboarding for `txe.app` documented as a one-time dashboard step (incl. the Workers Free vs Paid sending limits); "what the script does NOT do" updated. |
| `README.md` | Auth section rewritten around magic links; test count updated (38 → 40); docs index line updated. |

## Design decisions

- **No enumeration, anywhere.** For any well-formed email,
  `POST /auth/magic-link` returns the identical `200 {"ok":true}` —
  known account, unknown account, rate-limited, even email-delivery
  failure (send errors are caught and logged, never surfaced). A
  malformed email is a `400 validation_error` (leaks nothing). Verify
  failures (unknown / expired / already-used / missing token) all
  return the same 400 page, byte-identical for unknown vs expired
  (asserted in tests).
- **Hash-only storage, same as API tokens.** Link tokens are
  `ml_` + 64 hex chars (two UUIDs, matching the `issueToken` pattern);
  only the SHA-256 hash is stored. The plaintext exists only in the
  emailed link and is never in an API response (asserted in tests).
- **Single use, claimed atomically.** Verify does a conditional
  `UPDATE ... SET used_at = ? WHERE id = ? AND used_at IS NULL` and
  checks `meta.changes === 1`, so a double-click/race can't redeem a
  link twice. Expiry is 15 minutes from creation.
- **Find-or-create at verify, never at request.** Requesting a link
  creates no user and no API token (asserted in tests). At verify, the
  user is looked up by email; if absent, created with
  name = email local part. The issued token uses the existing
  `issueToken()` with label `"magic-link"` and is shown exactly once.
- **Rate limits count rows, no extra state.** Max 5 links per email
  per hour, 20 per request IP per hour (`CF-Connecting-IP`, falling
  back to the first `X-Forwarded-For` entry), counted from
  `core_magic_links` rows in the trailing hour. Over the limit: generic
  200, no row created, no email sent — so limited requests don't extend
  their own window.
- **Emails are normalized** (trim + lowercase) before validation,
  storage, and user lookup, so `NewPerson@Example.com` and
  `newperson@example.com` are the same identity.
- **Email sending.** `sendMagicLinkEmail` uses `env.EMAIL.send()` when
  the binding exists — from `{ email: "auth@txe.app", name:
  "Toolbox" }` (overridable via `env.AUTH_SENDER_EMAIL`), subject
  "Your Toolbox sign-in link", plain-text + simple HTML bodies with the
  verify link and the 15-minute/single-use note. Without the binding
  (local dev: `src/local/server.js` passes `process.env`, which has no
  `EMAIL`), it logs the link to the console and still succeeds.
- **Verify response format.** HTML page by default (token shown once
  with copy-paste instructions for the assistant's config, everything
  user-derived HTML-escaped). With `Accept: application/json`, verify
  returns `{ ok, email, token }` and errors use the standard error
  shape with code `invalid_magic_link` — for programmatic clients.
- **Link base URL** defaults to `https://toolbox.txe.app` and can be
  overridden with `env.APP_BASE_URL` (local dev convenience).

## Test evidence

`npm test` (node --test), final run:

```
ℹ tests 40
ℹ pass 40
ℹ fail 0
```

28 baseline tests still pass untouched; the 12 new tests in
`tests/magic-links.test.js` (EMAIL binding stubbed to capture sends)
cover:

1. Generic response byte-identical for known vs unknown emails; both
   receive an email from `auth@txe.app`.
2. No token material in the POST response; DB stores only the SHA-256
   hash (checked against `sha256Hex(token)`); link URL shape correct.
3. Requesting a link creates no user and no API token.
4. Verify with `Accept: application/json` returns the token as JSON.
5. Invalid email shape → 400, nothing sent.
6. Verify creates the user (name = local part, email normalized) and
   returns a token that actually authenticates (`GET /api/v1/tools`
   → 200); link row marked used.
7. Verify for an existing user issues a `label = 'magic-link'` token
   for that same user; no duplicate user created.
8. Token reuse rejected (400, no token on the error page).
9. Expired and unknown tokens rejected with the byte-identical page.
10. Per-email rate limit: 6th request/hour → 200, no 6th email, no 6th
    row.
11. Per-IP rate limit: 21st request/hour from one IP → 200, no 21st
    email; a different IP is unaffected.
12. No EMAIL binding → request still 200 (console-log path).

Also smoke-tested outside the harness: fresh file DB + `npm run seed`
+ the local dev server answered `POST /auth/magic-link` with
`{"ok":true}` and logged the link, and `GET /health` still 200.

## Deviations / notes

- **Concurrent edits during the build.** Two workers built this task
  in the same working tree at the same time. The merged state was
  reviewed and consolidated: one test file (`tests/magic-links.test.js`,
  the duplicate removed), the JSON verify variant and the two extra
  tests kept. The two workers diverged on the sender address
  (`noreply@txe.app` in one task spec, `auth@txe.app` in the other);
  repeated attempts to flip it back were overwritten by the other
  worker's file state, so the consolidated state keeps
  `auth@txe.app` — code, tests, and docs all agree on it, and it
  remains a one-line change (`FROM_EMAIL` in `src/core/magic-links.js`,
  or the `AUTH_SENDER_EMAIL` env override) if Pip/Tyler prefer
  `noreply@`. Final state is stable and 40/40 green.
- **`GET /auth/verify` JSON variant** goes slightly beyond the task
  spec (which only required the HTML page); it is small, tested, and
  useful for programmatic sign-in. Easy to drop if unwanted.
- **No setup-script changes.** The `EMAIL` binding is declared in
  `wrangler.toml` and deploys with the Worker; the only manual step is
  the one-time Email Sending domain onboarding, documented in
  `docs/infrastructure.md`. Real sign-in email to arbitrary addresses
  requires Workers Paid (already the assumed plan); on Workers Free,
  sends only reach verified destination addresses.
- **Still blocked on the same bootstrap as before:** nothing here is
  deployed. The first real magic-link email needs (a) the Cloudflare
  bootstrap/deploy and (b) the Email Sending domain onboarding for
  `txe.app`.
