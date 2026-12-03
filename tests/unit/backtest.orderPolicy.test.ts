// Equity order-type swap — the backtest says WHICH order types it models, and models the new ones
// (written BEFORE the code). Per the trader-results rule every results doc states the exact config.
//
//   limit_sll (the default — what production runs since the swap), on 1-minute candles:
//     • entry: a marketable LIMIT at the signal price ± eqEntryBufferPct. It fills at the signal price
//       (as the legacy MARKET did) unless the NEXT minute never trades inside its limit (BUY: its low
//       above the limit; SELL: its high below) → outcome 'unfilled' (the entry TTL cancels it live):
//       no trade, no capital, no slot, no lockout.
//     • stop: SL-L. A candle that OPENS through the stop (a gap) exits at that candle's open — the
//       SL-L is left behind and the exit watchdog reprices it to the market; touched intrabar → the
//       stop level, as before.
//     • target / EOD square-off: unchanged.
//   market_slm (legacy): v1's model byte for byte (entry at the signal price, stops at the level).

import { describe, it, expect } from "bun:test";
import { replay, type BacktestSignal, type ReplayInput, type TradeOutcome } from "../../src/backtest/replay.ts";
import { buildReport, renderReportConsole, renderReportMarkdown } from "../../src/backtest/report.ts";
import type { Candle } from "../../src/broker/candles.ts";
import type { Settings, SymbolConfig } from "../../src/engine/types.ts";

const SECRET = "s";
const DATE = "2026-05-22";
const c = (hhmm: string, o: number, h: number, l: number, cl: number): Candle => ({ timestamp: `${DATE}T${hhmm}:00+05:30`, open: o, high: h, low: l, close: cl, volume: 1 });
const at = (hhmm: string) => `${DATE}T${hhmm}:00+05:30`;
const sig = (hhmm: string, action: "BUY" | "SELL" = "BUY", price = 1000): BacktestSignal => ({ secret: SECRET, symbol: "AAA", price, barTime: at(hhmm), action });
const config: SymbolConfig = { symbol: "AAA", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 5, bandUpperPct: 5, allowShort: true };
const settings: Settings = {
  killSwitch: true, maxOpenPositions: 5, maxDailyLoss: 0, totalCapital: 1_000_000, tradingStart: "09:15", tradingEnd: "15:15",
  webhookSecret: SECRET, globalPaperMode: false, paperTotalCapital: 0,
};
const input = (signals: BacktestSignal[], candles: Candle[], over: Partial<ReplayInput> = {}): ReplayInput => ({
  date: DATE, signals, candlesBySymbol: { AAA: candles }, configsBySymbol: { AAA: config }, settings, capitalConfirmed: true, ...over,
});
const trades = (r: ReturnType<typeof replay>) => r.outcomes.filter((o): o is TradeOutcome => o.kind === "trade");

describe("limit_sll entry — a marketable LIMIT that can miss", () => {
  const ranAway = [c("10:00", 999, 1001, 998, 1000), c("10:01", 1004, 1010, 1003, 1008), c("10:02", 1008, 1009, 1000, 1001), c("15:15", 1001, 1001, 1001, 1001)];

  it("the next minute never trades inside the BUY limit (low 1003 > 1002) → 'unfilled': no trade, no capital, the slot stays free", () => {
    const r = replay(input([sig("10:00"), sig("10:02")], ranAway, { orderPolicy: "limit_sll" }));
    expect(r.outcomes[0]).toMatchObject({ kind: "unfilled", symbol: "AAA", side: "LONG", qty: 10, entryTime: at("10:00") });
    expect((r.outcomes[0] as { limitPrice: number }).limitPrice).toBeCloseTo(1002, 9);
    expect(r.outcomes[1]!.kind).toBe("trade"); // not position_exists: the unfilled entry held nothing
    expect(r.finalDay.tradesCount).toBe(1);
  });

  it("it is the DEFAULT model (what production runs)", () => {
    expect(replay(input([sig("10:00")], ranAway)).outcomes[0]!.kind).toBe("unfilled");
  });

  it("the next minute trades inside the limit → filled at the signal price, exactly as the legacy MARKET", () => {
    const ok = [c("10:00", 999, 1001, 998, 1000), c("10:01", 1001, 1003, 1001.5, 1002), c("15:15", 1002, 1002, 1002, 1002)];
    const a = trades(replay(input([sig("10:00")], ok, { orderPolicy: "limit_sll" })));
    const b = trades(replay(input([sig("10:00")], ok, { orderPolicy: "market_slm" })));
    expect(a).toHaveLength(1);
    expect(a).toEqual(b);
    expect(a[0]!.entryPrice).toBe(1000);
  });

  it("SELL mirror: the next minute's high below the SELL limit (998) → unfilled", () => {
    const fell = [c("10:00", 1001, 1002, 999, 1000), c("10:01", 996, 997, 990, 992), c("15:15", 992, 992, 992, 992)];
    expect(replay(input([sig("10:00", "SELL")], fell)).outcomes[0]).toMatchObject({ kind: "unfilled", side: "SHORT" });
  });

  it("a wider buffer catches it (the trader's setting is modelled)", () => {
    expect(replay(input([sig("10:00")], ranAway, { entryBufferPct: 0.5 })).outcomes[0]!.kind).toBe("trade");
  });

  it("market_slm never misses (v1)", () => {
    expect(replay(input([sig("10:00")], ranAway, { orderPolicy: "market_slm" })).outcomes[0]!.kind).toBe("trade");
  });

  it("no next candle → no evidence it missed → filled", () => {
    expect(replay(input([sig("10:00")], [c("10:00", 999, 1001, 998, 1000)])).outcomes[0]!.kind).toBe("trade");
  });
});

