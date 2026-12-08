# Toolbox — Agent Guide

This guide is for AI agents (and the people building agent integrations).
It describes what Toolbox is, how to connect, what you can call, and how
to advise your human about the system. Everything here is derived from
the running code; if this guide and the service disagree, the service is
right and the guide is a bug.

## What Toolbox is

Toolbox is an agent-first suite of small personal-admin modules —
calories, tasks, maintenance tracking, recipes, notes, and expenses — behind one MCP endpoint and
one REST API. The account belongs to the human; you connect to it. The
data lives in Toolbox, not in any one assistant, so when your human
switches assistants, the new one reconnects to the same endpoint and
picks up where you left off.

- MCP endpoint: `POST https://toolbox.txe.app/mcp`
- REST base: `https://toolbox.txe.app/api/v1`
- Health check (no auth): `GET https://toolbox.txe.app/health`
- This guide, as a page: `https://toolbox.txe.app/docs`

## Connect

Two ways in. Prefer OAuth when your client supports it; use a bearer
token when it does not.

### OAuth 2.1 (Sign in)

Toolbox is an OAuth 2.1 protected resource. The canonical resource is
the bare origin, `https://toolbox.txe.app`, so one grant covers both
`/mcp` and the REST API.

- Resource metadata (RFC 9728):
  `GET https://toolbox.txe.app/.well-known/oauth-protected-resource`
- Authorization endpoint: `/oauth/authorize`
- Token endpoint: `/oauth/token`
- Client registration: dynamic client registration at
  `/oauth/register`, and client ID metadata documents (CIMD) are
  accepted.
- Scopes: `toolbox` (required) and `offline_access` (refresh token —
  "stay signed in"). `toolbox` is what opens the API: a grant approved
  without it is refused on `/mcp` and every data route with
  `403 insufficient_scope` (and a `WWW-Authenticate` challenge asking
  to re-authorize). `offline_access` alone grants nothing.

An unauthenticated `POST /mcp` returns `401` with a `WWW-Authenticate`
challenge pointing at the resource metadata; that is where sign-in
starts. With a `tb_` token (or any bearer that is not an OAuth access
token), on `/api/v1/*` or `/mcp`, a client that fails authentication
many times in a minute (30) is answered `429 rate_limited` with
`Retry-After: 60` instead of `401`: wait, and fix the credential before
retrying. An OAuth access token always keeps its `401` (on `/mcp` with
its challenge), so an expired one can refresh, and a request with no
`Authorization` header is never answered `429`. What your human sees: they are sent to Toolbox to sign in with
a magic link (see below), then shown a consent page naming your client
and listing the modules they currently have enabled. They approve or
deny; on approve, your client receives its token. Module enablement —
not the OAuth grant — is the permission layer: the grant acts as the
human, through whichever modules are enabled.

An OAuth token is a **data-plane** credential only: it reaches `/mcp`,
the module REST routes (`/api/v1/<module>/...`), `GET /api/v1/tools`,
`GET /api/v1/modules` and `GET /api/v1/flags`. It cannot create or
list API tokens, touch the account, turn modules on or off, or use any
admin endpoint; those refuse it (`401`).

### Bearer token (fallback)

A human can create a personal API token and paste it into your
connector configuration as `Authorization: Bearer <token>`:

- Tokens start with `tb_`, are shown **exactly once** at creation, and
  only their SHA-256 hash is stored server-side.
- The human creates and revokes tokens while signed in, at `/tools`
  or `/connect`. The API equivalent is `POST /api/v1/tokens` with an
  optional `label` (1–80 characters); `GET /api/v1/tokens` lists them
  and `DELETE /api/v1/tokens/<id>` revokes one. These endpoints take
  the **browser session only**: a `tb_` token (or an OAuth token)
  cannot mint, list, or revoke tokens, so a leaked assistant token
  cannot spawn more of itself.
- A `tb_` token works wherever an OAuth token does, and nowhere else:
  the data plane (`/mcp`, the module REST routes, and the read
  endpoints `GET /api/v1/tools`, `/api/v1/modules`, `/api/v1/flags`).
  It cannot change module enablement, touch the account, or use the
  admin API.

### The /connect page

`/connect` is the human's account page and the landing spot for OAuth
sign-in: an unsigned-in visitor gets the email sign-in form, and the
authorize flow carries them back to the consent page after the email
round trip. Signed in, it shows their modules and tokens.

