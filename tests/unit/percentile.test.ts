// Batch K.5 — shared percentile helper (TDD).
//
// reports.ts (buildSystemReport) and dashboard.ts (/api/status) had near-identical
// inline percentile math, with slightly different fallback handling. We unify on one
// pure helper: nearest-rank (no interpolation), 1-indexed via `Math.ceil(q × n) - 1`
// clamped to the array bounds. Empty input returns NaN so a missing guard surfaces.
//
// These tests pin the convention the existing callers depend on; both callers'
// integration tests (reports.test.ts, latency.test.ts) must remain green after the
// inline math is replaced with calls to this helper.

import { describe, it, expect } from "bun:test";
import { percentile } from "../../src/util/percentile.ts";

describe("percentile helper (K.5)", () => {
  it("returns NaN for an empty array (defensive — callers should guard length first)", () => {
    expect(Number.isNaN(percentile([], 0.5))).toBe(true);
  });

  it("returns the only element for a single sample at any quantile", () => {
    expect(percentile([42], 0.5)).toBe(42);
    expect(percentile([42], 0.95)).toBe(42);
  });

  it("two samples: nearest-rank picks the lower for p50 and the upper for p95", () => {
    // For n=2: p50 → ceil(0.5 * 2) - 1 = 0 → 10; p95 → ceil(0.95 * 2) - 1 = 1 → 20
    expect(percentile([10, 20], 0.5)).toBe(10);
    expect(percentile([10, 20], 0.95)).toBe(20);
  });

  it("many samples (1..100): p50 → 50, p95 → 95 (nearest-rank)", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(samples, 0.5)).toBe(50);
    expect(percentile(samples, 0.95)).toBe(95);
  });

  it("samples need not be pre-sorted — the helper sorts internally", () => {
    expect(percentile([99, 1, 50, 25, 75], 0.5)).toBe(50);
  });

  it("clamps the index to the last element so q=1 maps to the max", () => {
    expect(percentile([1, 2, 3], 1)).toBe(3);
  });

  it("clamps the index to the first element so q=0 maps to the min", () => {
    expect(percentile([5, 3, 1, 4, 2], 0)).toBe(1);
  });
});
