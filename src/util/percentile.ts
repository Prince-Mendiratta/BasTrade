// Batch K.5 — shared percentile helper.
//
// reports.ts (buildSystemReport) and dashboard.ts (/api/status) had near-identical inline
// percentile arithmetic with slightly different out-of-range fallbacks. Replaced both with
// this single helper to eliminate drift.
//
// Convention: nearest-rank (NO linear interpolation). The chosen index is
// `clamp(ceil(q × n) - 1, 0, n - 1)` — matches the existing inline math in both call sites,
// so the values returned by the dashboard's p50/p95 and the system report's p50/p95 do NOT
// change. Empty input returns NaN as a defensive signal — callers should guard length first
// (both current call sites already do, via a "< 5 samples → null" threshold).

/**
 * Compute the q-th percentile of `samples` using the nearest-rank method (no interpolation).
 * `samples` may be unsorted; the helper sorts a copy. Empty input returns NaN.
 *
 * @param samples array of numbers (any order; the helper sorts a copy internally)
 * @param q quantile in [0, 1]
 */
export function percentile(samples: readonly number[], q: number): number {
  if (samples.length === 0) return NaN;
  return percentileSorted([...samples].sort((a, b) => a - b), q);
}

/**
 * Same nearest-rank rule over an ALREADY ascending-sorted array (no copy, no sort). Use when
 * reading several quantiles from one sample: sort once, then call this per quantile.
 */
export function percentileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}
