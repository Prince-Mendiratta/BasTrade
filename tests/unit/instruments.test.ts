// Task 1.4 — buildResolver unit tests. Proves the scrip-master → Instrument mapping:
// equity (-EQ) filter, exchange filter, and the paise → rupees tick_size conversion
// (research §5: tick_size "5.000000" = ₹0.05). Uses a tiny in-memory fixture — never
// downloads the real (large) OpenAPIScripMaster.json.

import { describe, it, expect } from "bun:test";
import { buildResolver, type ScripMasterRow } from "../../src/broker/instruments.ts";

const FIXTURE: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000" },
  { token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000" },
  // A non-equity row (futures) — must be ignored.
  { token: "9999", symbol: "RELIANCE25JANFUT", name: "RELIANCE", exch_seg: "NFO", tick_size: "5.000000" },
  // A BSE equity row — ignored unless BSE is requested.
  { token: "500325", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "BSE", tick_size: "5.000000" },
  // A 10-paise tick instrument.
  { token: "1111", symbol: "WIDETICK-EQ", name: "WIDETICK", exch_seg: "NSE", tick_size: "10.000000" },
];

describe("buildResolver", () => {
  it("resolves an NSE equity symbol with paise→rupee tick conversion", () => {
    const resolver = buildResolver(FIXTURE);
    const inst = resolver.resolve("RELIANCE");
    expect(inst).toEqual({
      tradingsymbol: "RELIANCE-EQ",
      symboltoken: "2885",
      tickSize: 0.05,
      exchange: "NSE",
    });
  });

  it("converts a 10-paise tick to ₹0.10", () => {
    const resolver = buildResolver(FIXTURE);
    expect(resolver.resolve("WIDETICK").tickSize).toBe(0.1);
  });

  it("ignores non-equity (FUT) rows even when the name matches", () => {
    const resolver = buildResolver(FIXTURE);
    // RELIANCE resolves to the NSE -EQ row (token 2885), never the FUT row (9999).
    expect(resolver.resolve("RELIANCE").symboltoken).toBe("2885");
  });

  it("ignores BSE rows when only NSE is requested (default)", () => {
    const resolver = buildResolver(FIXTURE);
    expect(resolver.resolve("RELIANCE").exchange).toBe("NSE");
  });

  it("throws on an unknown symbol", () => {
    const resolver = buildResolver(FIXTURE);
    expect(() => resolver.resolve("NOPE")).toThrow();
  });
});
