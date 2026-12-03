// Task 1.2 — Full §7 decision gauntlet (pure engine).
// Written BEFORE implementation (TDD: red → green).
//
// Strategy: every SKIP case starts from a happy-path base and breaks EXACTLY the gate
// under test, leaving all prior gates passing. That proves both the reason AND the
// ordering (a later gate can only fire if every earlier gate passed).
//
// The idempotency step (§7 step 3) is intentionally NOT here — it is a stateful DB
// insert that lives in the webhook (Task 1.3); the pure engine implements every
// other step.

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

// 10:00 IST (= 04:30 UTC) — comfortably inside 09:15–15:15.
const NOW_INSIDE = new Date("2026-05-23T04:30:00.000Z");

const baseSignal: Signal = {
  secret: SECRET,
  symbol: "RELIANCE",
  price: 2500,
  barTime: "1716450900",
  action: "BUY",
};

const baseMarket: MarketContext = { ltp: 2500, now: NOW_INSIDE };

const baseConfig: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 2, // floor = 2500 * 0.98 = 2450
  bandUpperPct: 2, // ceil  = 2500 * 1.02 = 2550
};

const baseSettings: Settings = {
  killSwitch: true, // armed = trading allowed
  maxOpenPositions: 5,
  maxDailyLoss: 0,
  totalCapital: 1_000_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  // Phase 4 fixtures: paper-mode OFF here so the gauntlet's existing semantics are
  // unaffected (decide() looks at the existing fields; the new mode/capital fields are
  // only consumed in Batch J).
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

// Convenience runner over the happy-path base with per-test overrides.
function run(over: {
  signal?: Partial<Signal>;
  market?: Partial<MarketContext>;
  config?: SymbolConfig | undefined;
  configMissing?: true;
  settings?: Partial<Settings>;
  open?: readonly OpenPosition[];
  day?: Partial<DayState>;
}): Decision {
  const signal = { ...baseSignal, ...over.signal };
  const market = { ...baseMarket, ...over.market };
  const config = over.configMissing
    ? undefined
    : over.config !== undefined
      ? over.config
      : baseConfig;
  const settings = { ...baseSettings, ...over.settings };
  const day = { ...baseDay, ...over.day };
  return decide(signal, market, config, settings, over.open ?? [], day);
}

function openPos(symbol: string): OpenPosition {
  return {
    symbol,
    qty: 10,
    entryPrice: 2500,
    slPrice: 2475,
    targetPrice: 2550,
    product: "MIS",
    openedAt: NOW_INSIDE,
  };
}

describe("decide gauntlet — happy path", () => {
  it("PLACEs the configured OrderIntent when every gate passes", () => {
    // J.1 — strategyId threads through as null when the signal didn't carry one.
    // K.3 — mode is derived from the same (settings, symbolConfig) snapshot the gauntlet
    //       evaluated against, so the broker can route by the lane the gauntlet read.
    expect(run({})).toEqual({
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

describe("decide — K.3 mode resolution on the OrderIntent", () => {
  it("derives mode='paper' when settings.globalPaperMode is on", () => {
    const decision = run({ settings: { globalPaperMode: true, paperTotalCapital: 1_000_000 } });
    expect(decision.type).toBe("PLACE");
    if (decision.type === "PLACE") expect(decision.order.mode).toBe("paper");
  });

  it("derives mode='paper' when the symbolConfig.paperMode is on (global off)", () => {
    const decision = run({
      config: { ...baseConfig, paperMode: true },
    });
    expect(decision.type).toBe("PLACE");
    if (decision.type === "PLACE") expect(decision.order.mode).toBe("paper");
  });

  it("derives mode='live' when both global and per-symbol paperMode are off", () => {
    const decision = run({ config: { ...baseConfig, paperMode: false } });
    expect(decision.type).toBe("PLACE");
    if (decision.type === "PLACE") expect(decision.order.mode).toBe("live");
  });
});

describe("decide gauntlet — each SKIP reason in isolation (in §7 order)", () => {
  it("1. bad_secret — empty configured secret fails closed even on empty signal.secret", () => {
    // Config drift / fresh DB / restored backup: settings.webhookSecret = "" must not
    // authenticate ANYTHING, including an empty signal.secret (would otherwise be "" === "").
    expect(run({ signal: { secret: "" }, settings: { webhookSecret: "" } })).toEqual({
      type: "SKIP",
      reason: "bad_secret",
    });
  });

  it("1. bad_secret", () => {
    expect(run({ signal: { secret: "nope" } })).toEqual({ type: "SKIP", reason: "bad_secret" });
  });

  it("2. bad_action", () => {
    // Batch B (v2): SELL is now a valid action (open a SHORT), so an UNKNOWN action stands in
    // for the "not a recognised entry action" case this gate covers.
    const d = decide(
      // v3: EXIT is a real action now (exit_not_enabled on a v2 symbol); "CLOSE" is still unknown.
      { ...baseSignal, action: "CLOSE" } as unknown as Signal,
      baseMarket,
      baseConfig,
      baseSettings,
      [],
      baseDay,
    );
    expect(d).toEqual({ type: "SKIP", reason: "bad_action" });
  });

  it("4. symbol_not_allowed (config undefined)", () => {
    expect(run({ configMissing: true })).toEqual({ type: "SKIP", reason: "symbol_not_allowed" });
  });

  it("4. symbol_not_allowed (config disabled)", () => {
    expect(run({ config: { ...baseConfig, enabled: false } })).toEqual({
      type: "SKIP",
      reason: "symbol_not_allowed",
    });
  });

  it("5. stopped_out_today", () => {
    expect(run({ day: { stoppedOutToday: ["RELIANCE"] } })).toEqual({
      type: "SKIP",
      reason: "stopped_out_today",
    });
  });

  it("6. capital_not_confirmed", () => {
    expect(run({ day: { capitalConfirmed: false } })).toEqual({
      type: "SKIP",
      reason: "capital_not_confirmed",
    });
  });

  it("7. kill_switch_off (disarmed = killSwitch false)", () => {
    expect(run({ settings: { killSwitch: false } })).toEqual({
      type: "SKIP",
      reason: "kill_switch_off",
    });
  });

  it("8. outside_hours — before the window (08:30 IST)", () => {
    // 03:00 UTC = 08:30 IST, before 09:15.
    expect(run({ market: { now: new Date("2026-05-23T03:00:00.000Z") } })).toEqual({
      type: "SKIP",
      reason: "outside_hours",
    });
  });

  it("8. outside_hours — after the window (16:30 IST)", () => {
    // 11:00 UTC = 16:30 IST, after 15:15.
    expect(run({ market: { now: new Date("2026-05-23T11:00:00.000Z") } })).toEqual({
      type: "SKIP",
      reason: "outside_hours",
    });
  });

  it("8. inside the window passes the hours gate (09:15 boundary inclusive)", () => {
    // 03:45 UTC = 09:15 IST exactly — the lower bound is inclusive.
    expect(run({ market: { now: new Date("2026-05-23T03:45:00.000Z") } }).type).toBe("PLACE");
  });

  it("8. inside the window passes the hours gate (15:15 boundary inclusive)", () => {
    // 09:45 UTC = 15:15 IST exactly — the upper bound is inclusive.
    expect(run({ market: { now: new Date("2026-05-23T09:45:00.000Z") } }).type).toBe("PLACE");
  });

  it("9. position_exists", () => {
    expect(run({ open: [openPos("RELIANCE")] })).toEqual({
      type: "SKIP",
      reason: "position_exists",
    });
  });

  it("10. max_positions (count >= cap, different symbols)", () => {
    expect(
      run({
        settings: { maxOpenPositions: 2 },
        open: [openPos("TCS"), openPos("INFY")],
      }),
    ).toEqual({ type: "SKIP", reason: "max_positions" });
  });

  it("11. daily_loss_halt", () => {
    expect(run({ day: { halted: true } })).toEqual({ type: "SKIP", reason: "daily_loss_halt" });
  });

  it("12. outside_price_band — LTP below floor", () => {
    // floor = 2450; LTP 2449 is just below.
    expect(run({ market: { ltp: 2449 } })).toEqual({
      type: "SKIP",
      reason: "outside_price_band",
    });
  });

  it("12. outside_price_band — LTP above ceil", () => {
    // ceil = 2550; LTP 2551 is just above.
    expect(run({ market: { ltp: 2551 } })).toEqual({
      type: "SKIP",
      reason: "outside_price_band",
    });
  });

  it("13. insufficient_capital", () => {
    // qty 10 × LTP 2500 = 25000 > remaining (totalCapital 24999 − deployed 0).
    expect(run({ settings: { totalCapital: 24999 } })).toEqual({
      type: "SKIP",
      reason: "insufficient_capital",
    });
  });

  it("13. insufficient_capital accounts for already-deployed capital", () => {
    // remaining = 30000 − 6000 = 24000 < 25000 needed.
    expect(run({ settings: { totalCapital: 30000 }, day: { deployedCapital: 6000 } })).toEqual({
      type: "SKIP",
      reason: "insufficient_capital",
    });
  });
});

describe("decide gauntlet — price-band math + fail-safes", () => {
  it("LTP exactly on the floor is in-band (inclusive)", () => {
    expect(run({ market: { ltp: 2450 } }).type).toBe("PLACE"); // floor
  });

  it("LTP exactly on the ceil is in-band (inclusive)", () => {
    expect(run({ market: { ltp: 2550 } }).type).toBe("PLACE"); // ceil
  });

  it("fail-safe: non-finite LTP (NaN) → outside_price_band, never trades", () => {
    expect(run({ market: { ltp: NaN } })).toEqual({
      type: "SKIP",
      reason: "outside_price_band",
    });
  });

  it("fail-safe: non-finite signal.price → outside_price_band, never trades", () => {
    expect(run({ signal: { price: NaN } })).toEqual({
      type: "SKIP",
      reason: "outside_price_band",
    });
  });

  it("fail-safe: Infinity LTP → outside_price_band", () => {
    expect(run({ market: { ltp: Infinity } })).toEqual({
      type: "SKIP",
      reason: "outside_price_band",
    });
  });
});

describe("decide gauntlet — capital threshold math", () => {
  it("qty×LTP exactly equal to remaining capital is allowed (not >)", () => {
    // 10 × 2500 = 25000; remaining exactly 25000 → fits.
    expect(run({ settings: { totalCapital: 25000 } }).type).toBe("PLACE");
  });
});
