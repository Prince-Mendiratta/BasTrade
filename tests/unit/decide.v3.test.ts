// Trading rules v3 — GO LONG / GO SHORT / EXIT signals with reversal (pure engine).
// Written BEFORE implementation (TDD: red → green). Spec: docs/specs/trading-decisions-v3-signals.md.
//
// Scoped per symbol: signalMode "v3_long_short_exit" opts a symbol in; absent = "v2_entry_only" and the
// symbol decides exactly as before (an EXIT on it is `exit_not_enabled`).
//
//   | Alert            | Flat       | Long                     | Short                    |
//   | GO LONG  (BUY)   | open long  | ignore (position_exists) | REVERSE → close, then open long  |
//   | GO SHORT (SELL)  | open short | REVERSE → close, then open short | ignore (position_exists) |
//   | EXIT             | ignore (exit_no_position) | EXIT (close) | EXIT (close)          |
//
// A close (EXIT, or the close half of a REVERSE) reduces risk, so the ENTRY gates do not apply to it
// (kill switch, capital confirmation, daily-loss halt, lockout, the symbol's enabled flag, the last-
// entry time); it still needs the exchange open (tradingStart..tradingEnd) and:
//   position_pending           the position's entry has not filled yet
//   exit_strategy_mismatch     the alert's strategyId is not the one that opened the position
//   exit_older_than_position   the position was opened by a LATER bar than the alert's (or the order
//                              of the two cannot be proven)
// The open half of a REVERSE is a separate, later PLACE decision (the full entry gauntlet) taken only
// after the close is confirmed — the engine never returns both at once.
//
// Exits of a v3 symbol: a stop in POINTS (slPoints, default 30), no target unless targetMode "fixed"
// (then targetPoints, required). A `{{exchange}}` ending in _DLY (delayed chart data): an ENTRY (and a
// reversal's new side) is refused for every symbol (delayed_data_alert); an EXIT — or a reversal's close
// half — still closes (it reduces risk; the worker pages P2 delayed_data_exit).
//
// Review MED-2 / L6: an EQUITY v3 stop wider than 10% of the price (e.g. 30 points on a ₹25 stock) is
// invalid_exit_config; a v3 ENTRY whose `{{time}}` cannot be read is refused (bar_time_invalid: no
// EXIT could ever prove it newer than the position).

import { describe, it, expect } from "bun:test";
import { decide } from "../../src/engine/decide.ts";
import { DEFAULT_V3_STOP_POINTS, SAME_BAR_EXIT_MIN_GAP_MS } from "../../src/engine/signals.ts";
import type { Decision, DayState, MarketContext, OpenPosition, Settings, Signal, SymbolConfig } from "../../src/engine/types.ts";
import { runFut, reason as futReason } from "../helpers/futures.ts";

const SECRET = "shared-secret";
const ist = (hhmm: string) => new Date(`2026-05-23T${hhmm}:00+05:30`);
const NOW = ist("10:00");

const signal: Signal = {
  secret: SECRET,
  symbol: "RELIANCE",
  price: 2500,
  barTime: "2026-05-23T04:25:00Z", // the 09:55 IST bar
  action: "BUY",
  strategyId: "kk-v9",
};

const v3: SymbolConfig = {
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
  signalMode: "v3_long_short_exit",
};

const v2: SymbolConfig = { ...v3, signalMode: undefined };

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
  lastEntryTime: "14:55",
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

/** An OPEN v3 position opened by the 09:45 bar's alert. */
function open(side: "LONG" | "SHORT", over: Partial<OpenPosition> = {}): OpenPosition {
  return {
    id: 7,
    symbol: "RELIANCE",
    qty: 10,
    entryPrice: 2500,
    slPrice: side === "LONG" ? 2470 : 2530,
    targetPrice: 0,
    product: "MIS",
    openedAt: ist("09:50"),
    side,
    strategyId: "kk-v9",
    signalBarTime: "2026-05-23T04:15:00Z", // 09:45 IST
    ...over,
  };
}

function run(over: {
  signal?: Partial<Signal>;
  market?: Partial<MarketContext>;
  config?: Partial<SymbolConfig> | null;
  settings?: Partial<Settings>;
  open?: readonly OpenPosition[];
  day?: Partial<DayState>;
} = {}): Decision {
  const market: MarketContext = { ltp: 2500, now: NOW, ...over.market };
  return decide(
    { ...signal, ...over.signal },
    market,
    over.config === null ? undefined : { ...v3, ...over.config },
    { ...settings, ...over.settings },
    over.open ?? [],
    { ...day, ...over.day },
  );
}

