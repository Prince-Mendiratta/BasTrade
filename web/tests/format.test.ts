// Unit tests for the shared rupee/number formatters in @/lib/format.
//
// compactInr is the single source of truth for the abbreviated rupee ticks the
// chart y-axes use (Batch-4 review: it previously lived inline in
// report-charts.tsx). Keeping it here means one rupee-formatting module.

import { describe, test, expect } from "vitest";
import { compactInr, formatInr, formatPnl, formatNumber, pnlTone } from "@/lib/format";

describe("compactInr", () => {
  test("abbreviates lakhs with an 'L' suffix", () => {
    expect(compactInr(250000)).toBe("₹2.5L");
    expect(compactInr(100000)).toBe("₹1.0L");
  });

  test("abbreviates thousands with a 'k' suffix", () => {
    expect(compactInr(1200)).toBe("₹1.2k");
    expect(compactInr(9900)).toBe("₹9.9k");
  });

  test("renders small amounts without a suffix", () => {
    expect(compactInr(0)).toBe("₹0");
    expect(compactInr(999)).toBe("₹999");
  });

  test("keeps the sign for negative amounts", () => {
    expect(compactInr(-1200)).toBe("-₹1.2k");
    expect(compactInr(-250000)).toBe("-₹2.5L");
  });
});

describe("rupee formatters still behave", () => {
  test("formatInr / formatPnl render ₹ amounts and dashes for null", () => {
    expect(formatInr(0)).toContain("₹");
    expect(formatInr(null)).toBe("—");
    expect(formatPnl(undefined)).toBe("—");
  });

  test("formatNumber and pnlTone", () => {
    expect(formatNumber(1234)).toBe("1,234");
    expect(pnlTone(5)).toBe("profit");
    expect(pnlTone(-5)).toBe("loss");
    expect(pnlTone(0)).toBe("flat");
  });
});