## The module model

Only the modules your human has enabled exist for you:

- `tools/list` returns only the tools of enabled modules. A module
  that is off contributes nothing — its tools are absent, not errored.
- Calling a tool whose module is off returns a JSON-RPC error
  (`-32602`): "tool module '<key>' is not enabled for this user". Its
  REST routes return `404` with code `tool_not_enabled`.
- Check state with `GET /api/v1/modules`: every module with `key`,
  `name`, `description`, `implemented`, this user's `enabled`, and
  `available` — false while the owner gates the module behind a
  `module:<key>` flag that resolves off for this user, in which case
  it cannot be enabled until the gate opens.
  (`GET /api/v1/tools` returns the same catalogue in shorter form.)
- The owner can additionally gate a module behind a **feature flag**
  named `module:<key>` (for example `module:tasks`). When such a flag
  exists, the module counts as enabled only for users the flag
  resolves on for; everyone else sees it exactly as if it were off —
  tools absent, REST routes `404 tool_not_enabled`. When no such flag
  exists, enablement is purely your human's toggle, as above.
- If a module you need is off, **tell your human** to enable it at
  `https://toolbox.txe.app/tools` (or `/connect`). Do not fail silently
  and do not work around it. Brand-new accounts get `calories` enabled
  by default; everything else starts off.

### Module catalog

Tool names below are the exact MCP names from the registry. REST and
MCP run the same handlers, so names, arguments, and return shapes
match across both surfaces.

List tools (`list_lists`, `list_tasks`, `list_assets`,
`get_asset_maintenance`, `list_recipes`, `list_notes`, `search_notes`,
`list_accounts`, `list_transactions`, `list_balance_snapshots`,
`list_recurring_streams`) are paginated: they accept `limit`
(default 50, max 200) and `cursor`, and return `next_cursor`. When
`next_cursor` is non-null there may be more results: call again
with `cursor` set to it to fetch the next page. Do not assume one
call returns everything.

#### calories — Calories

Log meals, search foods, and track calories and weight against daily
targets.

- MCP tools: `log_entry`, `get_today`, `get_range`, `search_food`,
  `log_weight`, `get_weights`, `undo_last`, `delete_entry`,
  `get_settings`, `update_target`
- REST: `POST /api/v1/entries`, `POST /api/v1/entries/undo-last`,
  `DELETE /api/v1/entries/<id>`, `GET /api/v1/today`,
  `GET /api/v1/range`, `GET /api/v1/foods/search`,
  `POST /api/v1/weights`, `GET /api/v1/weights`,
  `GET /api/v1/settings`, `PATCH /api/v1/settings`

#### tasks — Tasks

To-do lists and task tracking, with due-date views.

- MCP tools: `create_list`, `list_lists`, `create_task`, `list_tasks`,
  `update_task`, `delete_task`, `get_due`
- REST: `GET /api/v1/tasks/lists`, `POST /api/v1/tasks/lists`,
  `PATCH /api/v1/tasks/lists/<id>`, `DELETE /api/v1/tasks/lists/<id>`,
  `GET /api/v1/tasks/due`, `GET /api/v1/tasks`, `POST /api/v1/tasks`,
  `PATCH /api/v1/tasks/<id>`, `DELETE /api/v1/tasks/<id>`

#### maintenance — Maintenance

Maintenance reminders for a home, vehicles, and equipment: assets,
recurring tasks and one-off items, completion records, and mileage
readings. A one-off item is created with no `interval_value` /
`interval_unit` (both null in its shape): its `next_due` is its due
date, and recording maintenance against it completes it
(`completed_at` set, no new due date) instead of advancing a schedule.

- MCP tools: `create_asset`, `list_assets`, `get_asset`,
  `update_asset`, `delete_asset`, `create_maintenance_task`,
  `update_maintenance_task`, `delete_maintenance_task`,
  `get_asset_maintenance`, `record_maintenance`,
  `get_due_maintenance`, `record_mileage`, `get_mileage`
- REST: `POST /api/v1/maintenance/assets`,
  `GET /api/v1/maintenance/assets`,
  `GET /api/v1/maintenance/assets/<id>`,
  `PATCH /api/v1/maintenance/assets/<id>`,
  `DELETE /api/v1/maintenance/assets/<id>`,
  `GET /api/v1/maintenance/assets/<id>/maintenance`,
  `GET /api/v1/maintenance/assets/<id>/mileage`,
  `GET /api/v1/maintenance/due`, `POST /api/v1/maintenance/tasks`,
  `PATCH /api/v1/maintenance/tasks/<id>`,
  `DELETE /api/v1/maintenance/tasks/<id>`,
  `POST /api/v1/maintenance/records`, `POST /api/v1/maintenance/mileage`

