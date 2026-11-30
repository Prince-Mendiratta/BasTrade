// F5 — the continuous multi-day futures replay (TDD: written BEFORE impl).
//
// replayFutures() runs ONE state across every trading day of the window (07 §3.7): carried NRML
// positions survive the night and are gap-checked at the next open; the daily-loss halt and the
// lockout reset per IST day; MIS squares off at tradingEnd; on the roll day a carried position is
// closed at the cut-off (rollover policy close-at-cutoff). It calls the real decide() with a
// MarketContext.instrument built per signal. Hermetic: synthetic candles, no network.

import { describe, it, expect } from "bun:test";
import {
  DATA_SOURCE_LABEL,
  basisAt,
  makeContractCandleSource,
  replayFutures,
  type FutTrade,
} from "../../src/backtest/futuresReplay.ts";
import type { BacktestContract } from "../../src/backtest/contractResolver.ts";
import type { Settings } from "../../src/engine/types.ts";
import {
  DEC,
  JAN,
  SECRET,
  at,
  bar,
  baseInput,
  candleStore,
  flatDay,
  futCfg,
  futSettings,
  sig,
  spotStore,
  withBars,
} from "../helpers/futuresBacktest.ts";

const D1 = "2026-12-01";
const trades = (r: { trades: FutTrade[] }) => r.trades;

describe("intraday (MIS) futures — points exits, SL-first tie-break, sizing", async () => {
  const store = candleStore({
    [`NIFTY29DEC26FUT|${D1}`]: withBars(
      flatDay(D1, 25_700),
      bar(D1, "10:30", 25_700, 25_830, 25_695, 25_820), // long target 25,820 touched
      bar(D1, "13:00", 25_800, 25_805, 25_795, 25_800),
      bar(D1, "13:30", 25_800, 25_870, 25_670, 25_750), // straddles the short's stop and target
    ),
  });
  const r = await replayFutures(
    baseInput({
      signals: [sig(at(D1, "10:00"), 25_700, "BUY"), sig(at(D1, "13:00"), 25_800, "SELL")],
      symbols: { "NIFTY1!": { config: futCfg({ exitMode: "points", slPoints: 60, targetPoints: 120 }), signalChart: "contract" } },
      getContractCandles: store.get,
    }),
  );
  const [long, short] = trades(r);

  it("sizes 1 lot = 65 units, ₹65 per point, on the traded contract", () => {
    expect(long).toMatchObject({ contract: "NIFTY29DEC26FUT", lots: 1, lotSize: 65, units: 65, rupeesPerPoint: 65 });
  });
  it("points levels from the fill, snapped to the tick (LONG 25,640 / 25,820)", () => {
    expect(long!.slPrice).toBe(25_640);
    expect(long!.targetPrice).toBe(25_820);
    expect(long).toMatchObject({ exitReason: "target", exitPrice: 25_820, points: 120, pnl: 7_800 });
  });
  it("a chart-contract signal fills at the signal price", () => {
    expect(long!.entryPrice).toBe(25_700);
    expect(long!.fillFrom).toBe("signal");
  });
  it("a candle straddling both levels resolves stop-first (SHORT stop 25,860)", () => {
    expect(short).toMatchObject({ side: "SHORT", slPrice: 25_860, targetPrice: 25_680, exitReason: "stop_loss", exitPrice: 25_860, pnl: -3_900 });
  });
  it("records the margin charge (11.4% of one lot's notional) and the risk at the stop", () => {
    expect(long!.capitalCharge).toBeCloseTo(0.114 * 65 * 25_700, 2);
    expect(long!.riskAtStop).toBe(3_900);
  });
});

describe("intraday (MIS) square-off and spot-chart fills", () => {
  it("MIS with no level hit squares off at the tradingEnd candle's close", async () => {
    const store = candleStore({ [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_700) });
    const r = await replayFutures(baseInput({ signals: [sig(at(D1, "10:00"), 25_700)], getContractCandles: store.get }));
    expect(trades(r)[0]).toMatchObject({ exitReason: "eod", exitTime: at(D1, "15:15"), exitPrice: 25_700, nightsHeld: 0 });
  });

  it("a spot-chart signal fills from the traded contract's candle, not the spot price", async () => {
    const store = candleStore({ [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_690) });
    const r = await replayFutures(
      baseInput({
        signals: [sig(at(D1, "10:00"), 25_600)],
        symbols: { "NIFTY1!": { config: futCfg({ bandRef: "spot" }), signalChart: "spot" } },
        getContractCandles: store.get,
        getSpotCandles: spotStore({ [`NIFTY|${D1}`]: flatDay(D1, 25_600) }),
      }),
    );
    expect(trades(r)[0]).toMatchObject({ entryPrice: 25_690, fillFrom: "contract_candle" });
  });
});

