// Default upstream nutrition providers for search_food.
// Order is contractual: USDA FoodData Central first, Open Food Facts as
// fallback (primary for UPC misses in USDA). Providers return
// FoodCandidate[] or throw on network/upstream failure. A provider that
// is not configured (USDA without an API key) is skipped by the factory.
//
// Candidate normalisation is a faithful port of the v1 service's
// src/upstream/{usda,openfoodfacts,normalize}.ts: nutrition is always
// expressed per LABEL serving (label nutrients when present, else
// per-100g values scaled to the serving), never per-100g numbers paired
// with a smaller serving label.

import { readUsdaApiKey } from "../../core/config.js";

const TIMEOUT_MS = 5_000;

// ---------- shared normalisation (v1 normalize.ts) ----------

function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

// Build a candidate, or return null when the food is unusable (no name,
// or no usable kcal). Macros that are missing become 0; kcal never does:
// a candidate with unknown calories is dropped, not zeroed.
function makeCandidate({ food_ref, source, name, brand, upc, serving_label, nutrition }) {
  const trimmedName = typeof name === "string" ? name.trim() : "";
  if (!trimmedName) return null;
  if (nutrition.kcal === null || nutrition.kcal === undefined) return null;
  const kcal = Number(nutrition.kcal);
  if (!Number.isFinite(kcal) || kcal < 0) return null;
  return {
    food_ref,
    name: trimmedName,
    brand: brand?.trim() || null,
    upc: upc ? String(upc).replace(/\D/g, "") || null : null,
    serving_label: serving_label?.trim() || "1 serving",
    nutrition_per_serving: {
      kcal: Math.round(kcal),
      protein_g: round1(Math.max(0, Number(nutrition.protein_g) || 0)),
      carbs_g: round1(Math.max(0, Number(nutrition.carbs_g) || 0)),
      fat_g: round1(Math.max(0, Number(nutrition.fat_g) || 0)),
    },
    source,
  };
}

// ---------- USDA FoodData Central (v1 usda.ts) ----------

function nutrientValue(food, nutrientId) {
  const nutrient = (food.foodNutrients ?? []).find((item) => item.nutrientId === nutrientId);
  return asNumber(nutrient?.value ?? nutrient?.amount);
}

function labelValue(food, key) {
  return asNumber(food.labelNutrients?.[key]?.value);
}

// Foundation foods often omit nutrient 1008 and provide energy through
// the Atwater factors (2047/2048) instead. Prefer a positive 1008 value,
// then the Atwater values, then any non-null energy.
function energyValue(food) {
  const values = [1008, 2047, 2048].map((id) => nutrientValue(food, id));
  return values.find((v) => v !== null && v > 0) ?? values.find((v) => v !== null) ?? null;
}

function normalizeUnit(unit) {
  const value = unit?.trim().toLowerCase() ?? "";
  if (["g", "gr", "grm", "gram", "grams"].includes(value)) return "g";
  if (["ml", "mlt", "milliliter", "milliliters"].includes(value)) return "ml";
  if (["oz", "onz", "ounce", "ounces"].includes(value)) return "oz";
  return "other";
}

function servingGrams(food) {
  const size = asNumber(food.servingSize);
  if (size === null || size <= 0) return null;
  const unit = normalizeUnit(food.servingSizeUnit);
  if (unit === "g") return size;
  if (unit === "oz") return size * 28.3495;
  return null;
}

function formatGrams(grams) {
  return Number.isInteger(grams) ? String(grams) : String(round1(grams));
}

function usdaServingLabel(food, grams, fallback) {
  const household = food.householdServingFullText?.trim();
  if (household && grams !== null) return `${household} (${formatGrams(grams)}g)`;
  if (household) return household;
  if (grams !== null) return `${formatGrams(grams)} g`;
  return fallback;
}

function isAllCaps(value) {
  return /[A-Z]/.test(value) && value === value.toUpperCase();
}

function titleCase(value) {
  return value.toLowerCase().replace(/\b([a-z])/g, (_m, letter) => letter.toUpperCase());
}

