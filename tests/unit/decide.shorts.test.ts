// Batch B (v2) — long AND short entries through the pure decision engine.
// Written BEFORE implementation (TDD: red → green).
//
// Trading rules under test (docs/plans/2026-11-28-v2-wave1.md, Batch B — FINAL):
//   • BUY opens a LONG; SELL opens a SHORT. SELL never means "close my long".
//   • One position per symbol, EITHER side: an opposite alert while a position is open on the
//     symbol is skipped with the existing reason `position_exists`.
//   • Shorts are MIS only: a SELL on a CNC symbol → `short_requires_mis`.
//   • Per-symbol allowLong / allowShort. Absent allowLong = ON, absent allowShort = OFF
//     (fail-safe). A disallowed side → `side_not_allowed`.
//   • Gauntlet order: bad_secret → bad_action → (idempotency, webhook) → symbol_not_allowed →
//     short_requires_mis → side_not_allowed → stopped_out_today → … (rest unchanged).
//   • The stop-loss lockout is per symbol regardless of side.
//   • Capital fit (qty × LTP), max-open, daily-loss halt and price band apply to both sides.

import { describe, it, expect } from "bun:test";
import { decide } from "../../src/engine/decide.ts";
import type {
  Signal,
  MarketContext,
  SymbolConfig,
  Settings,
  DayState,
  OpenPosition,
  Decision,
} from "../../src/engine/types.ts";

const SECRET = "shared-secret";
const NOW_INSIDE = new Date("2026-05-23T04:30:00.000Z"); // 10:00 IST

const buySignal: Signal = {
  secret: SECRET,
  symbol: "RELIANCE",
  price: 2500,
  barTime: "1716450900",
  action: "BUY",
};
const sellSignal: Signal = { ...buySignal, action: "SELL" };

const market: MarketContext = { ltp: 2500, now: NOW_INSIDE };

/** A symbol with BOTH sides enabled, MIS. */
const bothSides: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 2,
  bandUpperPct: 2,
  allowLong: true,
  allowShort: true,
};

const settings: Settings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 0,
};