describe("carry-forward (NRML) — gap through the stop at the next open", async () => {
  const D2 = "2026-12-02";
  const D3 = "2026-12-03";
  const store = candleStore({
    [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_700),
    [`NIFTY29DEC26FUT|${D2}`]: withBars(flatDay(D2, 25_320), bar(D2, "09:15", 25_300, 25_350, 25_250, 25_320)),
    [`NIFTY29DEC26FUT|${D3}`]: flatDay(D3, 25_400),
  });
  const r = await replayFutures(
    baseInput({
      from: D1,
      to: D3,
      signals: [sig(at(D1, "10:00"), 25_700), sig(at(D2, "11:00"), 25_320), sig(at(D3, "10:00"), 25_400)],
      symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
      settings: { ...futSettings, maxDailyLoss: 25_000 },
      getContractCandles: store.get,
    }),
  );
  const t = trades(r);

  it("the stop (25,443) is gapped through: the exit fills at the open (25,300), not at the stop", () => {
    expect(t[0]).toMatchObject({ exitReason: "gap_stop", exitPrice: 25_300, exitTime: at(D2, "09:15"), pnl: -26_000, nightsHeld: 1, daysHeld: 2 });
    expect(t[0]!.slPrice).toBeCloseTo(25_443, 6);
  });
  it("a gap stop counts as a stop for the day lockout; the loss halts that day", () => {
    const skip = r.outcomes.find((o) => o.kind === "skip");
    expect(skip && skip.kind === "skip" && skip.decision.type === "SKIP" && skip.decision.reason).toBe("stopped_out_today");
    expect(r.days.find((d) => d.date === D2)!.halted).toBe(true);
  });
  it("the halt and the lockout reset on the next IST day", () => {
    expect(r.days.find((d) => d.date === D3)!.halted).toBe(false);
    expect(t[1]).toMatchObject({ entryTime: at(D3, "10:00"), exitReason: "end_of_window" });
  });
  it("a carried position's margin includes the carry buffer (10%)", () => {
    expect(t[0]!.capitalCharge).toBeCloseTo(0.114 * 65 * 25_700 * 1.1, 2);
  });
});

