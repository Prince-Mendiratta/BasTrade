// Simple-UX — the "Add NIFTY futures" preset and the Add dialog's automatic defaults.

import { describe, it, expect } from "vitest";
import { defaultAllowShort, defaultBandRef, defaultSignalMode, NIFTY_FUTURES_PRESET, underlyingFromTicker } from "@/lib/symbol-presets";

describe("NIFTY futures preset", () => {
  it("matches the one-strategy-alert setup guide: v3, short on, 100-point broker stop, no target, near-month, intraday, 1 lot", () => {
    expect(NIFTY_FUTURES_PRESET).toMatchObject({
      symbol: "NIFTY1!",
      kind: "FUT",
      underlying: "NIFTY",
      product: "MIS",
      lots: 1,
      signalMode: "v3_long_short_exit",
      slPoints: 100,
      targetMode: "none",
      bandRef: "chart_contract",
      bandLowerPct: 1,
      bandUpperPct: 1,
      rollDaysBeforeExpiry: 0,
      allowLong: true,
      allowShort: true,
      create: true,
    });
  });
});

describe("automatic defaults", () => {
  it("the index from a continuous ticker", () => {
    expect(underlyingFromTicker("NIFTY1!")).toBe("NIFTY");
    expect(underlyingFromTicker("banknifty2!")).toBe("BANKNIFTY");
    expect(underlyingFromTicker("NIFTY")).toBe("NIFTY");
    expect(underlyingFromTicker("RELIANCE1!")).toBeNull();
  });
  it("near-month band reference for *1! / *2! tickers only", () => {
    expect(defaultBandRef("NIFTY1!")).toBe("chart_contract");
    expect(defaultBandRef("NIFTY26DECFUT")).toBeNull();
  });
  it("futures default to long / short / exit; shares to entry only", () => {
    expect(defaultSignalMode("FUT")).toBe("v3_long_short_exit");
    expect(defaultSignalMode("MCX")).toBe("v3_long_short_exit");
    expect(defaultSignalMode("EQ")).toBe("v2_entry_only");
  });
  it("short on automatically for long / short / exit on MIS", () => {
    expect(defaultAllowShort("v3_long_short_exit", "MIS")).toBe(true);
    expect(defaultAllowShort("v3_long_short_exit", "CNC")).toBe(false);
    expect(defaultAllowShort("v2_entry_only", "MIS")).toBe(false);
  });
});
