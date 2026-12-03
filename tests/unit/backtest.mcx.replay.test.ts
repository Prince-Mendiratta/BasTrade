// MCX M9a — the intraday MCX replay around the live decide() (TDD: written BEFORE impl).
//
// What it proves:
//   • the MCX session runs into the evening: entries after NSE's 15:30 close are accepted until the
//     date's last entry, and exits are walked on evening candles;
//   • MIS squares off at the DATE's square-off time (offset before Angel's MCX cut-off), so a
//     winter day (23:00) and a summer day (22:35) differ, and nothing after it is used;
//   • P&L, risk, notional and margin use M3a's multiplier, never the master lotsize, and one form:
//     ₹ per point = order qty × pointValuePerQtyUnit (= lots × the per-lot value).
//     Pins: GOLDM 1 lot Δ ₹100 → ₹1,000; ZINC 1 lot Δ ₹1 → ₹5,000; GOLD 1 lot Δ ₹100 → ₹10,000.
//   • the fill is ALWAYS the traded contract's candle open: TradingView's 1! rolls by volume before
//     expiry (02 §8.5), so the alert price can be another month's (review HIGH-1).
// Hermetic: synthetic candles, no network. Contracts come from M3a's parseMcxMaster (helpers).

import { describe, it, expect } from "bun:test";
import { replayMcx, type McxTrade } from "../../src/backtest/mcxReplay.ts";
import { brokerQtyOf, rupeesPerPointPerLot, type McxBacktestContract } from "../../src/backtest/mcxContracts.ts";
import { mcxSpec } from "../../src/market/mcx/index.ts";
import { McxCalendar } from "../../src/util/mcxCalendar.ts";
import {
  CRUDE_DEC,
  CRUDE_JAN,
  GOLDM_JAN,
  GOLD_FEB,
  ZINC_DEC,
  ZINC_JAN,
  liveContract,
  SUMMER_TIMES,
  WINTER_TIMES,
  at,
  bar,
  mcxCfg,
  mcxFlatDay,
  mcxInput,
  mcxStore,
  sig,
  futSettings,
  withBars,
} from "../helpers/mcxBacktest.ts";

const D1 = "2026-12-01"; // Tue, US-winter timetable (close 23:55)
const CRUDE = "CRUDEOIL1!";
const trades = (r: { trades: McxTrade[] }) => r.trades;

/** ₹ per 1.0 move per unit of order quantity, through the name M3a keeps across its rename. */
const perUnit = (u: string) => mcxSpec(u).pointValuePerQtyUnit;

describe("the multiplier comes from M3a's spec, never the lotsize", () => {
  it("₹ per point per lot = lotSize × pointValuePerQtyUnit: CRUDEOIL 100, GOLDM 10, GOLD 100, ZINC 5,000", () => {
    expect([CRUDE_DEC, GOLDM_JAN, GOLD_FEB, ZINC_DEC].map((k) => [k.underlying, k.lotSize, perUnit(k.underlying), rupeesPerPointPerLot(k)])).toEqual([
      ["CRUDEOIL", 100, 1, 100],
      ["GOLDM", 100, 0.1, 10],
      ["GOLD", 1, 100, 100],
      ["ZINC", 5, 1000, 5_000],
    ]);
  });
  it("order quantity is lots × lotsize (units): GOLDM 2 lots = 200, GOLD 2 lots = 2, ZINC 2 lots = 10", () => {
    expect([brokerQtyOf(GOLDM_JAN, 2), brokerQtyOf(GOLD_FEB, 2), brokerQtyOf(ZINC_DEC, 2)]).toEqual([200, 2, 10]);
  });
  it("a contract whose lotsize is not the spec's fails closed (null): the multiplier would be wrong", () => {
    expect(rupeesPerPointPerLot({ ...GOLDM_JAN, lotSize: 10 })).toBeNull();
  });
  it("a commodity outside M3a's table fails closed (null), never guessed", () => {
    expect(rupeesPerPointPerLot({ ...CRUDE_DEC, underlying: "GOLDTEN" } as unknown as McxBacktestContract)).toBeNull();
  });
});