#### recipes — Recipes

Store, find, and reuse recipes: title, source, servings or a yield
note, ingredients and instructions (arrays of strings), notes, and
optional per-serving nutrition (`nutrition_kcal`,
`nutrition_protein_g`, `nutrition_carbs_g`, `nutrition_fat_g`, with a
`nutrition_note` for the basis). `list_recipes` takes an optional `q`
title search; its case folding follows SQLite `LIKE` semantics, so it
is ASCII case-insensitive only. This module is rolling out behind a
feature flag, so it
may be unavailable even when listed in the catalogue.

- MCP tools: `create_recipe`, `get_recipe`, `list_recipes`,
  `update_recipe`, `delete_recipe`
- REST: `GET /api/v1/recipes`, `POST /api/v1/recipes`,
  `GET /api/v1/recipes/<id>`, `PATCH /api/v1/recipes/<id>`,
  `DELETE /api/v1/recipes/<id>`

#### notes — Notes

Free-form notes with a markdown body and tags, plus text search
across title, body, and tags. The module is rolling out behind the
`module:notes` feature flag: until the owner targets your human,
the module stays off even if it is enabled (see The module model).

- MCP tools: `create_note`, `list_notes`, `search_notes`,
  `get_note`, `update_note`, `delete_note`
- REST: `GET /api/v1/notes`, `POST /api/v1/notes`,
  `GET /api/v1/notes/<id>`, `PATCH /api/v1/notes/<id>`,
  `DELETE /api/v1/notes/<id>`; search is
  `GET /api/v1/notes?q=<text>`

#### expenses — Expenses

Accounts, transactions, balances, and recurring bills: the money
store. **Amounts are integer cents, signed from the account holder's
perspective**: negative is money out (spending, a payment out),
positive is money in (income, a refund). Balance snapshots store the
balance as the source reports it: funds in the account; for a credit
card or loan, the amount owed as a positive number.

An account has a name, a type (`checking`, `savings`, `credit_card`,
`loan`, `investment`, `cash`, `other`), an optional institution
label, and an optional `last4` — a masked label of exactly 4
alphanumeric characters. **Account numbers are never stored**;
anything longer than 4 characters is rejected.

Transactions are `manual` (logged with `create_transaction`) or
imported. **Imported rows are corrected by re-sync, never by hand**:
editing or deleting one returns `400 imported_read_only`. Data you
read elsewhere arrives through the import operations, under a
`source_name` you choose for where you read it, keyed on
`(source_name, external_id)` and enforced by a database unique index:
`import_transactions` upserts a batch (new keys create, changed keys
update in place or revive, identical keys are untouched) and
`removed_external_ids` soft-deletes what the source no longer reports;
the response counts `created` / `updated` / `removed` / `unchanged`,
so re-running the same sync reports every row unchanged and creates
nothing. `record_balance_snapshot` has the same import form (give
`source_name` and `external_id` together), and
`import_recurring_streams` syncs recurring streams the same way.
Request bodies are capped at 64 KiB, so split a large sync into
import batches that fit; each batch is atomic and idempotent, so
splitting loses nothing.

Mark a transaction between your human's own accounts with
`is_transfer: true`: `get_spending_summary` (totals by category over
a date range, split into spending and income) excludes transfers
unless `include_transfers` is set. `get_balances` returns the latest
snapshot per account; accounts a source has never reported appear with
null balance fields. The module is rolling out behind the
`module:expenses` feature flag: until the owner targets your human,
the module stays off even if it is enabled (see The module model).

- MCP tools: `create_account`, `list_accounts`, `get_account`,
  `update_account`, `delete_account`, `create_transaction`,
  `list_transactions`, `get_transaction`, `update_transaction`,
  `delete_transaction`, `import_transactions`,
  `record_balance_snapshot`, `get_balances`,
  `list_balance_snapshots`, `create_recurring_stream`,
  `list_recurring_streams`, `update_recurring_stream`,
  `delete_recurring_stream`, `import_recurring_streams`,
  `get_spending_summary`