const reason = (d: Decision): string => (d.type === "SKIP" ? d.reason : d.type);

describe("v3 — the action gate and delayed data", () => {
  it("EXIT is a valid action; anything else is still bad_action", () => {
    expect(reason(run({ signal: { action: "EXIT" }, open: [open("LONG")] }))).toBe("EXIT");
    expect(reason(run({ signal: { action: "CLOSE" as Signal["action"] } }))).toBe("bad_action");
    expect(reason(run({ signal: { action: "" as Signal["action"] } }))).toBe("bad_action");
  });

  it("an EXIT on a v2 (entry-only) symbol is exit_not_enabled — and a disabled v2 symbol is still symbol_not_allowed", () => {
    expect(reason(run({ config: { signalMode: undefined }, signal: { action: "EXIT" }, open: [open("LONG")] }))).toBe("exit_not_enabled");
    expect(reason(run({ config: { signalMode: "v2_entry_only" }, signal: { action: "EXIT" }, open: [open("LONG")] }))).toBe("exit_not_enabled");
    expect(reason(run({ config: { signalMode: undefined, enabled: false }, signal: { action: "EXIT" } }))).toBe("symbol_not_allowed");
  });

  it("v2 is unchanged: an opposite alert on an open symbol is position_exists (no reversal)", () => {
    expect(reason(run({ config: { signalMode: undefined }, signal: { action: "SELL" }, open: [open("LONG")] }))).toBe("position_exists");
  });

  it("an {{exchange}} ending _DLY (delayed chart): every ENTRY is refused, v2 or v3", () => {
    for (const exchange of ["NSE_DLY", "nse_dly", "MCX_DLY", "NSE_DLY "]) {
      expect(reason(run({ signal: { exchange } }))).toBe("delayed_data_alert");
      expect(reason(run({ signal: { exchange, action: "SELL" } }))).toBe("delayed_data_alert");
      expect(reason(run({ signal: { exchange }, config: { signalMode: undefined } }))).toBe("delayed_data_alert");
    }
  });

  it("…but a _DLY EXIT still closes, and a _DLY reversal still runs its close half (closing reduces risk)", () => {
    expect(reason(run({ signal: { exchange: "NSE_DLY", action: "EXIT" }, open: [open("LONG")] }))).toBe("EXIT");
    expect(reason(run({ signal: { exchange: "NSE_DLY", action: "SELL" }, open: [open("LONG")] }))).toBe("REVERSE");
  });

  it("a real-time exchange (or none) passes", () => {
    for (const exchange of ["NSE", "MCX", "BSE", null, undefined]) {
      expect(reason(run({ signal: { exchange } }))).toBe("PLACE");
    }
  });

  it("the secret is still checked first", () => {
    expect(reason(run({ signal: { secret: "nope", exchange: "NSE_DLY", action: "EXIT" } }))).toBe("bad_secret");
  });
});

