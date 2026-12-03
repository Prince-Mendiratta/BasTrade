// MCX M5 (lead's guard) — two config keys, ONE MCX underlying. The key is per TradingView ticker, so
// MCX:CRUDEOIL1!, MCX:CRUDEOIL2! and MCX:CRUDEOILF2027 all trade CRUDEOIL. Only one position per
// underlying may exist, and a ticker's alerts act only on its OWN position:
//   • an entry on another ticker of a held underlying → position_exists (gate 9, v2 and v3 alike);
//   • v3: an OPPOSITE signal on the other ticker is position_exists — never a reversal of the other
//     ticker's position; an EXIT on the other ticker finds no position of its own (exit_no_position);
//   • the ticker that holds it still reverses / exits it as before;
//   • NSE / NFO unchanged (F2's cross-ticker underlying match stays as it is there).
// (Refusing a second ENABLED MCX symbol on the same underlying at save time is the dashboard's: MCX M8,
// "mcx_underlying_taken".)

import { describe, it, expect } from "bun:test";
import type { Decision, OpenPosition, SymbolConfig } from "../../src/engine/types.ts";
import { openMcx, runMcx, type McxOver } from "../helpers/mcxEngine.ts";
import { positionFor } from "../../src/engine/signals.ts";

const reason = (d: Decision): string => (d.type === "SKIP" ? d.reason : d.type);
const V3: Partial<SymbolConfig> = { signalMode: "v3_long_short_exit" };
const ALERT_BAR = "2026-12-09T14:25:00Z";
const POS_BAR = "2026-12-09T10:00:00Z";

/** The open CRUDEOIL long held by the FRONT-month ticker's row. */
function frontLong(over: Partial<OpenPosition> = {}): OpenPosition {
  return openMcx({
    id: 7, symbol: "MCX:CRUDEOIL1!", underlying: "CRUDEOIL", qty: 100, lotSize: 100, capitalCharge: 80_000, riskAtStop: 3_000,
    strategyId: "kk-v9", signalBarTime: POS_BAR, ...over,
  });
}
/** An alert on the NEXT-month ticker's row (same underlying, another key). */
function nextTicker(over: McxOver = {}, v3 = true): Decision {
  return runMcx({
    ...over,
    config: { ...(v3 ? V3 : {}), symbol: "MCX:CRUDEOIL2!", ...over.config },
    signal: { symbol: "MCX:CRUDEOIL2!", strategyId: "kk-v9", barTime: ALERT_BAR, ...over.signal },
  });
}
function frontTicker(over: McxOver = {}): Decision {
  return runMcx({ ...over, config: { ...V3, ...over.config }, signal: { strategyId: "kk-v9", barTime: ALERT_BAR, ...over.signal } });
}

describe("one MCX underlying, two tickers", () => {
  it("an entry on the other ticker is position_exists (v2 and v3, both sides; a pending row counts)", () => {
    for (const action of ["BUY", "SELL"] as const) {
      expect(reason(nextTicker({ signal: { action }, open: [frontLong()] }, false))).toBe("position_exists");
    }
    // v3, the same side as the held position.
    expect(reason(nextTicker({ signal: { action: "BUY" }, open: [frontLong()] }))).toBe("position_exists");
  });

  it("v3: an OPPOSITE signal on the other ticker is position_exists — never a reversal of the other ticker's position", () => {
    expect(reason(nextTicker({ signal: { action: "SELL" }, open: [frontLong()] }))).toBe("position_exists");
    expect(reason(nextTicker({ signal: { action: "BUY" }, open: [frontLong({ side: "SHORT" })] }))).toBe("position_exists");
  });

  it("v3: an EXIT on the other ticker finds no position of its own (exit_no_position); the position stays", () => {
    expect(reason(nextTicker({ signal: { action: "EXIT" }, open: [frontLong()] }))).toBe("exit_no_position");
  });

  it("the ticker that holds it still reverses and exits it (unchanged)", () => {
    expect(frontTicker({ signal: { action: "SELL" }, open: [frontLong()] })).toStrictEqual({ type: "REVERSE", close: { positionId: 7, symbol: "MCX:CRUDEOIL1!", side: "LONG" }, to: "SHORT" });
    expect(frontTicker({ signal: { action: "EXIT" }, open: [frontLong()] })).toStrictEqual({ type: "EXIT", close: { positionId: 7, symbol: "MCX:CRUDEOIL1!", side: "LONG" } });
  });

  it("positionFor: an MCX config matches its own key only; NFO keeps F2's underlying match", () => {
    const mcxCfg = { symbol: "MCX:CRUDEOIL2!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, kind: "FUT", underlying: "CRUDEOIL", exchange: "MCX" } as SymbolConfig;
    expect(positionFor([frontLong()], mcxCfg)).toBeUndefined();
    expect(positionFor([frontLong({ symbol: "MCX:CRUDEOIL2!" })], mcxCfg)?.id).toBe(7);
    const nifty = { ...mcxCfg, symbol: "NIFTY1!", underlying: "NIFTY", exchange: undefined } as SymbolConfig;
    expect(positionFor([frontLong({ symbol: "NIFTY2!", underlying: "NIFTY", exchange: "NFO" })], nifty)?.id).toBe(7);
  });
});