describe("a crude evening session (past NSE's 15:30) through decide()", async () => {
  const store = mcxStore({
    [`CRUDEOIL18DEC26FUT|${D1}`]: withBars(
      mcxFlatDay(D1, 8000),
      bar(D1, "21:05", 8100, 8165, 8090, 8150), // the 2% target 8,160 is touched in the evening
    ),
  });
  const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "19:30"), 8000)], getContractCandles: store.get }));
  const [t] = trades(r);

  it("the 19:30 entry is accepted (last entry 22:30) and trades the front contract", () => {
    expect(t).toMatchObject({ contract: "CRUDEOIL18DEC26FUT", exchange: "MCX", side: "LONG", entryPrice: 8000, fillFrom: "contract_candle" });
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
    expect(r.days[0]).toMatchObject({ date: D1, times: WINTER_TIMES, sources: [{ contract: "CRUDEOIL18DEC26FUT", source: "live_contract" }] });
  });
});

describe("MIS square-off before Angel's MCX cut-off, at the date's own time", () => {
  it("winter: a 22:00 short squares off at the 23:00 candle's close; the 23:15 spike through its stop is never seen", async () => {
    const store = mcxStore({
      [`CRUDEOIL18DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 8000), bar(D1, "23:15", 8000, 8200, 7990, 8150)),
    });
    const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "22:00"), 8000, "SELL")], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ side: "SHORT", exitReason: "eod", exitTime: at(D1, "23:00"), exitPrice: 8000, pnl: 0 });
    expect(trades(r)[0]!.exitTime < at(D1, WINTER_TIMES.brokerCutoff)).toBe(true);
  });

  it("summer (close 23:30, cut-off 23:15): the same offsets square off at 22:35", async () => {
    const J = "2026-06-15"; // Mon, US-summer timetable
    const store = mcxStore({
      [`CRUDEOIL18DEC26FUT|${J}`]: withBars(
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
  const store = mcxStore({ [`CRUDEOIL18DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000) });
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
        },
      },
      marginPct: 7,
      signals: [sig("GOLDM1!", at(D1, "10:00"), 126_950)],
      getContractCandles: store.get,
    }),
  );
  const [t] = trades(r);

  it("PIN: 1 lot moving ₹100 = ₹1,000 (= 100 × 1 lot × ₹10 = 100 × 100 g × ₹0.1)", () => {
    expect(t).toMatchObject({ contract: "GOLDM05JAN27FUT", exitReason: "target", exitPrice: 127_050, points: 100, pnl: 1_000 });
    expect(t!.pnl).toBe(t!.points * t!.lots * 10);
    expect(t!.pnl).toBeCloseTo(t!.points * t!.brokerQty * perUnit("GOLDM"), 9);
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

describe("PINS: ZINC and GOLD (lotsize 5 t / 1 kg; the lotsize understates P&L 1000× / 100×)", () => {
  // GOLD 1 lot is ≈ ₹1.29 crore of notional: the caps are raised so the engine lets it trade.
  const big = { ...futSettings, totalCapital: 10_000_000, futMarginBudget: 2_000_000, maxRiskPerTrade: 50_000, maxDailyLoss: 100_000 };

  it("ZINC 1 lot moving ₹1 = ₹5,000 (order qty 5 × ₹1,000 per unit)", async () => {
    const store = mcxStore({
      [`ZINC31DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 361, "23:55", 0.1), bar(D1, "11:00", 361.1, 362.05, 361.05, 362)),
    });
    const r = await replayMcx(
      mcxInput({
        symbols: { "ZINC1!": { config: mcxCfg("ZINC1!", "ZINC", { exitMode: "points", slPoints: 2, targetPoints: 1 }) } },
        signals: [sig("ZINC1!", at(D1, "10:00"), 361)],
        getContractCandles: store.get,
      }),
    );
    const [t] = trades(r);
    expect(t).toMatchObject({ contract: "ZINC31DEC26FUT", lots: 1, lotSize: 5, brokerQty: 5, rupeesPerPoint: 5_000, exitReason: "target", points: 1, pnl: 5_000 });
    expect(t!.pnl).toBe(t!.points * t!.lots * 5_000);
    expect(t!.pnl).toBeCloseTo(t!.points * t!.brokerQty * perUnit("ZINC"), 9);
    expect(t!.riskAtStop).toBe(10_000); // 2 pts × ₹5,000
  });

  it("GOLD 1 lot moving ₹100 = ₹10,000 (order qty 1 × ₹100 per unit)", async () => {
    const store = mcxStore({
      [`GOLD05FEB27FUT|${D1}`]: withBars(mcxFlatDay(D1, 129_240), bar(D1, "11:00", 129_250, 129_345, 129_245, 129_330)),
    });
    const r = await replayMcx(
      mcxInput({
        symbols: { "GOLD1!": { config: mcxCfg("GOLD1!", "GOLD", { exitMode: "points", slPoints: 300, targetPoints: 100 }) } },
        settings: big,
        marginPct: 7,
        signals: [sig("GOLD1!", at(D1, "10:00"), 129_240)],
        getContractCandles: store.get,
      }),
    );
    const [t] = trades(r);
    expect(t).toMatchObject({ contract: "GOLD05FEB27FUT", lots: 1, lotSize: 1, brokerQty: 1, rupeesPerPoint: 100, exitReason: "target", points: 100, pnl: 10_000 });
    expect(t!.pnl).toBe(t!.points * t!.lots * 100);
    expect(t!.pnl).toBeCloseTo(t!.points * t!.brokerQty * perUnit("GOLD"), 9);
    expect(t!.notional).toBe(12_924_000);
  });
});

describe("review fixes", () => {
  it("HIGH-1: TradingView rolled early — a Jan-priced alert on 10 Dec fills at the traded Dec contract's candle (no fake −₹4,000)", async () => {
    const D = "2026-12-10"; // CRUDEOIL Dec (expiry 18 Dec) is still the traded contract; CRUDEOIL1! already shows Jan
    const store = mcxStore({ [`CRUDEOIL18DEC26FUT|${D}`]: mcxFlatDay(D, 8000) });
    const r = await replayMcx(mcxInput({ from: D, to: D, signals: [sig(CRUDE, at(D, "10:00"), 8040)], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ contract: "CRUDEOIL18DEC26FUT", entryPrice: 8000, fillFrom: "contract_candle", exitReason: "eod", exitPrice: 8000, pnl: 0 });
    expect(store.fetches).toEqual([`CRUDEOIL18DEC26FUT|${D}`]); // the band is checked against the traded contract only
  });

  it("HIGH-1: the band compares the alert with the TRADED contract: a month spread beyond it skips", async () => {
    const D = "2026-12-10";
    const store = mcxStore({ [`CRUDEOIL18DEC26FUT|${D}`]: mcxFlatDay(D, 8000) });
    const r = await replayMcx(mcxInput({ from: D, to: D, signals: [sig(CRUDE, at(D, "10:00"), 8120)], getContractCandles: store.get })); // 1.5% > ±1%
    expect(r.outcomes[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "outside_price_band" } });
  });

  it("HIGH-1: a chart_contract band reference is refused on MCX (which month the chart showed is unknown)", async () => {
    await expect(replayMcx(mcxInput({ symbols: { [CRUDE]: { config: mcxCfg(CRUDE, "CRUDEOIL", { bandRef: "chart_contract" }) } } }))).rejects.toThrow(/traded/);
  });

  it("MED-2: a base metal inside Angel's block (tender 3 + block 5 + roll 1 trading days): ZINC Dec is refused on 18 Dec, Jan trades", async () => {
    const D = "2026-12-18";
    const store = mcxStore({ [`ZINC31DEC26FUT|${D}`]: mcxFlatDay(D, 361, "23:55", 0.1), [`ZINC29JAN27FUT|${D}`]: mcxFlatDay(D, 362, "23:55", 0.1) });
    const r = await replayMcx(
      mcxInput({
        from: D,
        to: D,
        symbols: { "ZINC1!": { config: mcxCfg("ZINC1!", "ZINC", { exitMode: "points", slPoints: 2, targetPoints: 1 }) } },
        signals: [sig("ZINC1!", at(D, "10:00"), 361.5)],
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ contract: ZINC_JAN.tradingsymbol, rolled: true, entryPrice: 362 });
  });

  it("MED-2: ZINC Dec still trades on 17 Dec (the day before its roll window)", async () => {
    const D = "2026-12-17";
    const store = mcxStore({ [`ZINC31DEC26FUT|${D}`]: mcxFlatDay(D, 361, "23:55", 0.1) });
    const r = await replayMcx(
      mcxInput({
        from: D,
        to: D,
        symbols: { "ZINC1!": { config: mcxCfg("ZINC1!", "ZINC", { exitMode: "points", slPoints: 2, targetPoints: 1 }) } },
        signals: [sig("ZINC1!", at(D, "10:00"), 361)],
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ contract: ZINC_DEC.tradingsymbol, rolled: false });
  });

  it("M3a gets M2's real calendar object: an expiry past its completeUntil adds M3a's buffer day (ZINC Dec rolls on 17 Dec, not 18)", async () => {
    const D = "2026-12-17";
    const zinc = { "ZINC1!": { config: mcxCfg("ZINC1!", "ZINC", { exitMode: "points", slPoints: 2, targetPoints: 1 }) } };
    const store = mcxStore({ [`ZINC31DEC26FUT|${D}`]: mcxFlatDay(D, 361, "23:55", 0.1), [`ZINC29JAN27FUT|${D}`]: mcxFlatDay(D, 361.5, "23:55", 0.1) });
    const run = (calendar: McxCalendar) =>
      replayMcx(mcxInput({ from: D, to: D, calendar, symbols: zinc, signals: [sig("ZINC1!", at(D, "10:00"), 361.2)], getContractCandles: store.get }));
    expect(trades(await run(new McxCalendar()))[0]!.contract).toBe(ZINC_DEC.tradingsymbol); // complete until 31 Dec: no buffer
    const short = new McxCalendar({ completeUntil: "2026-12-30" }); // holidays known only to 30 Dec → ZINC Dec's 31 Dec expiry is past it
    expect(short.completeUntil).toBe("2026-12-30");
    expect(trades(await run(short))[0]).toMatchObject({ contract: ZINC_JAN.tradingsymbol, rolled: true });
  });

  it("LOW-4: thin candles — an entry after the day's last candle never exits before it was entered", async () => {
    const D = "2026-12-01";
    const thin = mcxFlatDay(D, 361, "23:55", 0.1).filter((c) => c.timestamp <= at(D, "22:20"));
    const r = await replayMcx(
      mcxInput({
        symbols: { "ZINC1!": { config: mcxCfg("ZINC1!", "ZINC", { exitMode: "points", slPoints: 2, targetPoints: 1 }) } },
        signals: [sig("ZINC1!", at(D, "22:30"), 361)],
        getContractCandles: mcxStore({ [`ZINC31DEC26FUT|${D}`]: withBars(thin, bar(D, "22:20", 361, 361.05, 360.95, 361)) }).get,
      }),
    );
    const [t] = trades(r);
    expect(t).toMatchObject({ entryTime: at(D, "22:30"), exitReason: "eod", exitTime: at(D, "22:30"), exitPrice: 361, pnl: 0 });
  });
});

describe("lockout, roll, data gaps", () => {
  it("a stop-loss locks the underlying for the rest of the IST day", async () => {
    const store = mcxStore({
      [`CRUDEOIL18DEC26FUT|${D1}`]: withBars(mcxFlatDay(D1, 8000), bar(D1, "10:30", 7990, 7995, 7915, 7930)),
    });
    const r = await replayMcx(
      mcxInput({ signals: [sig(CRUDE, at(D1, "10:00"), 8000), sig(CRUDE, at(D1, "20:00"), 8000)], getContractCandles: store.get }),
    );
    expect(trades(r)[0]).toMatchObject({ exitReason: "stop_loss", exitPrice: 7920, pnl: -8_000 });
    expect(r.outcomes[1]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "stopped_out_today" } });
  });

  it("inside the roll window the next contract trades, filled from its own candle (not the chart price)", async () => {
    const E = "2026-12-18"; // CRUDEOIL18DEC26FUT's expiry; rollDays 1 (M3a: never opened on its expiry day)
    const store = mcxStore({
      [`CRUDEOIL18DEC26FUT|${E}`]: mcxFlatDay(E, 8000),
      [`CRUDEOIL19JAN27FUT|${E}`]: mcxFlatDay(E, 8050),
    });
    const r = await replayMcx(mcxInput({ from: E, to: E, signals: [sig(CRUDE, at(E, "10:00"), 8000)], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ contract: CRUDE_JAN.tradingsymbol, entryPrice: 8050, fillFrom: "contract_candle", rolled: true });
  });

  it("bullion inside Angel's tender block (M3a's resolver): GOLDM Dec (expiry 4 Dec) is refused on 3 Dec, Jan trades", async () => {
    const D3 = "2026-12-03";
    const GOLDM_DEC = liveContract("GOLDM", "2026-12-04", "575011");
    const store = mcxStore({ [`GOLDM04DEC26FUT|${D3}`]: mcxFlatDay(D3, 126_950), [`GOLDM05JAN27FUT|${D3}`]: mcxFlatDay(D3, 127_400) });
    const r = await replayMcx(
      mcxInput({
        from: D3,
        to: D3,
        contracts: [GOLDM_DEC, GOLDM_JAN],
        symbols: { "GOLDM1!": { config: mcxCfg("GOLDM1!", "GOLDM") } },
        marginPct: 7,
        signals: [sig("GOLDM1!", at(D3, "10:00"), 126_950)],
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ contract: "GOLDM05JAN27FUT", rolled: true, entryPrice: 127_400, fillFrom: "contract_candle" });
  });

  it("no candles for the traded contract → no_data (never a guessed price)", async () => {
    const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "10:00"), 8000)], getContractCandles: mcxStore({}).get }));
    expect(r.outcomes[0]).toMatchObject({ kind: "no_data", symbol: CRUDE });
    expect(r.days[0]!.dataGaps[0]!.contract).toBe(CRUDE_DEC.tradingsymbol);
  });

  it("recorded candles are labelled recorded", async () => {
    const store = mcxStore({ [`CRUDEOIL18DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000) }, "recorded");
    const r = await replayMcx(mcxInput({ signals: [sig(CRUDE, at(D1, "10:00"), 8000)], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ source: "recorded" });
    expect(r.days[0]!.sources).toEqual([{ contract: CRUDE_DEC.tradingsymbol, source: "recorded" }]);
  });

  it("an unusable multiplier fails closed: SKIP contract_unresolved, no engine call with a wrong lot", async () => {
    const store = mcxStore({ [`CRUDEOIL18DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000) });
    const r = await replayMcx(
      mcxInput({
        contracts: [{ ...CRUDE_DEC, lotSize: 10 }, CRUDE_JAN],
        signals: [sig(CRUDE, at(D1, "10:00"), 8000)],
        getContractCandles: store.get,
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "contract_unresolved" } });
  });

  it("no tradable contract (M3a's resolver refuses) → SKIP contract_unresolved with the resolver's reason", async () => {
    const r = await replayMcx(mcxInput({ contracts: [], signals: [sig(CRUDE, at(D1, "10:00"), 8000)], getContractCandles: mcxStore({}).get }));
    expect(r.outcomes[0]).toMatchObject({ kind: "skip", decision: { type: "SKIP", reason: "contract_unresolved" } });
    expect((r.outcomes[0] as { note?: string }).note).toContain("CRUDEOIL");
  });

  it("MCX is intraday only here: an NRML symbol is refused up front", async () => {
    await expect(
      replayMcx(mcxInput({ symbols: { [CRUDE]: { config: mcxCfg(CRUDE, "CRUDEOIL", { product: "NRML" }) } } })),
    ).rejects.toThrow(/intraday \(MIS\) only/);
  });

  it("the daily loss halt counts P&L in rupees (× pointValue)", async () => {
    const store = mcxStore({
      [`GOLDM05JAN27FUT|${D1}`]: withBars(mcxFlatDay(D1, 126_950), bar(D1, "10:30", 126_940, 126_945, 126_500, 126_600)),
      [`CRUDEOIL18DEC26FUT|${D1}`]: mcxFlatDay(D1, 8000),
    });
    const r = await replayMcx(
      mcxInput({
        symbols: {
          "GOLDM1!": { config: mcxCfg("GOLDM1!", "GOLDM", { exitMode: "points", slPoints: 300, targetPoints: 600 }) },
          [CRUDE]: { config: mcxCfg(CRUDE, "CRUDEOIL") },
        },
        settings: { ...futSettings, maxDailyLoss: 3_000 },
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