describe("v3 — flat: GO LONG / GO SHORT open a position with a 30-point stop and no target", () => {
  it("BUY → PLACE a BUY with exit { points, sl 30, no target }", () => {
    const d = run();
    expect(d).toEqual({
      type: "PLACE",
      order: {
        symbol: "RELIANCE",
        side: "BUY",
        qty: 10,
        product: "MIS",
        slPct: 1,
        targetPct: 2,
        strategyId: "kk-v9",
        mode: "live",
        exit: { mode: "points", sl: DEFAULT_V3_STOP_POINTS, target: 0, noTarget: true },
      },
    });
    expect(DEFAULT_V3_STOP_POINTS).toBe(30);
  });

  it("SELL → PLACE a SELL (short) when allowShort is on; side_not_allowed when it is off", () => {
    const d = run({ signal: { action: "SELL" } });
    expect(d.type === "PLACE" && d.order.side).toBe("SELL");
    expect(reason(run({ signal: { action: "SELL" }, config: { allowShort: false } }))).toBe("side_not_allowed");
  });

  it("the stop in points is per symbol (slPoints overrides the 30 default)", () => {
    const d = run({ config: { slPoints: 12.5 } });
    expect(d.type === "PLACE" && d.order.exit).toEqual({ mode: "points", sl: 12.5, target: 0, noTarget: true });
  });

  it("targetMode fixed uses targetPoints; without a positive targetPoints it is invalid_exit_config", () => {
    const d = run({ config: { targetMode: "fixed", targetPoints: 60 } });
    expect(d.type === "PLACE" && d.order.exit).toEqual({ mode: "points", sl: 30, target: 60 });
    expect(reason(run({ config: { targetMode: "fixed" } }))).toBe("invalid_exit_config");
    expect(reason(run({ config: { targetMode: "fixed", targetPoints: 0 } }))).toBe("invalid_exit_config");
  });

  it("a non-positive stop is invalid_exit_config", () => {
    for (const slPoints of [0, -5, Number.NaN]) expect(reason(run({ config: { slPoints } }))).toBe("invalid_exit_config");
  });

  it("v3 ignores the % exit mode: the broker stop is always in points", () => {
    const d = run({ config: { exitMode: "pct" } });
    expect(d.type === "PLACE" && d.order.exit?.mode).toBe("points");
  });

  it("the entry gauntlet still applies to an open (kill switch, capital, lockout, hours, caps)", () => {
    expect(reason(run({ settings: { killSwitch: false } }))).toBe("kill_switch_off");
    expect(reason(run({ day: { capitalConfirmed: false } }))).toBe("capital_not_confirmed");
    expect(reason(run({ day: { stoppedOutToday: ["RELIANCE"] } }))).toBe("stopped_out_today");
    expect(reason(run({ market: { now: ist("14:58") } }))).toBe("outside_hours");
    expect(reason(run({ config: { enabled: false } }))).toBe("symbol_not_allowed");
  });

  it("review MED-2: an equity stop wider than 10% of the price is invalid_exit_config (30 points on a ₹25 stock)", () => {
    const at = (ltp: number, slPoints?: number) => reason(run({ signal: { price: ltp }, market: { ltp }, config: slPoints === undefined ? {} : { slPoints } }));
    expect(at(25)).toBe("invalid_exit_config");
    expect(at(299)).toBe("invalid_exit_config"); // 30 > 29.9
    expect(at(300)).toBe("PLACE"); // exactly 10%
    expect(at(25, 2)).toBe("PLACE");
    expect(at(25, 2.6)).toBe("invalid_exit_config");
  });

  it("review L6: a v3 entry whose bar time cannot be read is refused (bar_time_invalid); v2 is unchanged", () => {
    expect(reason(run({ signal: { barTime: "t1" } }))).toBe("bar_time_invalid");
    expect(reason(run({ signal: { barTime: "" } }))).toBe("bar_time_invalid");
    expect(reason(run({ signal: { barTime: "t1" }, config: { signalMode: undefined } }))).toBe("PLACE");
    expect(reason(run({ signal: { barTime: "1748000000" } }))).toBe("PLACE"); // epoch seconds read fine
  });

  it("an unknown signalMode is refused (never read as v2 or v3)", () => {
    expect(reason(run({ config: { signalMode: "v4" as SymbolConfig["signalMode"] } }))).toBe("symbol_not_allowed");
    expect(reason(run({ config: { signalMode: "v4" as SymbolConfig["signalMode"] }, signal: { action: "EXIT" }, open: [open("LONG")] }))).toBe("symbol_not_allowed");
  });
});