function dedupeTrailingPhrase(description) {
  const parts = description.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return description;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (!first || !last) return description;
  const firstWords = new Set(first.toLowerCase().split(/\s+/));
  const lastWords = last.toLowerCase().split(/\s+/);
  if (lastWords.every((word) => firstWords.has(word))) parts.pop();
  return parts.join(", ");
}

function candidateName(food) {
  const description = food.description?.trim();
  if (!description) return null;
  const brand = food.brandName?.trim();
  if (!brand || !isAllCaps(description)) return description;
  if (description.toLowerCase().includes(brand.toLowerCase())) {
    return titleCase(description);
  }
  const title = titleCase(dedupeTrailingPhrase(description)).replace(/^The\s+/i, "");
  return `${titleCase(brand)} ${title}`;
}

function mapUsdaFood(food) {
  const isBranded = (food.dataType ?? "").toLowerCase() === "branded";
  const labelCalories = labelValue(food, "calories");
  const grams = servingGrams(food);

  let nutrition;
  let serving_label;
  if (labelCalories !== null) {
    // Label nutrients are already per label serving: use them as-is.
    nutrition = {
      kcal: labelCalories,
      protein_g: labelValue(food, "protein"),
      carbs_g: labelValue(food, "carbohydrates"),
      fat_g: labelValue(food, "fat"),
    };
    serving_label = usdaServingLabel(food, grams, "1 serving");
  } else if (isBranded && grams !== null) {
    // Per-100g nutrients scaled to the label serving.
    const factor = grams / 100;
    const perHundredKcal = energyValue(food);
    nutrition = {
      kcal: perHundredKcal === null ? null : perHundredKcal * factor,
      protein_g: (nutrientValue(food, 1003) ?? 0) * factor,
      carbs_g: (nutrientValue(food, 1005) ?? 0) * factor,
      fat_g: (nutrientValue(food, 1004) ?? 0) * factor,
    };
    serving_label = usdaServingLabel(food, grams, `${formatGrams(grams)} g`);
  } else {
    // No usable serving: per-100g values, labelled as such.
    nutrition = {
      kcal: energyValue(food),
      protein_g: nutrientValue(food, 1003),
      carbs_g: nutrientValue(food, 1005),
      fat_g: nutrientValue(food, 1004),
    };
    serving_label = "100 g";
  }

  return makeCandidate({
    food_ref: `usda:${food.fdcId}`,
    source: "usda",
    name: candidateName(food),
    brand: food.brandName ?? food.brandOwner ?? null,
    upc: food.gtinUpc ?? null,
    serving_label,
    nutrition,
  });
}

export function usdaProvider(apiKey) {
  if (!apiKey) return null;
  return async ({ q, upc, limit }) => {
    const query = upc ?? q;
    if (!query) return [];
    const url = new URL("https://api.nal.usda.gov/fdc/v1/foods/search");
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("query", query);
    url.searchParams.set("pageSize", String(Math.min(limit * 2, 25)));
    url.searchParams.set("dataType", "Branded,Foundation,SR Legacy");
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`usda ${res.status}`);
    const data = await res.json();
    return (data.foods ?? [])
      .map(mapUsdaFood)
      .filter(Boolean)
      // A UPC lookup must not return a near-match product.
      .filter((candidate) => !upc || candidate.upc === upc)
      .slice(0, limit);
  };
}

// ---------- Open Food Facts (v1 openfoodfacts.ts) ----------

const OFF_BASE = "https://world.openfoodfacts.org";
const OFF_FIELDS = "code,product_name,brands,serving_size,serving_quantity,nutriments";
const OFF_HEADERS = { "User-Agent": "toolbox/1.0", Accept: "application/json" };

