# Limited UX — Implementation Spec (issue #26)

Approved by Tyler 2026-12-04 from the "Toolbox UX Mockups" Space (slug
toolbox-ux-mockups). The mockup is the visual contract; this spec maps it to
real routes and APIs. Follow the repo's existing conventions (server-rendered
pages like /tools, /connect, /admin today; house error shape; tests for
everything).

## Design system (from the approved mockup — non-negotiable)

- System font stack only; monospace for data values (ids, tokens, figures).
- One accent: muted steel blue #3D5A80. Neutrals otherwise.
- 1px rules/borders instead of cards and shadows. Border radius 3px everywhere.
- Spacing rhythm: 8 / 16 / 24 / 32.
- Tables: aligned columns, tabular figures, row rules, consistent row height.
- Unified control heights for inputs and buttons.
- Light and dark mode both supported (follow the mockup's approach).
- FORBIDDEN (AI-app tells): gradients, glassmorphism, oversized rounded
  cards, decorative shadows, emoji icons, hero sections, glow palettes,
  marketing copy. Tone of copy: plain, factual, short.
- Extract the shared CSS into one place the pages share (a core stylesheet
  module or a single style block emitted by a shared layout helper — match
  whatever fits the codebase best) so /tools, /connect, /admin and the new
  pages stop drifting apart.

## Screens and routes

### 1. Landing + sign-in at `/`
- Root URL serves a real page (today it serves nothing useful): product name,
  two or three plain sentences about what Toolbox is, and the email sign-in
  form (the magic-link form that currently lives only on /connect).
- Submitting a valid email shows the "check your email" state with a resend
  option; invalid email shows an inline error. Reuse the existing magic-link
  request endpoint and its rate limits unchanged.
- Signed-in visitors (valid session cookie) instead see their email and links:
  Account, Modules & tokens, Admin (admins only), Sign out.
- Signups-disabled state: when signups_enabled=false, the form still works for
  existing users; do not leak whether an email has an account (existing
  no-enumeration behavior stands).

### 2. Account page at `/account` (session-gated; anonymous → redirect to `/`)
Tabs as in the mockup: Profile, Sessions, Billing, Delete account.
- Profile: email, account created date, account id, admin badge if admin.
  Data from a new endpoint GET /api/v1/account (session or bearer) returning
  { email, created_at, is_admin }. No email change in v1 (magic-link identity
  makes that a bigger flow; the page states the email plainly, no dead form).
- Sessions: list the user's sessions (created, last seen if tracked, current
  session marked), revoke an individual session, and "sign out everywhere"
  (revokes all sessions including current, then redirects to / signed out).
  New endpoints as needed: GET /api/v1/account/sessions,
  DELETE /api/v1/account/sessions/:id, POST /api/v1/account/sessions/revoke-all.
  Session rows must never expose the session token or its full hash.
  Page-initiated writes use the existing X-Toolbox-Page CSRF header pattern.
- Billing: static panel only. Shows the current plan state ("Free — invite
  beta" while entitlements are not built) and a line that subscription
  management will live here. NO Stripe, no fake buttons that do nothing:
  omit action buttons entirely rather than rendering dead ones.
- Delete account: typed-DELETE confirmation as in the mockup, then
  DELETE /api/v1/account: hard-deletes the user and ALL their data across
  core tables (tokens, sessions, magic links) and every module's tables
  (calories, tasks, maintenance), plus OAuth grants for the user if keyed by
  user id in KV (delete what is enumerable; if grants are not enumerable,
  document that limitation in the report). Ends the session, redirects to /
  with a plain "account deleted" notice. This is irreversible; tests must
  prove another tenant's data is untouched and the deleted user's token
  returns 401 afterwards.

### 3. Modules & tokens — restyle `/tools`
- Same functionality as today (module toggles, token list/create/revoke,
  token-paste and #token= fragment flows for connector setup — do not break
  the fragment behavior), restyled to the design system and the mockup's
  screen 3: toggles with status tags, token table (name, created, last used),
  create flow revealing the token once with a copy affordance.

### 4. Admin — restyle `/admin`
- Same data and endpoints as the shipped observability page, restyled to the
  mockup's screen 4 (stat grid, kill-switch toggles, per-module usage table,
  recent errors keyed by request id). No behavior changes.

### 5. `/connect`
- Keep every OAuth authorize behavior identical. Restyle the page chrome and
  the sign-in form to the design system so it no longer looks like a
  different product.

## Out of scope
- Stripe/billing actions, email change, per-token scopes, any module data
  UIs, the agent-generated-UI idea (#27). Do not rename existing routes.

## Tests and acceptance
- New tests for: GET /api/v1/account (auth matrix), sessions list/revoke/
  revoke-all (incl. cross-tenant 404 and current-session marking), account
  deletion cascade + post-delete 401 + tenant isolation, root page states
  (anonymous form, signed-in links, admin link only for admins).
- Full existing suite must stay green. Page HTML tests should assert the
  design-system markers that matter (shared stylesheet present, no inline
  style drift on restyled pages) only where cheap; behavior tests matter more.
- Report: UX_REPORT.md committed in the PR — routes changed, endpoints
  added, how deletion handles OAuth grants, deviations with reasons.
