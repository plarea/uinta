## What

<!-- What does this PR change? -->

## Why

<!-- Why is it needed? Link the issue it closes (e.g. Closes #123). -->

## Tests

- [ ] `npm run check` passes (lint + typecheck + full test suite)
- [ ] New or changed behavior is covered by tests
- [ ] Claude review findings addressed (blocking fixed or disputed with evidence; should-fix fixed or ticketed)

## Docs

- [ ] Docs updated (docs/, README.md, AGENTS.md as applicable), or no doc changes needed
- [ ] If docs/agents.md changed, `npm run build:docs` was run and the regenerated file committed

## Migrations

- [ ] No migrations touched
- [ ] Migration added — migrations are **append-only**: never edit or delete an applied migration

## Owner review

- [ ] Touches a CODEOWNERS path (migrations/, infra/, .github/, wrangler.toml*,
      scripts/render-wrangler.mjs, scripts/terraform-import.sh) — this PR says
      "needs owner review" and waits for it
