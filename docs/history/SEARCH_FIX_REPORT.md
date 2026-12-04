# search_food label-serving fix + get_weights MCP tool

Date: 2026-12-04 (America/Denver). Approved by Tyler 2026-12-04.
Spec: `CALORIE_AUDIT_REPORT.md` §2 (parity audit of plarea/calorie v1 vs
the Toolbox port). This change closes the audit's one functional
regression (search_food label-serving) and its named MCP gap
(get_weights). Nothing was merged; the PR stops for review.

- Branch: `fix-search-food-serving`
- PR: see the branch's pull request on plarea/uinta (opened with this change).

## What changed

### `src/tools/calories/providers.js` — rewritten normalisation

The provider factory shape is unchanged (`usdaProvider(apiKey)` /
`openFoodFactsProvider()` returning `async ({q, upc, limit}) =>
FoodCandidate[]`, throwing on upstream failure), but candidate mapping
is now a faithful port of the original's
`src/upstream/{usda,openfoodfacts,normalize}.ts`:

Shared (`makeCandidate`): a candidate with no name or no usable kcal is
dropped (never coerced to 0 kcal); kcal is rounded to an integer, macros
rounded to 1 decimal and clamped at 0; UPCs are digit-normalised;
missing serving labels fall back to `"1 serving"`.

USDA:
- If a record has `labelNutrients.calories`, the label nutrients are
  used as the per-serving values, with the serving label built from
  `householdServingFullText` + grams (e.g. `"1 bar (42g)"`).
- Else, branded records with a gram serving scale their per-100g
  nutrients by `grams/100` (ounce servings convert at 28.3495 g).
  Energy prefers nutrient 1008, then Atwater 2047/2048.
- Only records with no usable serving fall back to per-100g values
  with the serving label exactly `"100 g"`.
- Request shape restored: `pageSize = min(limit*2, 25)`,
  `dataType = "Branded,Foundation,SR Legacy"`, 5 s timeout
  (`AbortSignal.timeout`).
- UPC post-filter: after mapping, a UPC search keeps only candidates
  whose `upc` equals the queried UPC.
- Name clean-up ported: all-caps descriptions are title-cased,
  trailing duplicate phrases de-duplicated, and the brand is prepended
  when it is not already in the description.

Open Food Facts:
- `*_serving` nutriments are preferred when present.
- Else per-100g values are scaled by `serving_quantity/100` and the
  declared serving size is the label; no serving quantity means
  per-100g values labelled `"100 g"`.
- Products with no usable kcal are dropped.
- Text search now uses `api/v2/search` with the original's field list
  (falling back to `search.openfoodfacts.org` + per-product fetches,
  as the original does) instead of the legacy `cgi/search.pl`; brand
  is the first entry of the comma-separated `brands` field.

### `src/tools/calories/index.js`

- Added the `get_weights` MCP tool (name, `from`/`to` required inputs,
  and the existing `getWeights` operation's `{weights: [{date,
  weight_lb}]}` result shape — identical to the original's MCP tool
  and to the port's REST `GET /api/v1/weights`).
- Cache hits now return `source: "cache"` instead of the stored
  upstream source (one line in `candidateFromCacheRow`, matching v1;
  the stored row keeps the upstream source for provenance, and the
  `cached: true` flag is unchanged).

Untouched, per scope: cache key formats, cache columns/migrations,
cache brand matching, REST routes, entry/weight/settings logic.

## Tests

New `tests/providers.test.js` (11 tests) stubs only `fetch` and runs
the REAL provider mapping — the gap that let this regression ship:

- USDA branded record, per-100g + 16 g serving → scaled values
  (500 → 80 kcal), label `"5 crackers (16g)"`, name cleaned to
  "Ritz Crackers, Original", request shape asserted (pageSize,
  dataType, query).
- USDA record with `labelNutrients` → label values used, per-100g
  ignored.
- USDA record with no serving → per-100g values, label `"100 g"`.
- USDA energy fallback to Atwater 2047 when 1008 is absent.
- USDA UPC lookup → only the matching-UPC candidate survives.
- USDA without an API key → no provider.
- OFF per-100g + `serving_quantity` 30 → scaled to 30 g.
- OFF with `*_serving` nutriments → serving values preferred.
- OFF with no serving quantity → per-100g values, label `"100 g"`.
- OFF product with no kcal → dropped (empty result).
- OFF UPC lookup → single product mapped with serving values.

Existing tests updated only where the new tool necessarily changes
the asserted surface (nothing weakened): the MCP tool list in
`tests/calories.test.js` (plus a `get_weights` round-trip through
`tools/call`), and the tool counts/lists in `tests/modules.test.js`
(9 → 10, three places) and `tests/oauth.test.js` (list + count).

Result: `npm test` — 84/84 pass (73 pre-existing + 11 new).

## Remaining deltas (out of scope, noted not fixed)

- Cache text lookup still matches only `name_norm` (no `brand_norm`
  column/matching, no ordering) and cache keys remain
  `usda:<fdcId>` / `off:<code>` — schema/key changes were out of scope.
- The audit's other minor items (validation strictness, idempotency
  in-progress state, MCP tool titles/annotations, `idempotent_replay`
  on first `log_weight` response) are unchanged.
- Unverified operational item from the audit §2: whether
  `USDA_API_KEY` is set on the deployed worker. If unset, production
  search runs cache + Open Food Facts only; this change does not
  affect that either way.