- REST: `POST /api/v1/expenses/accounts`,
  `GET /api/v1/expenses/accounts`,
  `GET /api/v1/expenses/accounts/<id>`,
  `PATCH /api/v1/expenses/accounts/<id>`,
  `DELETE /api/v1/expenses/accounts/<id>`,
  `GET /api/v1/expenses/accounts/<id>/balance-snapshots`,
  `POST /api/v1/expenses/transactions`,
  `GET /api/v1/expenses/transactions`,
  `POST /api/v1/expenses/transactions/import`,
  `GET /api/v1/expenses/transactions/<id>`,
  `PATCH /api/v1/expenses/transactions/<id>`,
  `DELETE /api/v1/expenses/transactions/<id>`,
  `POST /api/v1/expenses/balance-snapshots`,
  `GET /api/v1/expenses/balances`,
  `POST /api/v1/expenses/recurring-streams`,
  `GET /api/v1/expenses/recurring-streams`,
  `POST /api/v1/expenses/recurring-streams/import`,
  `PATCH /api/v1/expenses/recurring-streams/<id>`,
  `DELETE /api/v1/expenses/recurring-streams/<id>`,
  `GET /api/v1/expenses/summary?from=<date>&to=<date>`

## Conventions you must know

- **Dates are America/Denver calendar days.** "Today", due dates, and
  daily totals all follow the America/Denver date, whatever your host's
  timezone is. Dates are `YYYY-MM-DD` strings.
- **Creates are idempotent.** The create operations in every
  module accept an `idempotency_key`. Repeating a call with the same
  key and the same payload returns the original result with
  `idempotent_replay: true` instead of creating a duplicate. Reusing a
  key with a *different* payload is a `409` (`idempotency_conflict`).
  Use a fresh key per logical operation and retry safely with the same
  one.
- **Deletes are soft.** Deleted entries, tasks, assets, recipes, notes, accounts, transactions, and recurring streams are marked
  deleted and stop appearing in reads; they are not instantly erased.
- **Tenancy is strict.** Every id belongs to one user. Another user's
  id returns `404`, exactly like an id that does not exist. Treat a
  `404` as "not yours / not there" and move on — never probe ids.
- **Be economical.** The tool list is deliberately small; return the
  favor. Batch reads (ranges, due views, lists) instead of chattering
  one call per item, and do not poll. Every call counts against your
  human's daily cap (below).
- **Feature flags are read-only for you.** `GET /api/v1/flags`
  returns your human's effective flags as `{ "flags": { "<key>":
  true|false } }` — every flag the owner has defined, resolved for
  this user (owner targeting can aim a flag at specific users,
  groups, or a percentage of users). Flags gate features, including
  whole modules (see The module model). Administration is
  **owner-only**: there is no MCP tool and no non-admin endpoint that
  creates or changes a flag, and agents never flip flags. If a
  feature your human expects is flag-gated off, tell them; only the
  owner can change it, from the admin page.

## Errors and limits

REST errors have one shape; the `request_id` is added to every error
the service returns:

```json
{ "error": { "code": "validation_error", "message": "...", "request_id": "..." } }
```

Over MCP, a tool-level failure comes back as a tool result with
`isError: true` whose text is that same error body. Protocol-level
problems (unknown method, unknown tool) come back as JSON-RPC errors.

**Quote the `request_id`** when you report a failure to your human or
the owner — it is the key that finds the exact request in the service
log.

| Status | Code(s) | What it means | What you do |
| --- | --- | --- | --- |
| 400 | `validation_error` | Malformed request or arguments. | Fix the call; do not retry it unchanged. |
| 401 | `unauthorized` | Missing, revoked, or unknown credential. On `/mcp` under OAuth this arrives as the sign-in challenge. | Start (or restart) sign-in; if a `tb_` token was revoked, your human must create a new one at `/tools`. |
| 403 | `signups_disabled` | Account creation refused at sign-in: open signups are off and the email has no invite. | Tell your human they need an invite from the owner (see Advising). Existing accounts are unaffected. |
| 404 | `route_not_found`, `tool_not_enabled`, `feature_not_available`, `*_not_found` | The route, module, feature, or id does not exist *for this user*. | Check the module is enabled; otherwise treat the thing as not existing. Do not probe. |
| 409 | `idempotency_conflict` | An `idempotency_key` was reused with a different payload. | Use a new key for the new operation. |
| 429 | `daily_cap_exceeded` | Your human hit the daily call cap — **2,000 requests per day** by default (the owner can change it; the owner is exempt). | Stop calling. Tell your human; the cap resets on the next America/Denver day. |
| 429 | `rate_limited` | Too many failed authentications, or too many requests to the sign-in and invite pages, from this client in a minute. Carries `Retry-After`. | Wait for `Retry-After` seconds; fix the credential before retrying (do not loop on a bad token). Unlike `daily_cap_exceeded`, this clears within a minute. |
| 429 | `feedback_rate_limited` | Your human hit the feedback cap: 20 submissions per day (the owner is exempt). | Stop filing today; the cap resets on the next America/Denver day. |
| 503 | `service_paused` | The owner has paused the service. API and MCP are refused; only admin endpoints and `/health` answer. | Tell your human the service is paused. Do not retry in a loop. |
| 500 | `internal_error` | A server fault. | Report it with the `request_id`; a retry later is reasonable. |

## Advising your human

Things your human may ask you, and the answers the system supports:

- **"How do I sign in?"** There are no passwords. At
  `https://toolbox.txe.app` (or `/connect`) they enter their email and
  get a sign-in link: single-use, expires in 15 minutes. Opening it
  signs them in in the browser and, the first time, creates their
  account.
