// MCX M9a — the intraday MCX replay around the live decide() (TDD: written BEFORE impl).
//
// What it proves:
//   • the MCX session runs into the evening: entries after NSE's 15:30 close are accepted until the
//     date's last entry, and exits are walked on evening candles;
//   • MIS squares off at the DATE's square-off time (offset before Angel's MCX cut-off), so a
//     winter day (23:00) and a summer day (22:35) differ, and nothing after it is used;
//   • P&L, risk, notional and margin use the commodity's ₹ per point (pointValue), not the master
//     lotsize: GOLDM 1 lot (lotsize 100 g) moving ₹100 is ₹1,000, not ₹10,000.
// Hermetic: synthetic candles, no network. mcxSpec is a test stub until M3a merges.

import { describe, it, expect } from "bun:test";
import { replayMcx, type McxTrade } from "../../src/backtest/mcxReplay.ts";
import { rupeesPerPointPerLot, specFromPointValuePerLot } from "../../src/backtest/mcxSpec.ts";
import {
  CRUDE_DEC,
  CRUDE_JAN,
  GOLDM_JAN,
  SUMMER_TIMES,
  WINTER_TIMES,
  at,
  bar,
  mcxCfg,
  mcxFlatDay,
  mcxInput,
  mcxStore,
  sig,
  stubMcxSpec,
  withBars,
} from "../helpers/mcxBacktest.ts";

const D1 = "2026-12-01"; // Tue, US-winter timetable (close 23:55)
const CRUDE = "CRUDEOIL1!";
const trades = (r: { trades: McxTrade[] }) => r.trades;

describe("rupeesPerPointPerLot — the multiplier, never the lotsize (M3a's spec semantics)", () => {
  it("CRUDEOIL: ₹100 per point per lot (lotsize 100 bbl, ₹1 per unit)", () => {
    expect(rupeesPerPointPerLot(stubMcxSpec("CRUDEOIL")!, 100)).toBe(100);
  });
  it("GOLDM: ₹10 per point per lot, not its lotsize 100 (g)", () => {
    expect(rupeesPerPointPerLot(stubMcxSpec("GOLDM")!, 100)).toBe(10);
  });
  it("a qtyUnit 'lots' spec counts lots: per qty unit = per lot", () => {
    expect(rupeesPerPointPerLot({ ...stubMcxSpec("GOLDM")!, qtyUnit: "lots", pointValuePerQtyUnit: 10 }, 100)).toBe(10);
  });
  it("a master lotsize other than the spec's expected one fails closed (null)", () => {
    expect(rupeesPerPointPerLot(stubMcxSpec("CRUDEOIL")!, 10)).toBeNull();
  });
  it("per-lot and per-unit values that disagree fail closed", () => {
    expect(rupeesPerPointPerLot({ ...stubMcxSpec("GOLDM")!, pointValuePerQtyUnit: 1 }, 100)).toBeNull(); // 1 × 100 ≠ 10
  });
  it("the CLI's --point-value-per-lot builds a spec with M3a's field meanings", () => {
    const s = specFromPointValuePerLot("GOLDM", 10, 100, "--point-value-per-lot");
    expect(s).toMatchObject({ underlying: "GOLDM", pointValue: 10, pointValuePerQtyUnit: 0.1, qtyUnit: "units", lotsizeExpected: 100 });
    expect(rupeesPerPointPerLot(s, 100)).toBe(10);
  });
  it("an unusable multiplier is null (fail closed), never guessed", () => {
    expect(rupeesPerPointPerLot({ ...stubMcxSpec("CRUDEOIL")!, pointValue: 0 }, 100)).toBeNull();
    const fractional = { underlying: "X", pointValue: 1.5, pointValuePerQtyUnit: 0.15, qtyUnit: "units" as const };
    expect(rupeesPerPointPerLot(fractional, 10)).toBeNull(); // ₹1.5 per lot: not whole
  });
});

describe("a crude evening session (past NSE's 15:30) through decide()", async () => {
  const store = mcxStore({
    [`CRUDEOIL17DEC26FUT|${D1}`]: withBars(
      mcxFlatDay(D1, 8000),
      bar(D1, "21:05", 8100, 8165, 8090, 8150), // the 2% target 8,160 is touched in the evening
    ),
  });
  const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "19:30"), 8000)], getContractCandles: store.get }));
  const [t] = trades(r);

  it("the 19:30 entry is accepted (last entry 22:30) and trades the front contract", () => {
    expect(t).toMatchObject({ contract: "CRUDEOIL17DEC26FUT", exchange: "MCX", side: "LONG", entryPrice: 8000, fillFrom: "signal" });
    expect(t!.decision.type).toBe("PLACE");
  });
  it("broker quantity is lots × lotsize (100); ₹ per point is lots × pointValue per lot (100)", () => {
    expect(t).toMatchObject({ lots: 1, lotSize: 100, brokerQty: 100, rupeesPerPoint: 100 });
  });
  it("the target fills at 21:05: 160 points × ₹100 = ₹16,000", () => {
    expect(t).toMatchObject({ exitReason: "target", exitTime: at(D1, "21:05"), exitPrice: 8160, points: 160, pnl: 16_000 });
  });
  it("risk, notional and margin are in rupees: 80 pts × ₹100, ₹8,00,000, 11% of it", () => {
    expect(t!.riskAtStop).toBe(8_000);
    expect(t!.notional).toBe(800_000);
    expect(t!.capitalCharge).toBeCloseTo(88_000, 2);
  });
  it("the day records the session times it used", () => {
    expect(r.days[0]).toMatchObject({ date: D1, times: WINTER_TIMES, sources: [{ contract: "CRUDEOIL17DEC26FUT", source: "live_contract" }] });
  });
});