describe("v3 — EXIT", () => {
  it("long → EXIT closes the long (the position's id and side)", () => {
    expect(run({ signal: { action: "EXIT" }, open: [open("LONG")] })).toEqual({
      type: "EXIT",
      close: { positionId: 7, symbol: "RELIANCE", side: "LONG" },
    });
  });

  it("short → EXIT closes the short", () => {
    expect(run({ signal: { action: "EXIT" }, open: [open("SHORT")] })).toEqual({
      type: "EXIT",
      close: { positionId: 7, symbol: "RELIANCE", side: "SHORT" },
    });
  });

  it("flat → EXIT is ignored (exit_no_position) — e.g. the 30-point stop already filled", () => {
    expect(reason(run({ signal: { action: "EXIT" } }))).toBe("exit_no_position");
    expect(reason(run({ signal: { action: "EXIT" }, open: [open("LONG", { symbol: "TCS" })] }))).toBe("exit_no_position");
  });

  it("an EXIT closes only the position its own indicator opened (strategyId)", () => {
    expect(reason(run({ signal: { action: "EXIT", strategyId: "other" }, open: [open("LONG")] }))).toBe("exit_strategy_mismatch");
    expect(reason(run({ signal: { action: "EXIT", strategyId: null }, open: [open("LONG")] }))).toBe("exit_strategy_mismatch");
    expect(reason(run({ signal: { action: "EXIT", strategyId: "kk-v9" }, open: [open("LONG", { strategyId: null })] }))).toBe("exit_strategy_mismatch");
    // Both absent (the default bucket) match.
    expect(reason(run({ signal: { action: "EXIT", strategyId: null }, open: [open("LONG", { strategyId: null })] }))).toBe("EXIT");
  });

  it("a late EXIT never closes a position opened by a LATER bar (exit_older_than_position)", () => {
    // The position came from the 10:05 bar; the EXIT is for the 09:55 bar.
    const later = open("LONG", { signalBarTime: "2026-05-23T04:35:00Z", openedAt: ist("10:10") });
    expect(reason(run({ signal: { action: "EXIT" }, open: [later], market: { now: ist("10:15") } }))).toBe("exit_older_than_position");
  });

  it("an EXIT closes only a position from an EARLIER bar: on the entry's own bar it is for the previous position", () => {
    // The indicator fires "EXIT (opposite signal)" and "GO SHORT" on the SAME bar close. If the GO SHORT
    // arrives first, the reversal opens the short with that bar's time: the EXIT must not close it.
    const same = open("SHORT", { signalBarTime: signal.barTime });
    expect(reason(run({ signal: { action: "EXIT" }, open: [same] }))).toBe("exit_older_than_position");
    const earlier = open("LONG", { signalBarTime: "2026-05-23T04:20:00Z" });
    expect(reason(run({ signal: { action: "EXIT" }, open: [earlier] }))).toBe("EXIT");
  });

  describe("same-bar EXIT tie-break on firedAt ({{timenow}}): a strategy's intrabar stop exit", () => {
    // A strategy's entry fills at the bar's open and its stop can fill inside the SAME bar: its EXIT
    // carries the entry's {{time}}. It closes when it fired >= SAME_BAR_EXIT_MIN_GAP_MS after the
    // opening alert; the indicator's same-bar-close pair (EXIT + GO SHORT, ~1 s apart) stays refused.
    const ENTRY_FIRED = "2026-05-23T04:25:00Z"; // the opening alert, on the 09:55 bar
    const sameBar = (over: Partial<OpenPosition> = {}) => open("LONG", { signalBarTime: signal.barTime, signalFiredAt: ENTRY_FIRED, ...over });
    const exitAt = (firedAt: string | null | undefined, pos: OpenPosition) =>
      reason(run({ signal: { action: "EXIT", firedAt }, open: [pos], market: { now: ist("10:01") } }));

    it("(a) same bar, the EXIT fired 5 min after the entry → closes", () => {
      expect(exitAt("2026-05-23T04:30:00Z", sameBar())).toBe("EXIT");
      // epoch-ms {{timenow}} reads too
      expect(exitAt(String(Date.parse("2026-05-23T04:30:00Z")), sameBar())).toBe("EXIT");
    });

    it("(b) same bar, the EXIT fired 0.5 s after (the indicator's EXIT + GO SHORT pair) → skipped", () => {
      expect(exitAt("2026-05-23T04:25:00.500Z", sameBar())).toBe("exit_older_than_position");
      // the boundary: just under the gap is refused, the gap itself closes
      expect(SAME_BAR_EXIT_MIN_GAP_MS).toBe(2000);
      expect(exitAt("2026-05-23T04:25:01.999Z", sameBar())).toBe("exit_older_than_position");
      expect(exitAt("2026-05-23T04:25:02Z", sameBar())).toBe("EXIT");
      // an EXIT that fired BEFORE the opening alert is refused
      expect(exitAt("2026-05-23T04:24:00Z", sameBar())).toBe("exit_older_than_position");
    });

    it("(c) same bar, a firedAt missing or unreadable on either side → skipped (today's rule)", () => {
      expect(exitAt(undefined, sameBar())).toBe("exit_older_than_position");
      expect(exitAt(null, sameBar())).toBe("exit_older_than_position");
      expect(exitAt("junk", sameBar())).toBe("exit_older_than_position");
      expect(exitAt("2026-05-23T04:30:00Z", sameBar({ signalFiredAt: null }))).toBe("exit_older_than_position");
      expect(exitAt("2026-05-23T04:30:00Z", sameBar({ signalFiredAt: undefined }))).toBe("exit_older_than_position");
      expect(exitAt("2026-05-23T04:30:00Z", sameBar({ signalFiredAt: "junk" }))).toBe("exit_older_than_position");
      // without the position's bar time there is no "same bar" to break a tie on (the fill-time rule)
      expect(exitAt("2026-05-23T04:30:00Z", sameBar({ signalBarTime: null, openedAt: ist("09:55") }))).toBe("exit_older_than_position");
    });

    it("(d) an EARLIER bar → closes (unchanged, firedAt not needed)", () => {
      expect(exitAt(null, sameBar({ signalBarTime: "2026-05-23T04:20:00Z" }))).toBe("EXIT");
    });

    it("(e) a LATER bar → skipped (unchanged), however late the EXIT fired", () => {
      expect(exitAt("2026-05-23T05:00:00Z", sameBar({ signalBarTime: "2026-05-23T04:30:00Z" }))).toBe("exit_older_than_position");
    });

    it("a reversal's close half is unchanged: the same bar is refused whatever the firedAt gap", () => {
      const d = run({ signal: { action: "SELL", firedAt: "2026-05-23T04:30:00Z" }, open: [sameBar()], market: { now: ist("10:01") } });
      expect(reason(d)).toBe("exit_older_than_position");
    });
  });

  it("without the entry's bar time its fill time must be BEFORE the EXIT's bar opened (a fill during or after it is kept)", () => {
    const noBar = (openedAt: Date) => open("LONG", { signalBarTime: null, openedAt });
    expect(reason(run({ signal: { action: "EXIT" }, open: [noBar(ist("09:50"))] }))).toBe("EXIT");
    expect(reason(run({ signal: { action: "EXIT" }, open: [noBar(ist("09:56"))] }))).toBe("exit_older_than_position");
  });

  it("an EXIT whose bar time cannot be read is refused (the order cannot be proven; the stop protects)", () => {
    expect(reason(run({ signal: { action: "EXIT", barTime: "t1" }, open: [open("LONG")] }))).toBe("exit_older_than_position");
  });

  it("after the order-types batch: an EXIT against a still-PENDING (LIMIT) entry is an EXIT — the caller cancels the entry", () => {
    expect(run({ signal: { action: "EXIT" }, open: [open("LONG", { pending: true })] })).toEqual({ type: "EXIT", close: { positionId: 7, symbol: "RELIANCE", side: "LONG" } });
    // The guards still apply to a pending row.
    expect(reason(run({ signal: { action: "EXIT", strategyId: "other" }, open: [open("LONG", { pending: true })] }))).toBe("exit_strategy_mismatch");
  });

  it("an EXIT is honoured whatever the ENTRY gates say (closing reduces risk)", () => {
    const pos = [open("LONG")];
    const exit = { action: "EXIT" as const };
    expect(reason(run({ signal: exit, open: pos, settings: { killSwitch: false } }))).toBe("EXIT");
    expect(reason(run({ signal: exit, open: pos, day: { capitalConfirmed: false } }))).toBe("EXIT");
    expect(reason(run({ signal: exit, open: pos, day: { halted: true } }))).toBe("EXIT");
    expect(reason(run({ signal: exit, open: pos, config: { enabled: false } }))).toBe("EXIT");
    expect(reason(run({ signal: exit, open: pos, settings: { maxOpenPositions: 1 } }))).toBe("EXIT");
    expect(reason(run({ signal: exit, open: pos, market: { ltp: Number.NaN } }))).toBe("EXIT");
    // After the last-entry time (14:55) but before tradingEnd: still closes.
    expect(reason(run({ signal: exit, open: pos, market: { now: ist("14:58") } }))).toBe("EXIT");
  });

  it("an EXIT outside the exchange window (tradingStart..tradingEnd) is outside_hours", () => {
    const pos = [open("LONG")];
    expect(reason(run({ signal: { action: "EXIT" }, open: pos, market: { now: ist("15:20") } }))).toBe("outside_hours");
    expect(reason(run({ signal: { action: "EXIT" }, open: pos, market: { now: ist("09:10") } }))).toBe("outside_hours");
  });

  it("an EXIT for an unknown symbol is symbol_not_allowed", () => {
    expect(reason(run({ signal: { action: "EXIT" }, config: null, open: [open("LONG")] }))).toBe("symbol_not_allowed");
  });

  it("a position row without an id cannot be targeted (exit_no_position, never a guess)", () => {
    expect(reason(run({ signal: { action: "EXIT" }, open: [open("LONG", { id: undefined })] }))).toBe("exit_no_position");
  });
});

