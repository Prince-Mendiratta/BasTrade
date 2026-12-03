// Task 0.4 — Minimal decision (skeleton path) tests.
// Written BEFORE implementation (TDD: red → green).
//
// Covers ONLY the skeleton branches of decide():
//   1. bad secret            → SKIP bad_secret
//   2. unknown action        → SKIP bad_action (BUY and SELL are both valid since Batch B)
//   3. missing/disabled cfg  → SKIP symbol_not_allowed
//   4. otherwise             → PLACE with the configured OrderIntent
//
// The full §7 gauntlet (idempotency, hours, caps, band, capital, …) is Task 1.2.

import { describe, it, expect } from "bun:test";
import { decide } from "../../src/engine/decide.ts";
import type {
  Signal,
  MarketContext,
  SymbolConfig,
  Settings,
  DayState,
} from "../../src/engine/types.ts";

const SECRET = "shared-secret";

const baseSignal: Signal = {
  secret: SECRET,
  symbol: "RELIANCE",
  price: 2450,
  barTime: "1716450900",
  action: "BUY",
};

const baseMarket: MarketContext = {
  ltp: 2450,
  now: new Date("2026-05-23T09:30:00Z"),
};

const baseConfig: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 0,
  bandUpperPct: 50,
};

const baseSettings: Settings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  // Phase 4 fields: this suite was authored before paper-mode; the existing decide()
  // semantics still pass with the legacy live-mode counters, so leave globalPaperMode off
  // here. paperTotalCapital=0 is the schema default.
  globalPaperMode: false,
  paperTotalCapital: 0,
};

const baseDay: DayState = {
  date: "2026-05-23",
  realizedPnl: 0,
  deployedCapital: 0,
  tradesCount: 0,
  halted: false,
  capitalConfirmed: true,
  stoppedOutToday: [],
  paperRealizedPnl: 0,
  paperDeployedCapital: 0,
  paperTradesCount: 0,
  paperHalted: false,
};

describe("decide (skeleton)", () => {
  it("SKIP bad_secret when the signal secret does not match settings", () => {
    const signal: Signal = { ...baseSignal, secret: "wrong" };
    const d = decide(signal, baseMarket, baseConfig, baseSettings, [], baseDay);
    expect(d).toEqual({ type: "SKIP", reason: "bad_secret" });
  });

  it("SKIP bad_action when action is not BUY or SELL", () => {
    // Cast through unknown: the engine types BUY | SELL, but the wire may carry anything.
    // (Batch B: SELL is now a valid action — it opens a SHORT — so use an unknown action.)
    // v3: EXIT is a real action now (exit_not_enabled on a v2 symbol); "CLOSE" is still unknown.
    const signal = { ...baseSignal, action: "CLOSE" } as unknown as Signal;
    const d = decide(signal, baseMarket, baseConfig, baseSettings, [], baseDay);
    expect(d).toEqual({ type: "SKIP", reason: "bad_action" });
  });

  it("SKIP symbol_not_allowed when symbolConfig is undefined", () => {
    const d = decide(baseSignal, baseMarket, undefined, baseSettings, [], baseDay);
    expect(d).toEqual({ type: "SKIP", reason: "symbol_not_allowed" });
  });

  it("SKIP symbol_not_allowed when symbolConfig is disabled", () => {
    const cfg: SymbolConfig = { ...baseConfig, enabled: false };
    const d = decide(baseSignal, baseMarket, cfg, baseSettings, [], baseDay);
    expect(d).toEqual({ type: "SKIP", reason: "symbol_not_allowed" });
  });

  it("PLACE with the configured OrderIntent on the happy path", () => {
    const d = decide(baseSignal, baseMarket, baseConfig, baseSettings, [], baseDay);
    // J.1 — OrderIntent carries an OPTIONAL strategyId; the skeleton signal has none
    // so it threads through as null ("default" bucket in reports).
    // K.3 — OrderIntent also carries the resolved routing mode; baseSettings has
    // globalPaperMode=false and baseConfig.paperMode is unset → live.
    expect(d).toEqual({
      type: "PLACE",
      order: {
        symbol: "RELIANCE",
        side: "BUY",
        qty: 10,
        product: "MIS",
        slPct: 1,
        targetPct: 2,
        strategyId: null,
        mode: "live",
      },
    });
  });
});