describe("carry-forward (NRML) — gap through the target", () => {
  it("fills at the open (better than the target) with no lockout", async () => {
    const D2 = "2026-12-02";
    const store = candleStore({
      [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_700),
      [`NIFTY29DEC26FUT|${D2}`]: withBars(flatDay(D2, 26_400), bar(D2, "09:15", 26_400, 26_420, 26_380, 26_400)),
    });
    const r = await replayFutures(
      baseInput({
        from: D1,
        to: D2,
        signals: [sig(at(D1, "10:00"), 25_700), sig(at(D2, "11:00"), 26_400)],
        symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ exitReason: "gap_target", exitPrice: 26_400, pnl: 700 * 65 });
    expect(trades(r)[1]!.entryTime).toBe(at(D2, "11:00")); // no lockout after a target
  });
});

describe("carry-forward (NRML) — multi-day carry with close-at-cutoff on the roll day", async () => {
  const store = candleStore({
    "NIFTY29DEC26FUT|2026-12-22": flatDay("2026-12-22", 25_700),
    "NIFTY29DEC26FUT|2026-12-23": flatDay("2026-12-23", 25_710),
    "NIFTY29DEC26FUT|2026-12-24": flatDay("2026-12-24", 25_720),
    "NIFTY25JAN27FUT|2026-12-24": flatDay("2026-12-24", 25_870),
    "NIFTY25JAN27FUT|2026-12-28": flatDay("2026-12-28", 25_880),
  });
  const r = await replayFutures(
    baseInput({
      from: "2026-12-22",
      to: "2026-12-28",
      signals: [sig(at("2026-12-22", "10:00"), 25_700), sig(at("2026-12-24", "14:45"), 25_720)],
      symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
      getContractCandles: store.get,
    }),
  );
  const [dec, jan] = trades(r);

  it("the December position carries two nights, then closes at the 14:30 cut-off on the roll day", () => {
    expect(dec).toMatchObject({
      contract: "NIFTY29DEC26FUT",
      exitReason: "roll_close",
      exitTime: at("2026-12-24", "14:30"),
      exitPrice: 25_720,
      pnl: 20 * 65,
      daysHeld: 3,
      nightsHeld: 2,
    });
  });
  it("fetches the carried contract's candles on a day with no signals; skips the holiday", () => {
    expect(store.fetches).toContain("NIFTY29DEC26FUT|2026-12-23");
    expect(store.fetches.some((f) => f.endsWith("2026-12-25"))).toBe(false);
  });
  it("a roll-day entry trades the next month and fills from its candle (not the NIFTY1! price)", () => {
    expect(jan).toMatchObject({ contract: "NIFTY25JAN27FUT", entryPrice: 25_870, fillFrom: "contract_candle" });
    expect(jan!.exitReason).toBe("end_of_window");
    expect(r.openAtEnd).toBe(1);
  });
});

describe("expiry close and the auto-roll stub", () => {
  it("rollDays 0: a carried position is flattened at the cut-off on its expiry day", async () => {
    const store = candleStore({
      "NIFTY29DEC26FUT|2026-12-28": flatDay("2026-12-28", 25_700),
      "NIFTY29DEC26FUT|2026-12-29": flatDay("2026-12-29", 25_690),
    });
    const r = await replayFutures(
      baseInput({
        from: "2026-12-28",
        to: "2026-12-29",
        rollDays: 0,
        signals: [sig(at("2026-12-28", "10:00"), 25_700)],
        symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ exitReason: "expiry_close", exitTime: at("2026-12-29", "14:30") });
  });
  it("auto-roll is not implemented: the trader has not decided the roll rules", async () => {
    await expect(replayFutures(baseInput({ rollPolicy: "auto-roll" }))).rejects.toThrow(/auto-roll.*decision pending/i);
  });
});

describe("futures not configured", () => {
  it("every signal SKIPs futures_not_configured (the engine's fail-closed default)", async () => {
    const plain: Settings = {
      killSwitch: true,
      maxOpenPositions: 5,
      maxDailyLoss: 10_000,
      totalCapital: 1_000_000,
      tradingStart: "09:15",
      tradingEnd: "15:15",
      webhookSecret: SECRET,
      globalPaperMode: false,
      paperTotalCapital: 0,
    };
    const store = candleStore({ [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_700) });
    const r = await replayFutures(
      baseInput({ settings: plain, signals: [sig(at(D1, "10:00"), 25_700), sig(at(D1, "11:00"), 25_700)], getContractCandles: store.get }),
    );
    expect(r.trades).toHaveLength(0);
    expect(r.outcomes.map((o) => (o.kind === "skip" && o.decision.type === "SKIP" ? o.decision.reason : o.kind))).toEqual([
      "futures_not_configured",
      "futures_not_configured",
    ]);
  });
});

describe("candle sources — live, recorded, then spot + basis (APPROXIMATE)", () => {
  const NOV: BacktestContract = { ...DEC, token: "synthetic:NIFTY24NOV26FUT", tradingsymbol: "NIFTY24NOV26FUT", expiry: "2026-11-24", synthetic: true };
  const D = "2026-11-10";
  const liveCalls: string[] = [];
  const source = makeContractCandleSource({
    fetchLive: (c, date) => {
      liveCalls.push(`${c.tradingsymbol}|${date}`);
      return c.tradingsymbol === "NIFTY29DEC26FUT" ? { ok: true, candles: flatDay(date, 25_800) } : { ok: false, error: "no history" };
    },
    fetchRecorded: (c, date) =>
      c.tradingsymbol === "NIFTY25JAN27FUT" ? { ok: true, candles: flatDay(date, 25_950) } : { ok: false, error: "not recorded" },
    fetchSpot: (_u, date) => ({ ok: true, candles: flatDay(date, 25_600) }),
    basis: { mode: "constant", points: 90 },
  });

  it("a live contract comes from Angel", async () => {
    const r = await source(DEC, D);
    expect(r.ok && r.source).toBe("live_contract");
  });
  it("a contract Angel has no history for comes from a recording when one exists", async () => {
    const r = await source(JAN, D);
    expect(r.ok && r.source).toBe("recorded");
  });
  it("an expired (synthetic) contract is never asked of Angel; it falls back to spot + basis", async () => {
    liveCalls.length = 0;
    const r = await source(NOV, D);
    expect(liveCalls).toHaveLength(0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.source).toBe("spot_basis");
    expect(r.candles[0]!.open).toBe(25_690);
    expect(r.note).toContain("APPROXIMATE (spot + basis");
  });
  it("labels", () => {
    expect(DATA_SOURCE_LABEL.spot_basis).toBe("APPROXIMATE (spot + basis)");
    expect(DATA_SOURCE_LABEL.live_contract).toBe("live contract");
    expect(DATA_SOURCE_LABEL.recorded).toBe("recorded");
  });
  it("linear basis decays with days to expiry (06 §5.2: ≈ 92 points with 32 days left)", () => {
    expect(basisAt({ mode: "linear", annualPct: 4.1 }, 25_607.2, "2026-11-27", "2026-12-29")).toBeCloseTo(92.05, 1);
    expect(basisAt({ mode: "linear", annualPct: 4.1 }, 25_607.2, "2026-12-29", "2026-12-29")).toBe(0);
    expect(basisAt({ mode: "constant", points: 90 }, 25_000, "2026-11-27", "2026-12-29")).toBe(90);
  });

  it("the replay labels each day's data source and each trade's", async () => {
    const r = await replayFutures(
      baseInput({
        from: D,
        to: D,
        contracts: [NOV, DEC, JAN],
        signals: [sig(at(D, "10:00"), 25_690)],
        getContractCandles: source,
      }),
    );
    expect(r.days[0]!.sources).toEqual([
      expect.objectContaining({ contract: "NIFTY24NOV26FUT", source: "spot_basis" }),
    ]);
    expect(r.trades[0]).toMatchObject({ contract: "NIFTY24NOV26FUT", entrySource: "spot_basis", exitSource: "spot_basis" });
  });
});

describe("a carried position whose contract expires while its data is missing", () => {
  it("is closed at the last known close (expiry_close), never carried past expiry", async () => {
    const store = candleStore({ "NIFTY29DEC26FUT|2026-12-28": flatDay("2026-12-28", 25_700) }); // none on the 29th
    const r = await replayFutures(
      baseInput({
        from: "2026-12-28",
        to: "2026-12-31",
        rollDays: 0,
        signals: [sig(at("2026-12-28", "10:00"), 25_700)],
        symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
        getContractCandles: store.get,
      }),
    );
    expect(trades(r)[0]).toMatchObject({ exitReason: "expiry_close", exitPrice: 25_700, exitTime: at("2026-12-28", "15:15") });
    expect(r.days.find((d) => d.date === "2026-12-29")!.dataGaps).toEqual([expect.objectContaining({ contract: "NIFTY29DEC26FUT" })]);
  });
});

// F3 review HIGH-1 — the live-only carry gate must not blind the backtest: replayFutures models the
// close lapse and the next-open re-arm itself (07 §3.7), so an NRML symbol trades even when the
// settings (e.g. the CLI's) do not set futCarryEnabled.
describe("carry-forward (NRML) is backtested without futCarryEnabled", async () => {
  const store = candleStore({ [`NIFTY29DEC26FUT|${D1}`]: flatDay(D1, 25_700) });
  const { futCarryEnabled: _ignored, ...cliSettings } = futSettings;
  const r = await replayFutures(
    baseInput({
      from: D1,
      to: D1,
      signals: [sig(at(D1, "10:00"), 25_700)],
      symbols: { "NIFTY1!": { config: futCfg({ product: "NRML" }), signalChart: "contract" } },
      settings: cliSettings,
      getContractCandles: store.get,
    }),
  );
  it("the NRML entry is taken (never fut_carry_disabled)", () => {
    expect(r.outcomes.some((o) => o.kind === "skip" && o.decision.type === "SKIP" && o.decision.reason === "fut_carry_disabled")).toBe(false);
    expect(trades(r)).toHaveLength(1);
  });
});