describe("limit_sll stop — a gap through the SL-L exits at the gapping candle's open", () => {
  const entry = c("10:00", 999, 1001, 998, 1000);
  const fill = c("10:01", 1000, 1001, 999.5, 1000.5);
  it("LONG: a candle opening at 985 (through the 990 stop) exits at 985; market_slm keeps v1's 990", () => {
    const candles = [entry, fill, c("10:30", 985, 986, 980, 984), c("15:15", 984, 984, 984, 984)];
    const a = trades(replay(input([sig("10:00")], candles, { orderPolicy: "limit_sll" })))[0]!;
    const b = trades(replay(input([sig("10:00")], candles, { orderPolicy: "market_slm" })))[0]!;
    expect([a.exitReason, a.exitPrice, a.exitTime]).toEqual(["stop_loss", 985, at("10:30")]);
    expect([b.exitReason, b.exitPrice]).toEqual(["stop_loss", 990]);
    expect(a.pnl).toBeCloseTo((985 - 1000) * 10, 9);
  });
  it("LONG: touched intrabar (open above the stop) → the stop level, as before", () => {
    const candles = [entry, fill, c("10:30", 995, 996, 988, 989), c("15:15", 989, 989, 989, 989)];
    expect(trades(replay(input([sig("10:00")], candles)))[0]!).toMatchObject({ exitReason: "stop_loss", exitPrice: 990 });
  });
  it("SHORT mirror: a candle opening at 1015 (through the 1010 stop) exits at 1015", () => {
    const candles = [entry, fill, c("10:30", 1015, 1020, 1014, 1018), c("15:15", 1018, 1018, 1018, 1018)];
    expect(trades(replay(input([sig("10:00", "SELL")], candles)))[0]!).toMatchObject({ exitReason: "stop_loss", exitPrice: 1015 });
  });
  it("the ENTRY candle's open predates the entry: never read as a gap", () => {
    const candles = [c("10:00", 985, 1001, 984, 1000), fill, c("15:15", 1000, 1000, 1000, 1000)];
    // the entry minute's low (984) touches the 990 stop → the stop LEVEL, not that candle's open
    expect(trades(replay(input([sig("10:00")], candles)))[0]!).toMatchObject({ exitReason: "stop_loss", exitPrice: 990 });
  });
});

describe("the report states the modelled order types (the trader-results rule)", () => {
  const ranAway = [c("10:00", 999, 1001, 998, 1000), c("10:01", 1004, 1010, 1003, 1008), c("15:15", 1008, 1008, 1008, 1008)];
  const model = { name: "limit_sll" as const, entryBufferPct: 0.2, exitBufferPct: 0.2, stopLimitGapPct: 0.5, entryTtlS: 30 };
  it("console + markdown + JSON carry the policy and its settings, and count unfilled entries", () => {
    const r = replay(input([sig("10:00")], ranAway));
    const rep = buildReport({ replay: r, strategyTrades: [], shortsDropped: 0, date: DATE, symbols: ["AAA"], orderModel: model });
    expect(rep.orderModel).toEqual(model);
    expect(rep.bastrade.unfilled).toBe(1);
    const con = renderReportConsole(rep);
    const md = renderReportMarkdown(rep);
    for (const text of [con, md]) {
      expect(text).toContain("limit_sll");
      expect(text).toMatch(/marketable LIMIT entry at the signal price ± 0\.2%/);
      expect(text).toMatch(/SL-L stop \(limit 0\.5% beyond the trigger/);
      expect(text).toMatch(/unfilled entries: 1/i);
    }
  });
  it("market_slm is stated as the legacy MARKET / SL-M model", () => {
    const r = replay(input([sig("10:00")], ranAway, { orderPolicy: "market_slm" }));
    const rep = buildReport({ replay: r, strategyTrades: [], shortsDropped: 0, date: DATE, symbols: ["AAA"], orderModel: { name: "market_slm" } });
    expect(renderReportConsole(rep)).toMatch(/market_slm.*MARKET entry.*SL-M stop/s);
  });
  it("a report built without orderModel renders exactly as before (pinned outputs stay byte-identical)", () => {
    const r = replay(input([sig("10:00")], ranAway, { orderPolicy: "market_slm" }));
    const rep = buildReport({ replay: r, strategyTrades: [], shortsDropped: 0, date: DATE, symbols: ["AAA"] });
    expect("orderModel" in rep).toBe(false);
    expect("unfilled" in rep.bastrade).toBe(false);
    expect(renderReportConsole(rep)).not.toMatch(/order types/i);
  });
});
