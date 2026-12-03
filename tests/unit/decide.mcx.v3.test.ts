// MCX M4 × trading rules v3 — GO LONG / GO SHORT / EXIT on an MCX symbol (pure engine). TDD: red first.
//
// A CLOSE (an EXIT, or the close half of a REVERSE) reduces risk: no entry gate applies — not even the
// MCX master switch or the day's coverage. On MCX it needs MCX's session, up to M2's latestSquareOff
// (Angel's cut-off − the margin: Angel accepts no fresh intraday order from the cut-off, 00-facts A8),
// never NSE's tradingStart..tradingEnd. A v3 ENTRY on MCX, and the
// NEW side of a reversal (decided again once the close is booked), runs every MCX gate.

import { describe, it, expect } from "bun:test";
import type { Decision, OpenPosition, SymbolConfig } from "../../src/engine/types.ts";
import { GOLDM_JAN } from "../helpers/mcx.ts";
import { MCX_DATE, istAt, mcxDayOf, openMcx, runMcx, type McxOver } from "../helpers/mcxEngine.ts";

/** SKIP → its reason; otherwise the decision type (PLACE / EXIT / REVERSE). */
const reason = (d: Decision): string => (d.type === "SKIP" ? d.reason : d.type);

const V3: Partial<SymbolConfig> = { signalMode: "v3_long_short_exit" };
/** The 19:55 IST bar of 9 Dec 2026 (the alert); the open position came from the 15:30 IST bar. */
const ALERT_BAR = "2026-12-09T14:25:00Z";
const POS_BAR = "2026-12-09T10:00:00Z";

/** The open CRUDEOIL long the v3 alerts act on (same symbol, same strategy, an earlier bar). */
function crudeLong(over: Partial<OpenPosition> = {}): OpenPosition {
  return openMcx({
    id: 7, symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", qty: 100, lotSize: 100, capitalCharge: 80_000, riskAtStop: 3_000,
    strategyId: "kk-v9", signalBarTime: POS_BAR, ...over,
  });
}

function v3(over: McxOver = {}): Decision {
  return runMcx({ ...over, config: { ...V3, ...over.config }, signal: { strategyId: "kk-v9", barTime: ALERT_BAR, ...over.signal } });
}

const closeOf = { positionId: 7, symbol: "MCX:CRUDEOIL1!", side: "LONG" } as const;

describe("v3 EXIT on MCX — the MCX session up to M2's latestSquareOff, whatever NSE's window says", () => {
  it("an EXIT at 20:00 IST (NSE closed, MCX open) closes the position", () => {
    expect(v3({ signal: { action: "EXIT" }, open: [crudeLong()] })).toStrictEqual({ type: "EXIT", close: closeOf });
  });

  it("closing reduces risk: no MCX entry gate applies (MCX switched off, unconfigured, halted, killed)", () => {
    for (const settings of [{ mcxEnabled: false }, { mcxMarginBudget: undefined }, { killSwitch: false }]) {
      expect(v3({ signal: { action: "EXIT" }, open: [crudeLong()], settings })).toStrictEqual({ type: "EXIT", close: closeOf });
    }
    expect(v3({ signal: { action: "EXIT" }, open: [crudeLong()], day: { halted: true } })).toStrictEqual({ type: "EXIT", close: closeOf });
  });

  it("from the MCX open (09:00, before the 09:15 entry start) to M2's latestSquareOff (23:38 winter; 23:08 on a devolvement day) — never AT Angel's cut-off", () => {
    const at = (date: string, hhmm: string) => reason(v3({ signal: { action: "EXIT", barTime: `${date}T03:00:00Z` }, open: [crudeLong({ signalBarTime: `${date}T02:00:00Z` })], at: { date, hhmm } }));
    expect(at(MCX_DATE, "08:59")).toBe("outside_hours");
    expect(at(MCX_DATE, "09:00")).toBe("EXIT");
    expect(at(MCX_DATE, "23:38")).toBe("EXIT");
    expect(at(MCX_DATE, "23:39")).toBe("outside_hours");
    expect(at(MCX_DATE, "23:40")).toBe("outside_hours");
    expect(at("2026-12-16", "23:08")).toBe("EXIT");
    expect(at("2026-12-16", "23:09")).toBe("outside_hours");
  });

  it("an uncovered day (24 Nov 2026: devolvement status unknown) still allows the close; a new entry is refused", () => {
    const date = "2026-11-24";
    const pos = crudeLong({ signalBarTime: `${date}T02:00:00Z` });
    expect(reason(v3({ signal: { action: "EXIT", barTime: `${date}T14:25:00Z` }, open: [pos], at: { date, hhmm: "20:00" } }))).toBe("EXIT");
    expect(reason(v3({ signal: { barTime: `${date}T14:25:00Z` }, open: [], at: { date, hhmm: "20:00" } }))).toBe("outside_hours");
  });

  it("no MCX session that day (Saturday, 25 Dec) → outside_hours", () => {
    for (const date of ["2026-12-05", "2026-12-25"]) {
      expect(mcxDayOf(date)).toBeNull();
      const d = v3({ signal: { action: "EXIT", barTime: `${date}T03:00:00Z` }, open: [crudeLong({ signalBarTime: `${date}T02:00:00Z` })], at: { date, hhmm: "12:00" } });
      expect(reason(d)).toBe("outside_hours");
    }
  });

  it("the v3 close guards still run first (no position, another strategy, an older alert)", () => {
    expect(reason(v3({ signal: { action: "EXIT" }, open: [] }))).toBe("exit_no_position");
    expect(reason(v3({ signal: { action: "EXIT", strategyId: "other" }, open: [crudeLong()] }))).toBe("exit_strategy_mismatch");
    expect(reason(v3({ signal: { action: "EXIT", barTime: "2026-12-09T09:00:00Z" }, open: [crudeLong()] }))).toBe("exit_older_than_position");
  });
});