describe("MIS square-off before Angel's MCX cut-off, at the date's own time", () => {
  it("winter: a 22:00 short squares off at the 23:00 candle's close; the 23:15 spike through its stop is never seen", async () => {
    const store = mcxStore({
      [`CRUDEOIL17DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 8000), bar(D1, "23:15", 8000, 8200, 7990, 8150)),
    });
    const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "22:00"), 8000, "SELL")], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ side: "SHORT", exitReason: "eod", exitTime: at(D1, "23:00"), exitPrice: 8000, pnl: 0 });
    expect(trades(r)[0]!.exitTime < at(D1, WINTER_TIMES.brokerCutoff)).toBe(true);
  });

  it("summer (close 23:30, cut-off 23:15): the same offsets square off at 22:35", async () => {
    const J = "2026-06-15"; // Mon, US-summer timetable
    const store = mcxStore({
      [`CRUDEOIL17DEC26FUT|${J}`]: withBars(
        mcxFlatDay(J, 8000, "23:30"),
        bar(J, "22:35", 8000, 8002, 7998, 7990),
        bar(J, "22:50", 7990, 8200, 7980, 8100), // after the square-off: ignored
      ),
    });
    const r = await replayMcx(
      mcxInput({
        from: J,
        to: J,
        dayTimes: (d) => (d === J ? SUMMER_TIMES : WINTER_TIMES),
        signals: [sig(CRUDE, at(J, "21:00"), 8000, "SELL")],
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ exitReason: "eod", exitTime: at(J, "22:35"), exitPrice: 7990, pnl: 1_000 });
    expect(r.days[0]!.times!.squareOffAt).toBe("22:35");
  });
});

describe("the MCX entry window per date", () => {
  const store = mcxStore({ [`CRUDEOIL17DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000) });
  const run = (hhmm: string) =>
    replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, hhmm), 8000)], getContractCandles: store.get }));

  it("before the entry start (09:05 < 09:15) → outside_hours", async () => {
    const r = await run("09:05");
    expect(r.outcomes[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "outside_hours" } });
  });
  it("after the last entry (22:45 > 22:30) → outside_hours", async () => {
    const r = await run("22:45");
    expect(r.outcomes[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "outside_hours" } });
  });
  it("15:45 (after NSE's close) trades", async () => {
    const r = await run("15:45");
    expect(r.outcomes[0]!.kind).toBe("trade");
  });
  it("a date with no MCX session is reported closed, and nothing is fetched", async () => {
    const s = mcxStore({});
    const r = await replayMcx(mcxInput({ dayTimes: () => null, signals: [sig(CRUDE, at(D1, "10:00"), 8000)], getContractCandles: s.get }));
    expect(r.outcomes[0]).toMatchObject({ kind: "closed", symbol: CRUDE });
    expect(s.fetches).toEqual([]);
  });
});

describe("GOLDM: lotsize 100 g is not the multiplier (₹10 per point per lot)", async () => {
  const store = mcxStore({
    [`GOLDM05JAN27FUT|${D1}`]: withBars(mcxFlatDay(D1, 126_950), bar(D1, "11:00", 126_960, 127_060, 126_955, 127_040)),
  });
  const r = await replayMcx(
    mcxInput({
      symbols: {
        "GOLDM1!": {
          config: mcxCfg("GOLDM1!", "GOLDM", { exitMode: "points", slPoints: 300, targetPoints: 100 }),
          spec: stubMcxSpec("GOLDM")!,
        },
      },
      marginPct: 7,
      signals: [sig("GOLDM1!", at(D1, "10:00"), 126_950)],
      getContractCandles: store.get,
    }),
  );
  const [t] = trades(r);

  it("1 lot moving ₹100 = ₹1,000", () => {
    expect(t).toMatchObject({ contract: "GOLDM05JAN27FUT", exitReason: "target", exitPrice: 127_050, points: 100, pnl: 1_000 });
  });
  it("broker quantity is 100 (grams); ₹ per point is 10", () => {
    expect(t).toMatchObject({ lots: 1, lotSize: 100, brokerQty: 100, rupeesPerPoint: 10 });
  });
  it("the risk at the stop is 300 pts × ₹10 = ₹3,000 and the margin 7% of ₹12,69,500", () => {
    expect(t!.riskAtStop).toBe(3_000);
    expect(t!.notional).toBe(1_269_500);
    expect(t!.capitalCharge).toBeCloseTo(0.07 * 1_269_500, 2);
  });
});

