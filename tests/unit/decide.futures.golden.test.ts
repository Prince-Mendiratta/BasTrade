// Wave 2 F2 — THE GOLDEN RULE: an equity symbol with no F2 fields decides byte-identically.
//
// The reference is a frozen copy of the pre-F2 engine (tests/fixtures/legacyDecide.v2.ts). We
// sweep a grid of equity inputs, one for every gate and its boundaries, and require the live engine
// to return a Decision that is deep-equal AND has the same key order (JSON-identical) as the
// reference. An EQ intent must carry none of the new futures keys.

import { describe, it, expect } from "bun:test";
import { decide } from "../../src/engine/decide.ts";
import { legacyDecideV2 } from "../fixtures/legacyDecide.v2.ts";
import type {
  DayState,
  MarketContext,
  OpenPosition,
  Settings,
  Signal,
  SymbolConfig,
} from "../../src/engine/types.ts";

const SECRET = "s3cret";
const at = (iso: string) => new Date(iso);

const signal: Signal = { secret: SECRET, symbol: "RELIANCE", price: 2500, barTime: "1716450900", action: "BUY" };
const config: SymbolConfig = {
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 2,
  bandUpperPct: 2,
};
const settings: Settings = {
  killSwitch: true,
  maxOpenPositions: 2,
  maxDailyLoss: 5000,
  totalCapital: 100_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  webhookSecret: SECRET,
  globalPaperMode: false,
  paperTotalCapital: 50_000,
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
const pos = (symbol: string, side?: "LONG" | "SHORT"): OpenPosition => ({
  symbol,
  qty: 10,
  entryPrice: 2500,
  slPrice: 2475,
  targetPrice: 2550,
  product: "MIS",
  openedAt: at("2026-05-23T04:00:00Z"),
  ...(side ? { side } : {}),
});

function futRow(over: Partial<OpenPosition> = {}): OpenPosition {
  return {
    symbol: "NIFTY1!",
    qty: 65,
    entryPrice: 25_600,
    slPrice: 25_344,
    targetPrice: 26_112,
    product: "MIS",
    openedAt: at("2026-05-23T04:00:00Z"),
    side: "LONG",
    underlying: "NIFTY",
    kind: "FUT",
    lotSize: 65,
    capitalCharge: 190_000,
    riskAtStop: 16_640,
    ...over,
  };
}

type Case = {
  name: string;
  signal?: Partial<Signal>;
  market?: Partial<MarketContext>;
  config?: Partial<SymbolConfig> | null;
  settings?: Partial<Settings>;
  open?: OpenPosition[];
  day?: Partial<DayState>;
};

const cases: Case[] = [
  { name: "happy BUY" },
  { name: "happy SELL (short on)", signal: { action: "SELL" }, config: { allowShort: true } },
  { name: "strategyId threads", signal: { strategyId: "kk9" } },
  { name: "paper by global", settings: { globalPaperMode: true } },
  { name: "paper by symbol", config: { paperMode: true } },
  { name: "CNC long", config: { product: "CNC" } },
  { name: "NRML long (EQ)", config: { product: "NRML" } },
  { name: "bad secret", signal: { secret: "nope" } },
  { name: "empty configured secret", settings: { webhookSecret: "" }, signal: { secret: "" } },
  // v3: EXIT became a real action (a v2 symbol SKIPs it exit_not_enabled, tests/unit/decide.v3.test.ts),
  // so an action that is still unknown stands in for this gate.
  { name: "bad action", signal: { action: "CLOSE" as never } },
  { name: "missing symbol", config: null },
  { name: "disabled symbol", config: { enabled: false } },
  { name: "SELL on CNC", signal: { action: "SELL" }, config: { product: "CNC", allowShort: true } },
  { name: "SELL on NRML (EQ)", signal: { action: "SELL" }, config: { product: "NRML", allowShort: true } },
  { name: "SELL with shorts off", signal: { action: "SELL" } },
  { name: "BUY with longs off", config: { allowLong: false } },
  { name: "stopped out", day: { stoppedOutToday: ["RELIANCE"] } },
  { name: "other symbol stopped out", day: { stoppedOutToday: ["TCS"] } },
  { name: "capital unconfirmed", day: { capitalConfirmed: false } },
  { name: "kill switch", settings: { killSwitch: false } },
  { name: "before open", market: { now: at("2026-05-23T03:44:00Z") } },
  { name: "at open", market: { now: at("2026-05-23T03:45:00Z") } },
  { name: "at close", market: { now: at("2026-05-23T09:45:00Z") } },
  { name: "after close", market: { now: at("2026-05-23T09:46:00Z") } },
  { name: "position exists (long)", open: [pos("RELIANCE")] },
  { name: "position exists (short)", open: [pos("RELIANCE", "SHORT")] },
  { name: "max positions", open: [pos("TCS"), pos("INFY")] },
  { name: "below cap", open: [pos("TCS")] },
  { name: "halted", day: { halted: true } },
  { name: "band floor edge", market: { ltp: 2450 } },
  { name: "below band", market: { ltp: 2449.95 } },
  { name: "band ceil edge", market: { ltp: 2550 } },
  { name: "above band", market: { ltp: 2550.05 } },
  { name: "NaN ltp", market: { ltp: NaN } },
  { name: "NaN price", signal: { price: NaN } },
  { name: "capital exact fit", day: { deployedCapital: 75_000 } },
  { name: "insufficient capital", day: { deployedCapital: 75_001 } },
  { name: "paper capital via settings swap", settings: { totalCapital: 24_999 } },
  // Review gap — EQ decisions with F2-shaped open rows present.
  { name: "open FUT row present (other underlying)", open: [futRow()] },
  { name: "open FUT row fills the cap", open: [futRow(), pos("TCS")] },
  { name: "open FUT row with underlying = this symbol", open: [futRow({ underlying: "RELIANCE" })] },
  { name: "stray underlying on an EQ position", open: [{ ...pos("RELIANCE-BE"), underlying: "RELIANCE" }] },
  { name: "stray underlying = another symbol", open: [{ ...pos("RELIANCE"), underlying: "TCS" }] },
  { name: "stray kind/charges on an EQ position", open: [{ ...pos("TCS"), kind: "EQ", capitalCharge: NaN, riskAtStop: NaN }] },
  { name: "NaN capital stays legacy for EQ", settings: { totalCapital: NaN } },
  { name: "NaN deployed stays legacy for EQ", day: { deployedCapital: NaN } },
];

function args(c: Case) {
  const cfg = c.config === null ? undefined : { ...config, ...c.config };
  return [
    { ...signal, ...c.signal },
    { ltp: 2500, now: at("2026-05-23T04:30:00Z"), ...c.market },
    cfg,
    { ...settings, ...c.settings },
    c.open ?? [],
    { ...day, ...c.day },
  ] as const;
}

const FUT_KEYS = ["lots", "lotSize", "capitalCharge", "riskAtStop", "exit", "instrument"];

describe("golden: EQ with no F2 fields decides byte-identically to the pre-F2 engine", () => {
  for (const c of cases) {
    it(c.name, () => {
      const a = args(c);
      const live = decide(...a);
      const ref = legacyDecideV2(...a);
      expect(live).toStrictEqual(ref);
      expect(JSON.stringify(live)).toBe(JSON.stringify(ref));
      if (live.type === "PLACE") {
        for (const k of FUT_KEYS) expect(Object.keys(live.order)).not.toContain(k);
      }
    });
  }
});

describe("golden: explicit EQ defaults are the same as absent fields", () => {
  for (const c of cases) {
    if (c.config === null) continue;
    it(c.name, () => {
      const a = args({ ...c, config: { ...c.config, kind: "EQ", exitMode: "pct", bandRef: "traded" } });
      expect(JSON.stringify(decide(...a))).toBe(JSON.stringify(legacyDecideV2(...args(c))));
    });
  }

  it("futures risk settings and a stray instrument are ignored for EQ", () => {
    const base = args({ name: "happy" });
    const withFut = decide(
      base[0],
      { ...base[1] },
      base[2],
      { ...base[3], futLeverageCap: 0, maxRiskPerTrade: 0, futMarginBudget: 0, futLastEntry: "09:00" },
      base[4],
      base[5],
    );
    expect(JSON.stringify(withFut)).toBe(JSON.stringify(legacyDecideV2(...base)));
  });
});