describe("v3 — GO LONG / GO SHORT against an open position", () => {
  it("same side → ignored (position_exists)", () => {
    expect(reason(run({ signal: { action: "BUY" }, open: [open("LONG")] }))).toBe("position_exists");
    expect(reason(run({ signal: { action: "SELL" }, open: [open("SHORT")] }))).toBe("position_exists");
  });

  it("long + GO SHORT → REVERSE: close the long (then a short, decided after the close)", () => {
    expect(run({ signal: { action: "SELL" }, open: [open("LONG")] })).toEqual({
      type: "REVERSE",
      close: { positionId: 7, symbol: "RELIANCE", side: "LONG" },
      to: "SHORT",
    });
  });

  it("short + GO LONG → REVERSE: close the short, then a long", () => {
    expect(run({ signal: { action: "BUY" }, open: [open("SHORT")] })).toEqual({
      type: "REVERSE",
      close: { positionId: 7, symbol: "RELIANCE", side: "SHORT" },
      to: "LONG",
    });
  });

  it("the reversal's close has the EXIT's guards (strategy, order of bars, pending, hours)", () => {
    expect(reason(run({ signal: { action: "SELL", strategyId: "other" }, open: [open("LONG")] }))).toBe("exit_strategy_mismatch");
    expect(reason(run({ signal: { action: "SELL" }, open: [open("LONG", { pending: true })] }))).toBe("REVERSE"); // the pending entry is cancelled first
    const later = open("LONG", { signalBarTime: "2026-05-23T04:35:00Z", openedAt: ist("10:10") });
    expect(reason(run({ signal: { action: "SELL" }, open: [later], market: { now: ist("10:15") } }))).toBe("exit_older_than_position");
    expect(reason(run({ signal: { action: "SELL" }, open: [open("LONG")], market: { now: ist("15:20") } }))).toBe("outside_hours");
  });

  it("the close half ignores the entry gates (the open half is decided later, through the full gauntlet)", () => {
    const pos = [open("LONG")];
    expect(reason(run({ signal: { action: "SELL" }, open: pos, settings: { killSwitch: false } }))).toBe("REVERSE");
    expect(reason(run({ signal: { action: "SELL" }, open: pos, config: { allowShort: false } }))).toBe("REVERSE");
    expect(reason(run({ signal: { action: "SELL" }, open: pos, day: { halted: true } }))).toBe("REVERSE");
  });

  it("only the matching symbol's position counts", () => {
    expect(reason(run({ signal: { action: "SELL" }, open: [open("LONG", { symbol: "TCS" })] }))).toBe("PLACE");
  });
});

