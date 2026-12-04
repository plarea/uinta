// Real provider normalisation for search_food (v1 parity, audit §2).
// The app-level tests stub whole providers, so the per-serving math in
// providers.js needs its own coverage: these tests stub only fetch and
// run the REAL usdaProvider/openFoodFactsProvider mapping code against
// fixture payloads. No network is touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { usdaProvider, openFoodFactsProvider } from "../src/tools/calories/providers.js";

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

// Replace global fetch for the duration of fn; returns the captured calls.
async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
    return handler(new URL(String(url)), init);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// ---------- USDA ----------

test("usda: branded per-100g nutrients are scaled to the gram serving", async () => {
  const food = {
    fdcId: 123456,
    description: "CRACKERS, ORIGINAL",
    brandName: "Ritz",
    brandOwner: "Mondelez",
    dataType: "Branded",
    gtinUpc: "044000031114",
    servingSize: 16,
    servingSizeUnit: "g",
    householdServingFullText: "5 crackers",
    foodNutrients: [
      { nutrientId: 1008, value: 500 },
      { nutrientId: 1003, value: 6.3 },
      { nutrientId: 1005, value: 62.5 },
      { nutrientId: 1004, value: 25 },
    ],
  };
  const provider = usdaProvider("test-key");
  await withFetch(
    () => jsonResponse({ foods: [food] }),
    async (calls) => {
      const out = await provider({ q: "crackers", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      const c = out[0];
      // 16 g of a 500 kcal/100g food is 80 kcal, not 500.
      assert.deepEqual(c.nutrition_per_serving, { kcal: 80, protein_g: 1, carbs_g: 10, fat_g: 4 });
      assert.equal(c.serving_label, "5 crackers (16g)");
      assert.equal(c.upc, "044000031114");
      assert.equal(c.source, "usda");
      // All-caps USDA names are cleaned up with the brand prepended.
      assert.equal(c.name, "Ritz Crackers, Original");
      // Request shape restored from v1.
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url.searchParams.get("pageSize"), "10"); // min(5*2, 25)
      assert.equal(calls[0].url.searchParams.get("dataType"), "Branded,Foundation,SR Legacy");
      assert.equal(calls[0].url.searchParams.get("query"), "crackers");
    },
  );
});

test("usda: labelNutrients are used as the per-serving values when present", async () => {
  const food = {
    fdcId: 222,
    description: "Granola Bar",
    brandName: "Nature Valley",
    dataType: "Branded",
    servingSize: 42,
    servingSizeUnit: "g",
    householdServingFullText: "1 bar",
    labelNutrients: {
      calories: { value: 190 },
      protein: { value: 4 },
      carbohydrates: { value: 29 },
      fat: { value: 6 },
    },
    // Per-100g values that must be ignored in favour of the label.
    foodNutrients: [
      { nutrientId: 1008, value: 452 },
      { nutrientId: 1003, value: 9.5 },
      { nutrientId: 1005, value: 69 },
      { nutrientId: 1004, value: 14.3 },
    ],
  };
  const provider = usdaProvider("test-key");
  await withFetch(
    () => jsonResponse({ foods: [food] }),
    async () => {
      const out = await provider({ q: "granola bar", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      assert.deepEqual(out[0].nutrition_per_serving, { kcal: 190, protein_g: 4, carbs_g: 29, fat_g: 6 });
      assert.equal(out[0].serving_label, "1 bar (42g)");
    },
  );
});

test("usda: no usable serving falls back to per-100g values labelled '100 g'", async () => {
  const food = {
    fdcId: 333,
    description: "Rolled Oats",
    dataType: "SR Legacy",
    foodNutrients: [
      { nutrientId: 1008, value: 379 },
      { nutrientId: 1003, value: 13.2 },
      { nutrientId: 1005, value: 67.7 },
      { nutrientId: 1004, value: 6.5 },
    ],
  };
  const provider = usdaProvider("test-key");
  await withFetch(
    () => jsonResponse({ foods: [food] }),
    async () => {
      const out = await provider({ q: "oats", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      assert.deepEqual(out[0].nutrition_per_serving, { kcal: 379, protein_g: 13.2, carbs_g: 67.7, fat_g: 6.5 });
      assert.equal(out[0].serving_label, "100 g");
    },
  );
});

test("usda: energy falls back to Atwater factors when 1008 is absent", async () => {
  const food = {
    fdcId: 444,
    description: "Lentils, dry",
    dataType: "Foundation",
    foodNutrients: [
      { nutrientId: 2047, value: 352 },
      { nutrientId: 1003, value: 24.6 },
      { nutrientId: 1005, value: 63.4 },
      { nutrientId: 1004, value: 1.1 },
    ],
  };
  const provider = usdaProvider("test-key");
  await withFetch(
    () => jsonResponse({ foods: [food] }),
    async () => {
      const out = await provider({ q: "lentils", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      assert.equal(out[0].nutrition_per_serving.kcal, 352);
      assert.equal(out[0].serving_label, "100 g");
    },
  );
});

test("usda: a UPC lookup keeps only candidates whose UPC matches", async () => {
  const mk = (fdcId, gtinUpc) => ({
    fdcId,
    description: "Some Bar",
    dataType: "Branded",
    gtinUpc,
    servingSize: 50,
    servingSizeUnit: "g",
    foodNutrients: [{ nutrientId: 1008, value: 400 }],
  });
  const provider = usdaProvider("test-key");
  await withFetch(
    () => jsonResponse({ foods: [mk(1, "111111111111"), mk(2, "222222222222")] }),
    async (calls) => {
      const out = await provider({ q: null, upc: "222222222222", limit: 5 });
      assert.equal(out.length, 1);
      assert.equal(out[0].upc, "222222222222");
      assert.equal(out[0].food_ref, "usda:2");
      assert.equal(calls[0].url.searchParams.get("query"), "222222222222");
    },
  );
});

test("usda: no API key means no provider (skipped by the factory)", () => {
  assert.equal(usdaProvider(undefined), null);
  assert.equal(usdaProvider(""), null);
});

// ---------- Open Food Facts ----------

test("off: per-100g values are scaled by serving_quantity", async () => {
  const product = {
    code: "3017620422003",
    product_name: "Nutella",
    brands: "Nutella,Ferrero",
    serving_size: "30 g",
    serving_quantity: 30,
    nutriments: {
      "energy-kcal_100g": 539,
      proteins_100g: 6.3,
      carbohydrates_100g: 57.5,
      fat_100g: 30.9,
    },
  };
  const provider = openFoodFactsProvider();
  await withFetch(
    () => jsonResponse({ products: [product] }),
    async () => {
      const out = await provider({ q: "nutella", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      const c = out[0];
      // 30 g of a 539 kcal/100g spread is ~162 kcal, not 539.
      assert.deepEqual(c.nutrition_per_serving, { kcal: 162, protein_g: 1.9, carbs_g: 17.3, fat_g: 9.3 });
      assert.equal(c.serving_label, "30 g");
      assert.equal(c.brand, "Nutella"); // first brand only
      assert.equal(c.source, "openfoodfacts");
    },
  );
});

test("off: *_serving nutriments are preferred when present", async () => {
  const product = {
    code: "1234567890123",
    product_name: "Yogurt Cup",
    brands: "Yoplait",
    serving_size: "150 g",
    serving_quantity: 150,
    nutriments: {
      "energy-kcal_serving": 95,
      proteins_serving: 5,
      carbohydrates_serving: 12,
      fat_serving: 2.5,
      // Present but must be ignored in favour of the serving values.
      "energy-kcal_100g": 63,
      proteins_100g: 3.3,
      carbohydrates_100g: 8,
      fat_100g: 1.7,
    },
  };
  const provider = openFoodFactsProvider();
  await withFetch(
    () => jsonResponse({ products: [product] }),
    async () => {
      const out = await provider({ q: "yogurt", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      assert.deepEqual(out[0].nutrition_per_serving, { kcal: 95, protein_g: 5, carbs_g: 12, fat_g: 2.5 });
      assert.equal(out[0].serving_label, "150 g");
    },
  );
});

test("off: no serving quantity falls back to per-100g values labelled '100 g'", async () => {
  const product = {
    code: "5555555555555",
    product_name: "Plain Flour",
    nutriments: {
      "energy-kcal_100g": 364,
      proteins_100g: 10.3,
      carbohydrates_100g: 76.3,
      fat_100g: 1,
    },
  };
  const provider = openFoodFactsProvider();
  await withFetch(
    () => jsonResponse({ products: [product] }),
    async () => {
      const out = await provider({ q: "flour", upc: null, limit: 5 });
      assert.equal(out.length, 1);
      assert.deepEqual(out[0].nutrition_per_serving, { kcal: 364, protein_g: 10.3, carbs_g: 76.3, fat_g: 1 });
      assert.equal(out[0].serving_label, "100 g");
    },
  );
});

test("off: a product with no usable kcal is dropped, not surfaced as 0 kcal", async () => {
  const product = {
    code: "9999999999999",
    product_name: "Mystery Product",
    nutriments: { proteins_100g: 5 },
  };
  const provider = openFoodFactsProvider();
  await withFetch(
    () => jsonResponse({ products: [product] }),
    async () => {
      const out = await provider({ q: "mystery", upc: null, limit: 5 });
      assert.deepEqual(out, []);
    },
  );
});

test("off: UPC lookup maps the single product with serving values", async () => {
  const product = {
    code: "044000031114",
    product_name: "Ritz Crackers",
    brands: "Ritz",
    serving_size: "16 g",
    serving_quantity: 16,
    nutriments: {
      "energy-kcal_serving": 80,
      proteins_serving: 1,
      carbohydrates_serving: 10,
      fat_serving: 4.5,
    },
  };
  const provider = openFoodFactsProvider();
  await withFetch(
    () => jsonResponse({ status: 1, product }),
    async () => {
      const out = await provider({ q: null, upc: "044000031114", limit: 5 });
      assert.equal(out.length, 1);
      assert.deepEqual(out[0].nutrition_per_serving, { kcal: 80, protein_g: 1, carbs_g: 10, fat_g: 4.5 });
      assert.equal(out[0].upc, "044000031114");
      assert.equal(out[0].serving_label, "16 g");
    },
  );
});