describe("lockout, roll, data gaps", () => {
  it("a stop-loss locks the underlying for the rest of the IST day", async () => {
    const store = mcxStore({
      [`CRUDEOIL17DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 8000), bar(D1, "10:30", 7990, 7995, 7915, 7930)),
    });
    const r = await replayMcx(
      mcxInput({ signals: [sig(CRUDE, at(D1, "10:00"), 8000), sig(CRUDE, at(D1, "20:00"), 8000)], getContractCandles: store.get }),
    );
    expect(trades(r)[0]).toMatchObject({ exitReason: "stop_loss", exitPrice: 7920, pnl: -8_000 });
    expect(r.outcomes[1]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "stopped_out_today" } });
  });

  it("inside the roll window the next contract trades, filled from its own candle (not the chart price)", async () => {
    const E = "2026-12-17"; // CRUDEOIL17DEC26FUT's expiry; rollDays 1
    const store = mcxStore({
      [`CRUDEOIL17DEC26FUT|${E}`]: mcxFlatDay(E, 8000),
      [`CRUDEOIL19JAN27FUT|${E}`]: mcxFlatDay(E, 8050),
    });
    const r = await replayMcx(mcxInput({ from: E, to: E, signals: [sig(CRUDE, at(E, "10:00"), 8000)], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ contract: CRUDE_JAN.tradingsymbol, entryPrice: 8050, fillFrom: "contract_candle", rolled: true });
  });

  it("no candles for the traded contract → no_data (never a guessed price)", async () => {
    const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "10:00"), 8000)], getContractCandles: mcxStore({}).get }));
    expect(r.outcomes[0]).toMatchObject({ kind: "no_data", symbol: CRUDE });
    expect(r.days[0]!.dataGaps[0]!.contract).toBe(CRUDE_DEC.tradingsymbol);
  });

  it("recorded candles are labelled recorded", async () => {
    const store = mcxStore({ [`CRUDEOIL17DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000) }, "recorded");
    const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "10:00"), 8000)], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ source: "recorded" });
    expect(r.days[0]!.sources).toEqual([{ contract: CRUDE_DEC.tradingsymbol, source: "recorded" }]);
  });

  it("an unusable multiplier fails closed: SKIP contract_unresolved, no engine call with a wrong lot", async () => {
    const store = mcxStore({ [`CRUDEOIL17DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000) });
    const r = await replayMcx(
      mcxInput({
        symbols: { [CRUDE]: { config: mcxCfg(CRUDE, "CRUDEOIL"), spec: { ...stubMcxSpec("CRUDEOIL")!, pointValue: Number.NaN } } },
        signals: [sig(CRUDE, at(D1, "10:00"), 8000)],
        getContractCandles: store.get,
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "contract_unresolved" } });
  });

  it("MCX is intraday only here: an NRML symbol is refused up front", async () => {
    await expect(
      replayMcx(mcxInput({ symbols: { [CRUDE]: { config: mcxCfg(CRUDE, "CRUDEOIL", { product: "NRML" }), spec: stubMcxSpec("CRUDEOIL")! } } })),
    ).rejects.toThrow(/intraday \(MIS\) only/);
  });

  it("the daily loss halt counts P&L in rupees (× pointValue)", async () => {
    const store = mcxStore({
      [`GOLDM05JAN27FUT|${D1}`]: withBars(mcxFlatDay(D1, 126_950), bar(D1, "10:30", 126_940, 126_945, 126_500, 126_600)),
      [`CRUDEOIL17DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000),
    });
    const r = await replayMcx(
      mcxInput({
        symbols: {
          "GOLDM1!": { config: mcxCfg("GOLDM1!", "GOLDM", { exitMode: "points", slPoints: 300, targetPoints: 600 }), spec: stubMcxSpec("GOLDM")! },
          [CRUDE]: { config: mcxCfg(CRUDE, "CRUDEOIL"), spec: stubMcxSpec("CRUDEOIL")! },
        },
        settings: { ...mcxInput({}).settings, maxDailyLoss: 3_000 },
        marginPct: 7,
        signals: [sig("GOLDM1!", at(D1, "10:00"), 126_950), sig(CRUDE, at(D1, "12:00"), 8000)],
        getContractCandles: store.get,
      }),
    );
    // The GOLDM stop is −300 pts × ₹10 = −₹3,000 (NOT −₹30,000), which reaches the ₹3,000 halt exactly.
    expect(trades(r)[0]).toMatchObject({ exitReason: "stop_loss", pnl: -3_000 });
    expect(r.days[0]!.halted).toBe(true);
    expect(r.outcomes[1]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "daily_loss_halt" } });
  });
});
