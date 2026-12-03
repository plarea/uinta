// Default upstream nutrition providers for search_food.
// Order is contractual: USDA FoodData Central first, Open Food Facts as
// fallback (primary for UPC misses in USDA). Providers return
// FoodCandidate[] or throw on network/upstream failure. A provider that
// is not configured (USDA without an API key) is skipped by the factory.

function num(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
}
function kcal(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

export function usdaProvider(apiKey) {
  if (!apiKey) return null;
  return async ({ q, upc, limit }) => {
    const query = upc ?? q;
    const url = new URL("https://api.nal.usda.gov/fdc/v1/foods/search");
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("query", query);
    url.searchParams.set("pageSize", String(limit));
    const res = await fetch(url);
    if (!res.ok) throw new Error(`usda ${res.status}`);
    const data = await res.json();
    return (data.foods ?? []).map((f) => {
      const byCode = {};
      for (const n of f.foodNutrients ?? []) byCode[n.nutrientId] = n.value;
      const serving = f.servingSize && f.servingSizeUnit
        ? `${f.servingSize}${f.servingSizeUnit}`
        : "1 serving";
      return {
        food_ref: `usda:${f.fdcId}`,
        name: f.description,
        brand: f.brandName ?? f.brandOwner ?? null,
        upc: f.gtinUpc ?? null,
        serving_label: f.householdServingFullText ?? serving,
        nutrition_per_serving: {
          kcal: kcal(byCode[1008]),
          protein_g: num(byCode[1003]),
          carbs_g: num(byCode[1005]),
          fat_g: num(byCode[1004]),
        },
        source: "usda",
      };
    });
  };
}

export function openFoodFactsProvider() {
  return async ({ q, upc, limit }) => {
    if (upc) {
      const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(upc)}.json`);
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`off ${res.status}`);
      const data = await res.json();
      if (!data.product) return [];
      return [offCandidate(data.product, upc)];
    }
    const url = new URL("https://world.openfoodfacts.org/cgi/search.pl");
    url.searchParams.set("search_terms", q);
    url.searchParams.set("search_simple", "1");
    url.searchParams.set("action", "process");
    url.searchParams.set("json", "1");
    url.searchParams.set("page_size", String(limit));
    const res = await fetch(url);
    if (!res.ok) throw new Error(`off ${res.status}`);
    const data = await res.json();
    return (data.products ?? []).map((p) => offCandidate(p, p.code ?? null)).filter(Boolean);
  };
}

function offCandidate(p, upc) {
  if (!p || !p.product_name) return null;
  const n = p.nutriments ?? {};
  // OFF nutriments are per 100g unless a serving size is given; the v1
  // service's fixed behaviour returns the label serving, so prefer the
  // product's declared serving when present.
  const perServing = p.nutrition_data_per === "serving";
  return {
    food_ref: `off:${p.code ?? upc}`,
    name: p.product_name,
    brand: p.brands ?? null,
    upc: upc ?? p.code ?? null,
    serving_label: p.serving_size ?? "100g",
    nutrition_per_serving: {
      kcal: kcal(perServing ? n["energy-kcal_serving"] : n["energy-kcal_100g"]),
      protein_g: num(perServing ? n.proteins_serving : n.proteins_100g),
      carbs_g: num(perServing ? n.carbohydrates_serving : n.carbohydrates_100g),
      fat_g: num(perServing ? n.fat_serving : n.fat_100g),
    },
    source: "openfoodfacts",
  };
}

// Build the default provider chain for an environment.
export function defaultProviders(env = {}) {
  return [usdaProvider(env.USDA_API_KEY), openFoodFactsProvider()].filter(Boolean);
}