const day: DayState = {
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

function run(over: {
  signal?: Partial<Signal>;
  market?: Partial<MarketContext>;
  config?: SymbolConfig | undefined;
  configMissing?: true;
  settings?: Partial<Settings>;
  open?: readonly OpenPosition[];
  day?: Partial<DayState>;
}): Decision {
  const config = over.configMissing ? undefined : (over.config ?? bothSides);
  return decide(
    { ...sellSignal, ...over.signal },
    { ...market, ...over.market },
    config,
    { ...settings, ...over.settings },
    over.open ?? [],
    { ...day, ...over.day },
  );
}

function openPos(symbol: string, side: "LONG" | "SHORT"): OpenPosition {
  return {
    symbol,
    qty: 10,
    entryPrice: 2500,
    slPrice: side === "LONG" ? 2475 : 2525,
    targetPrice: side === "LONG" ? 2550 : 2450,
    product: "MIS",
    openedAt: NOW_INSIDE,
    side,
  };
}

describe("decide — SELL opens a SHORT", () => {
  it("PLACEs a SELL OrderIntent (MIS, configured qty + pcts) when every gate passes", () => {
    expect(run({})).toEqual({
      type: "PLACE",
      order: {
        symbol: "RELIANCE",
        side: "SELL",
        qty: 10,
        product: "MIS",
        slPct: 1,
        targetPct: 2,
        strategyId: null,
        mode: "live",
      },
    });
  });

  it("BUY on a both-sides symbol still PLACEs a BUY (long unchanged)", () => {
    const d = run({ signal: { action: "BUY" } });
    expect(d.type).toBe("PLACE");
    if (d.type === "PLACE") expect(d.order.side).toBe("BUY");
  });

  it("stamps mode='paper' on a SELL intent when global paper mode is on", () => {
    const d = run({ settings: { globalPaperMode: true, totalCapital: 1_000_000 } });
    expect(d.type).toBe("PLACE");
    if (d.type === "PLACE") expect(d.order.mode).toBe("paper");
  });

  it("an unknown action is still bad_action", () => {
    // v3: EXIT is a real action now (exit_not_enabled on a v2 symbol); "CLOSE" is still unknown.
    const d = run({ signal: { action: "CLOSE" as unknown as "SELL" } });
    expect(d).toEqual({ type: "SKIP", reason: "bad_action" });
  });

  it("the engine itself is case-sensitive ('sell' → bad_action); the webhook normalises case", () => {
    const d = run({ signal: { action: "sell" as unknown as "SELL" } });
    expect(d).toEqual({ type: "SKIP", reason: "bad_action" });
  });
});

describe("decide — per-symbol allowLong / allowShort (side_not_allowed)", () => {
  it("SELL is skipped side_not_allowed when allowShort is false", () => {
    expect(run({ config: { ...bothSides, allowShort: false } })).toEqual({
      type: "SKIP",
      reason: "side_not_allowed",
    });
  });

  it("SELL is skipped side_not_allowed when allowShort is ABSENT (fail-safe default OFF)", () => {
    const { allowShort: _s, ...noShortFlag } = bothSides;
    expect(run({ config: noShortFlag })).toEqual({ type: "SKIP", reason: "side_not_allowed" });
  });

  it("BUY is skipped side_not_allowed when allowLong is false", () => {
    expect(run({ signal: { action: "BUY" }, config: { ...bothSides, allowLong: false } })).toEqual({
      type: "SKIP",
      reason: "side_not_allowed",
    });
  });

  it("BUY PLACEs when allowLong is ABSENT (default ON — existing symbols keep trading long)", () => {
    const { allowLong: _l, allowShort: _s, ...legacy } = bothSides;
    const d = run({ signal: { action: "BUY" }, config: legacy });
    expect(d.type).toBe("PLACE");
  });

  it("a short-only symbol PLACEs a SELL and skips a BUY", () => {
    const shortOnly = { ...bothSides, allowLong: false, allowShort: true };
    expect(run({ config: shortOnly }).type).toBe("PLACE");
    expect(run({ signal: { action: "BUY" }, config: shortOnly })).toEqual({
      type: "SKIP",
      reason: "side_not_allowed",
    });
  });
});

describe("decide — shorts are MIS only (short_requires_mis)", () => {
  it("SELL on a CNC symbol is skipped short_requires_mis (even if allowShort is somehow on)", () => {
    expect(run({ config: { ...bothSides, product: "CNC" } })).toEqual({
      type: "SKIP",
      reason: "short_requires_mis",
    });
  });

  it("SELL on a CNC symbol with allowShort off still reports short_requires_mis (more specific, runs first)", () => {
    expect(run({ config: { ...bothSides, product: "CNC", allowShort: false } })).toEqual({
      type: "SKIP",
      reason: "short_requires_mis",
    });
  });

  it("BUY on a CNC symbol is unaffected (long CNC still allowed)", () => {
    const d = run({ signal: { action: "BUY" }, config: { ...bothSides, product: "CNC" } });
    expect(d.type).toBe("PLACE");
    if (d.type === "PLACE") expect(d.order.product).toBe("CNC");
  });
});

describe("decide — gauntlet ORDER for the new gates", () => {
  it("bad_secret precedes the side gates", () => {
    expect(run({ signal: { secret: "nope" }, config: { ...bothSides, allowShort: false } })).toEqual({
      type: "SKIP",
      reason: "bad_secret",
    });
  });

  it("symbol_not_allowed precedes the side gates (unknown symbol / disabled)", () => {
    expect(run({ configMissing: true })).toEqual({ type: "SKIP", reason: "symbol_not_allowed" });
    expect(run({ config: { ...bothSides, enabled: false, product: "CNC" } })).toEqual({
      type: "SKIP",
      reason: "symbol_not_allowed",
    });
  });

  it("side_not_allowed precedes stopped_out_today", () => {
    expect(
      run({ config: { ...bothSides, allowShort: false }, day: { stoppedOutToday: ["RELIANCE"] } }),
    ).toEqual({ type: "SKIP", reason: "side_not_allowed" });
  });

  it("short_requires_mis precedes stopped_out_today", () => {
    expect(
      run({ config: { ...bothSides, product: "CNC" }, day: { stoppedOutToday: ["RELIANCE"] } }),
    ).toEqual({ type: "SKIP", reason: "short_requires_mis" });
  });
});

describe("decide — stop-loss lockout is per symbol, regardless of side", () => {
  it("a locked-out symbol blocks a SELL", () => {
    expect(run({ day: { stoppedOutToday: ["RELIANCE"] } })).toEqual({
      type: "SKIP",
      reason: "stopped_out_today",
    });
  });

  it("a locked-out symbol blocks a BUY on a both-sides symbol", () => {
    expect(run({ signal: { action: "BUY" }, day: { stoppedOutToday: ["RELIANCE"] } })).toEqual({
      type: "SKIP",
      reason: "stopped_out_today",
    });
  });
});

describe("decide — one position per symbol, either side (opposite signal ignored)", () => {
  it("SELL while a LONG is open on the symbol → position_exists (never closes the long)", () => {
    expect(run({ open: [openPos("RELIANCE", "LONG")] })).toEqual({
      type: "SKIP",
      reason: "position_exists",
    });
  });

  it("BUY while a SHORT is open on the symbol → position_exists", () => {
    expect(run({ signal: { action: "BUY" }, open: [openPos("RELIANCE", "SHORT")] })).toEqual({
      type: "SKIP",
      reason: "position_exists",
    });
  });

  it("SELL while a SHORT is already open → position_exists (no stacking)", () => {
    expect(run({ open: [openPos("RELIANCE", "SHORT")] })).toEqual({
      type: "SKIP",
      reason: "position_exists",
    });
  });

  it("a legacy open position with no side (= LONG) still blocks a SELL", () => {
    const { side: _side, ...legacy } = openPos("RELIANCE", "LONG");
    expect(run({ open: [legacy] })).toEqual({ type: "SKIP", reason: "position_exists" });
  });

  it("a position on a DIFFERENT symbol does not block a SELL", () => {
    expect(run({ open: [openPos("TCS", "LONG")] }).type).toBe("PLACE");
  });
});

describe("decide — shared gates apply unchanged to shorts", () => {
  it("max_positions counts both sides", () => {
    expect(
      run({
        settings: { maxOpenPositions: 2 },
        open: [openPos("TCS", "LONG"), openPos("INFY", "SHORT")],
      }),
    ).toEqual({ type: "SKIP", reason: "max_positions" });
  });

  it("daily_loss_halt blocks a SELL", () => {
    expect(run({ day: { halted: true } })).toEqual({ type: "SKIP", reason: "daily_loss_halt" });
  });

  it("outside_price_band blocks a SELL", () => {
    expect(run({ market: { ltp: 2600 } })).toEqual({ type: "SKIP", reason: "outside_price_band" });
  });

  it("insufficient_capital uses qty × LTP for a SELL too", () => {
    // 10 × 2500 = 25,000 needed; only 24,999 remaining.
    expect(run({ settings: { totalCapital: 24_999 } })).toEqual({
      type: "SKIP",
      reason: "insufficient_capital",
    });
    expect(run({ settings: { totalCapital: 25_000 } }).type).toBe("PLACE");
  });

  it("kill switch / hours / capital confirmation block a SELL", () => {
    expect(run({ settings: { killSwitch: false } })).toEqual({ type: "SKIP", reason: "kill_switch_off" });
    expect(run({ day: { capitalConfirmed: false } })).toEqual({
      type: "SKIP",
      reason: "capital_not_confirmed",
    });
    expect(run({ market: { now: new Date("2026-05-23T10:30:00.000Z") } })).toEqual({
      type: "SKIP",
      reason: "outside_hours",
    });
  });
});