describe("v3 — index futures", () => {
  const v3Fut = { signalMode: "v3_long_short_exit" as const };

  it("a flat FUT GO LONG sizes its risk at the 30-point stop (lots × lotSize × 30)", () => {
    const d = runFut({ config: v3Fut });
    expect(d.type).toBe("PLACE");
    if (d.type !== "PLACE") return;
    expect(d.order.exit).toEqual({ mode: "points", sl: 30, target: 0, noTarget: true });
    expect(d.order.riskAtStop).toBe(65 * 30);
  });

  it("a FUT reversal matches the open position by its underlying", () => {
    const fut: OpenPosition = {
      id: 3, symbol: "NIFTY1!", qty: 65, entryPrice: 25_600, slPrice: 25_570, targetPrice: 0, product: "MIS",
      openedAt: new Date("2026-12-01T04:00:00.000Z"), side: "LONG", underlying: "NIFTY", kind: "FUT", lotSize: 65,
      capitalCharge: 190_000, riskAtStop: 1950, strategyId: null, signalBarTime: "2026-12-01T03:55:00Z",
    };
    const d = runFut({ config: v3Fut, signal: { action: "SELL", barTime: "2026-12-01T04:25:00Z" }, open: [fut] });
    expect(d).toEqual({ type: "REVERSE", close: { positionId: 3, symbol: "NIFTY1!", side: "LONG" }, to: "SHORT" });
    expect(futReason(runFut({ config: v3Fut, signal: { action: "BUY", barTime: "2026-12-01T04:25:00Z" }, open: [fut] }))).toBe("position_exists");
  });
});
