// core/time.js month/year arithmetic: end-of-month clamping is the
// load-bearing behavior for maintenance intervals.

import { test } from "node:test";
import assert from "node:assert/strict";
import { addMonths, addYears } from "../src/core/time.js";

test("addMonths: plain month addition and year rollover", () => {
  assert.equal(addMonths("2026-11-15", 1), "2026-12-15");
  assert.equal(addMonths("2026-12-15", 1), "2027-01-15");
  assert.equal(addMonths("2026-01-15", 12), "2027-01-15");
  assert.equal(addMonths("2026-06-30", 6), "2026-12-30");
});

test("addMonths: end-of-month clamping", () => {
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28"); // 2026: not a leap year
  assert.equal(addMonths("2024-01-31", 1), "2024-02-29"); // 2024: leap year
  assert.equal(addMonths("2026-03-31", 1), "2026-04-30");
  assert.equal(addMonths("2026-10-31", 4), "2027-02-28");
  assert.equal(addMonths("2026-01-30", 1), "2026-02-28");
  assert.equal(addMonths("2026-01-29", 1), "2026-02-28");
});

test("addYears: plain years and leap-day clamping", () => {
  assert.equal(addYears("2026-12-04", 1), "2027-12-04");
  assert.equal(addYears("2024-02-29", 1), "2025-02-28");
  assert.equal(addYears("2024-02-29", 4), "2028-02-29");
});