function mapOffProduct(product, requestedUpc) {
  const nutriments = product.nutriments ?? {};
  const servingKcal = asNumber(nutriments["energy-kcal_serving"]);
  const per100Kcal = asNumber(nutriments["energy-kcal_100g"]);
  const servingQuantity = asNumber(product.serving_quantity);

  let kcal = servingKcal;
  let protein = asNumber(nutriments["proteins_serving"]);
  let carbs = asNumber(nutriments["carbohydrates_serving"]);
  let fat = asNumber(nutriments["fat_serving"]);
  let servingLabel = product.serving_size?.trim() || "1 serving";

  if (servingKcal === null) {
    if (per100Kcal === null) return null; // no usable kcal: drop
    if (servingQuantity !== null && servingQuantity > 0) {
      const factor = servingQuantity / 100;
      kcal = per100Kcal * factor;
      protein = (asNumber(nutriments["proteins_100g"]) ?? 0) * factor;
      carbs = (asNumber(nutriments["carbohydrates_100g"]) ?? 0) * factor;
      fat = (asNumber(nutriments["fat_100g"]) ?? 0) * factor;
      servingLabel = product.serving_size?.trim() || `${round1(servingQuantity)} g`;
    } else {
      kcal = per100Kcal;
      protein = asNumber(nutriments["proteins_100g"]);
      carbs = asNumber(nutriments["carbohydrates_100g"]);
      fat = asNumber(nutriments["fat_100g"]);
      servingLabel = "100 g";
    }
  }

  return makeCandidate({
    food_ref: `off:${product.code ?? requestedUpc}`,
    source: "openfoodfacts",
    name: product.product_name,
    brand: product.brands?.split(",")[0]?.trim() || null,
    upc: requestedUpc ?? product.code ?? null,
    serving_label: servingLabel,
    nutrition: { kcal, protein_g: protein, carbs_g: carbs, fat_g: fat },
  });
}

async function offFetchJson(url) {
  const res = await fetch(url, { headers: OFF_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`off ${res.status}`);
  return res.json();
}

async function offFetchProduct(code) {
  try {
    const url = new URL(`${OFF_BASE}/api/v2/product/${code}.json`);
    url.searchParams.set("fields", OFF_FIELDS);
    const data = await offFetchJson(url);
    return data.status === 1 && data.product ? mapOffProduct(data.product, null) : null;
  } catch {
    return null;
  }
}

async function offSearchText(q, limit) {
  try {
    const url = new URL(`${OFF_BASE}/api/v2/search`);
    url.searchParams.set("search_terms", q);
    url.searchParams.set("page_size", String(limit));
    url.searchParams.set("fields", OFF_FIELDS);
    const res = await fetch(url, { headers: OFF_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) {
      const data = await res.json();
      return (data.products ?? [])
        .map((product) => mapOffProduct(product, null))
        .filter(Boolean)
        .slice(0, limit);
    }
  } catch {
    // Fall through to the search service.
  }

  const url = new URL("https://search.openfoodfacts.org/search");
  url.searchParams.set("q", q);
  url.searchParams.set("page_size", String(limit));
  url.searchParams.set("fields", "code");
  const data = await offFetchJson(url);
  const codes = (data.hits ?? [])
    .map((hit) => hit.code)
    .filter((code) => Boolean(code && /^\d+$/.test(code)))
    .slice(0, limit);
  const candidates = await Promise.all(codes.map((code) => offFetchProduct(code)));
  return candidates.filter(Boolean);
}

export function openFoodFactsProvider() {
  return async ({ q, upc, limit }) => {
    if (upc) {
      const url = new URL(`${OFF_BASE}/api/v2/product/${encodeURIComponent(upc)}.json`);
      url.searchParams.set("fields", OFF_FIELDS);
      const res = await fetch(url, {
        headers: OFF_HEADERS,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`off ${res.status}`);
      const data = await res.json();
      if (data.status !== 1 || !data.product) return [];
      const candidate = mapOffProduct(data.product, upc);
      return candidate ? [candidate] : [];
    }
    if (!q) return [];
    return offSearchText(q, limit);
  };
}

// Build the default provider chain for an environment.
export function defaultProviders(env = {}) {
  return [usdaProvider(readUsdaApiKey(env)), openFoodFactsProvider()].filter(Boolean);
}