describe("v3 reversal on MCX — the close half like an EXIT; the NEW side through every MCX gate", () => {
  it("GO SHORT on an open long at 20:00 → REVERSE (even with MCX switched off: the close reduces risk)", () => {
    const rev = { type: "REVERSE", close: closeOf, to: "SHORT" } as const;
    expect(v3({ signal: { action: "SELL" }, open: [crudeLong()] })).toStrictEqual(rev);
    expect(v3({ signal: { action: "SELL" }, open: [crudeLong()], settings: { mcxEnabled: false } })).toStrictEqual(rev);
  });

  it("past M2's latestSquareOff the close half is refused (outside_hours)", () => {
    expect(reason(v3({ signal: { action: "SELL" }, open: [crudeLong()], market: { now: istAt(MCX_DATE, "23:38") } }))).toBe("REVERSE");
    expect(reason(v3({ signal: { action: "SELL" }, open: [crudeLong()], market: { now: istAt(MCX_DATE, "23:39") } }))).toBe("outside_hours");
  });

  it("the new side (decided again once flat) runs the MCX gates: hours, the switch, the margin budget", () => {
    const newSide = (over: McxOver = {}) => v3({ signal: { action: "SELL" }, open: [], ...over });
    expect(newSide().type).toBe("PLACE");
    expect(reason(newSide({ at: { date: MCX_DATE, hhmm: "22:31" } }))).toBe("outside_hours"); // past the 22:30 last entry
    expect(reason(newSide({ settings: { mcxEnabled: false } }))).toBe("segment_disabled");
    expect(reason(newSide({ settings: { mcxMarginBudget: 79_999 } }))).toBe("insufficient_margin");
    expect(reason(newSide({ instrument: { noEntryFrom: MCX_DATE } }))).toBe("contract_unresolved");
  });
});

describe("v3 entries on MCX — a points stop (default 30) × pointValue, no target", () => {
  it("CRUDEOIL: 100 × 30 × 1 = ₹3,000 at the stop", () => {
    const d = v3();
    if (d.type !== "PLACE") throw new Error(JSON.stringify(d));
    expect(d.order.exit).toStrictEqual({ mode: "points", sl: 30, target: 0, noTarget: true });
    expect(d.order.riskAtStop).toBe(3_000);
  });

  it("GOLDM: 100 × 30 × 0.1 = ₹300 at the stop", () => {
    const d = v3({
      signal: { symbol: "MCX:GOLDM1!", price: 130_000 },
      market: { ltp: 130_000 },
      config: { symbol: "MCX:GOLDM1!", underlying: "GOLDM" },
      instrument: { ...GOLDM_JAN, noEntryFrom: "2026-12-21", marginPerLot: 90_000, chartContractLtp: undefined },
    });
    if (d.type !== "PLACE") throw new Error(JSON.stringify(d));
    expect(d.order.riskAtStop).toBe(300);
  });

  it("an MCX v3 entry outside the MCX window or with MCX off is refused", () => {
    expect(reason(v3({ at: { date: MCX_DATE, hhmm: "09:14" } }))).toBe("outside_hours");
    expect(reason(v3({ settings: { mcxEnabled: false } }))).toBe("segment_disabled");
  });

  it("a delayed MCX chart ({{exchange}} MCX_DLY) opens nothing, like any other; its EXIT still closes (v3)", () => {
    expect(reason(v3({ signal: { exchange: "MCX_DLY" } }))).toBe("delayed_data_alert");
    expect(reason(v3({ signal: { exchange: "MCX" } }))).toBe("PLACE");
    expect(reason(v3({ signal: { action: "EXIT", exchange: "MCX_DLY" }, open: [crudeLong()] }))).toBe("EXIT");
  });
});