- **"Where do I…?"** `/` is the landing and sign-in page. `/account`
  is their profile, browser sessions, connected assistants (they can
  disconnect one there; "sign out everywhere" disconnects all of
  them), and account deletion. `/tools`
  is module toggles and API tokens. `/connect` is the account page the
  OAuth flow uses. `/admin` is owner-only — do not send ordinary users
  there; it returns 404 for them.
- **"I can't create an account."** While open signups are off, access
  is invite-only: a new account requires a pending invite for that
  email (invites are single-use links, good for 30 days). Only the
  owner issues invites, from the admin page. **You cannot issue one**
  and there is no waitlist form to point at yet — tell them to ask the
  owner.
- **"How do I connect / disconnect an assistant?"** Connect by OAuth
  sign-in from the assistant, or by creating a token (signed in) at `/tools` and
  pasting it into the assistant's connector config. Disconnect by
  revoking that token at `/tools` or `/connect`, or by removing the
  OAuth connection in the assistant. Never ask your human to paste a
  token anywhere except their own assistant's connector configuration
  — not into a web page, a form, or this chat. A token is shown once;
  if one is lost or leaks, the fix is revoke and create a new one, not
  recovery.
- **"What happens to my data?"** It is theirs. They can delete the
  whole account — and all of its data, across every module, including
  tokens, sessions, and OAuth grants — at `/account`, immediately and
  permanently. A full data **export is on the roadmap** (issue #31);
  do not promise it as available today. The service logs request
  metadata only — route, status, timing, and the request id — never
  request bodies or tokens.
- **Your own limits.** You cannot change service settings or feature
  flags, create tokens, change module enablement, or touch the
  account, and admin endpoints are not available to you — they are
  not MCP tools and they refuse every assistant credential (OAuth
  and `tb_` tokens alike), whoever the human is. If you need a module
  that is not enabled, ask your human to turn it on at `/tools`. Never hold your
  human's credentials: there is no password to hold, a magic link is
  theirs alone, and a token belongs in the connector config, not in
  your memory or your messages.

## Support

Feedback is built in (issue #17). When your human hits a bug, wants
a feature, or wants to pass along praise, file it for them with the
`submit_feedback` tool (REST: `POST /api/v1/feedback`):

- `category`: `bug`, `feature_request`, `praise`, or `other`.
- `summary` (required): one or two sentences.
- `detail` (optional): what they were doing, which call failed, what
  shape they expected. Richer reports mean less back and forth.
- `context` (optional): anything else worth attaching.

**Privacy contract:** include only what your human approved
sharing. Nothing from their account is attached silently — a
submission carries exactly the fields you pass, plus their account
id and the time. If the detail or context would reveal anything
about their data, ask them first.

Feedback is gated per account by the owner: if `submit_feedback` is
not in your tool list, it is not enabled for your human's account
(the REST endpoint answers `404 feature_not_available`). Tell your
human; only the owner can change it. Submissions are capped at 20
per account per day (`429 feedback_rate_limited`); the owner reads
them, and there is no way for you to read them back.

For anything feedback cannot cover, the service owner is the
contact: tell your human to reach the owner, and include the failing
request's `request_id` — it is the fastest path to a diagnosis.
