// Simple-UX — the Today page's logic (web/app/lib/today.ts): one status line with the ONE thing to
// do, and what "Start the day" does (the Angel login + today's LIVE capital from the saved values;
// paper confirms itself). Pure functions, no React.

import { describe, it, expect } from "vitest";
import { alertOutcome, lanesInUse, readiness, startDayPlan, type TodayInput } from "@/lib/today";
import type { CoreFuturesSettings, CoreSettings, CoreStatus, CoreSymbol } from "@/server/core-data";
import { STATUS_V2, SYMBOL_V2 } from "@/test/fixtures";

const STATUS: CoreStatus = {
  ...STATUS_V2,
  sessionValid: true,
  capitalConfirmed: false,
  paperCapitalConfirmed: true,
  killSwitch: true,
  openPositions: 0,
  realizedPnl: 0,
  maxDailyLoss: 15_000,
  totalCapital: 300_000,
  paperTotalCapital: 500_000,
  deployedCapital: 0,
  tradesCount: 0,
  halted: false,
  marketOpen: true,
  nowIst: "10:00",
  date: "2026-12-07",
  stoppedOutToday: [],
  latencyP50: null,
  latencyP95: null,
  futMarginBudget: 400_000,
};

const SETTINGS: CoreSettings = {
  killSwitch: true,
  maxOpenPositions: 1,
  maxDailyLoss: 15_000,
  totalCapital: 300_000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  globalPaperMode: true,
  paperTotalCapital: 500_000,
  webhookSecretSet: true,
};

const NIFTY: CoreSymbol = {
  ...SYMBOL_V2,
  symbol: "NIFTY1!",
  enabled: true,
  product: "MIS",
  qty: 0,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 1,
  bandUpperPct: 1,
  paperMode: true,
  paperSlippageTicks: 1,
  allowLong: true,
  allowShort: true,
  kind: "FUT",
  underlying: "NIFTY",
  lots: 1,
  bandRef: "chart_contract",
  signalMode: "v3_long_short_exit",
};

const RELIANCE: CoreSymbol = { ...SYMBOL_V2, symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 0, bandUpperPct: 50, paperMode: false, paperSlippageTicks: 1, allowLong: true, allowShort: false };

const FUTURES: CoreFuturesSettings = { futLeverageCap: 5, maxRiskPerTrade: 7000, futLastEntry: "15:00", futExpiryCutoff: "14:30", futMarginBudgetStanding: 400_000 };

function input(over: { status?: Partial<CoreStatus>; settings?: Partial<CoreSettings>; symbols?: CoreSymbol[]; futures?: CoreFuturesSettings | null } = {}): TodayInput {
  return {
    status: { ...STATUS, ...over.status },
    settings: { ...SETTINGS, ...over.settings },
    symbols: over.symbols ?? [NIFTY],
    futures: over.futures === undefined ? FUTURES : over.futures,
  };
}

describe("lanesInUse", () => {
  it("global paper: every enabled symbol is paper", () => {
    expect(lanesInUse(input({ symbols: [NIFTY, RELIANCE, { ...RELIANCE, symbol: "TCS", enabled: false }] }))).toEqual({ paper: ["NIFTY1!", "RELIANCE"], live: [] });
  });
  it("global live: by each symbol's own lane", () => {
    expect(lanesInUse(input({ settings: { globalPaperMode: false }, symbols: [NIFTY, RELIANCE] }))).toEqual({ paper: ["NIFTY1!"], live: ["RELIANCE"] });
  });
});

describe("readiness — one line, the ONE thing to do", () => {
  it("ready on paper: names the symbol, no action", () => {
    const r = readiness(input());
    expect(r).toMatchObject({ ready: true, headline: "Ready: paper trading NIFTY1!", action: null });
  });

  it("ready on both lanes lists each", () => {
    const r = readiness(input({ settings: { globalPaperMode: false }, status: { capitalConfirmed: true }, symbols: [NIFTY, RELIANCE] }));
    expect(r.headline).toBe("Ready: live trading RELIANCE · paper trading NIFTY1!");
  });

  it("many symbols are summarised", () => {
    const syms = ["A", "B", "C", "D", "E"].map((s) => ({ ...RELIANCE, symbol: s, paperMode: true }));
    expect(readiness(input({ symbols: syms })).headline).toBe("Ready: paper trading A, B, C and 2 more");
  });

  it("yesterday's session is not today's → Start the day", () => {
    const r = readiness(input({ status: { sessionValid: true, sessionToday: false } }));
    expect(r).toMatchObject({ headline: "Not ready: start the day", action: { kind: "start-day" } });
    expect(startDayPlan(input({ status: { sessionValid: true, sessionToday: false } })).session).toBe(true);
  });

  it("no session → Start the day", () => {
    const r = readiness(input({ status: { sessionValid: false } }));
    expect(r).toMatchObject({ ready: false, headline: "Not ready: start the day", action: { kind: "start-day" } });
  });

  it("live capital not confirmed → Start the day (one click, the saved amount)", () => {
    const r = readiness(input({ settings: { globalPaperMode: false }, symbols: [RELIANCE] }));
    expect(r).toMatchObject({ ready: false, headline: "Not ready: confirm today's live capital", action: { kind: "start-day" } });
    expect(r.detail).toContain("₹3,00,000");
  });

  it("paper never asks for the capital click", () => {
    expect(readiness(input({ status: { capitalConfirmed: false, paperCapitalConfirmed: true } })).ready).toBe(true);
  });

  it("order: halted, then webhook secret, symbols, kill switch, saved capital, futures, then the daily start", () => {
    const worst = input({
      status: { halted: true, sessionValid: false },
      settings: { webhookSecretSet: false, killSwitch: false, paperTotalCapital: 0 },
      futures: {},
    });
    expect(readiness(worst).headline).toBe("Stopped for today: the daily loss limit was hit");
    const noHalt = { ...worst, status: { ...worst.status, halted: false } };
    expect(readiness(noHalt)).toMatchObject({ headline: "Not ready: set a webhook secret", action: { kind: "link", to: "/settings" } });
    const secret = { ...noHalt, settings: { ...noHalt.settings, webhookSecretSet: true } };
    expect(readiness({ ...secret, symbols: [] })).toMatchObject({ headline: "Not ready: add a symbol", action: { kind: "link", to: "/symbols" } });
    expect(readiness(secret)).toMatchObject({ headline: "Not ready: trading is paused", action: { kind: "arm" } });
    const armed = { ...secret, status: { ...secret.status, killSwitch: true }, settings: { ...secret.settings, killSwitch: true } };
    expect(readiness(armed)).toMatchObject({ headline: "Not ready: set your paper capital", action: { kind: "link", to: "/settings" } });
    const capital = { ...armed, settings: { ...armed.settings, paperTotalCapital: 500_000 } };
    expect(readiness(capital).headline).toBe("Not ready: futures are off");
    expect(readiness(capital).detail).toMatch(/Leverage cap/);
    expect(readiness({ ...capital, futures: FUTURES })).toMatchObject({ headline: "Not ready: start the day" });
  });

  it("paper halted alone stops paper", () => {
    expect(readiness(input({ status: { paperHalted: true } as Partial<CoreStatus> })).headline).toBe("Stopped for today: the daily loss limit was hit");
  });

  it("futures off when no budget is in force (no standing one, none today)", () => {
    const r = readiness(input({ status: { futMarginBudget: null }, futures: { ...FUTURES, futMarginBudgetStanding: undefined } }));
    expect(r.headline).toBe("Not ready: futures are off");
    expect(r.detail).toMatch(/futures margin budget/i);
  });

  it("futures settings not loaded yet: no futures verdict (no false alarm)", () => {
    expect(readiness(input({ futures: null })).ready).toBe(true);
  });

  it("outside trading hours is still ready, and says so", () => {
    const r = readiness(input({ status: { marketOpen: false } }));
    expect(r.ready).toBe(true);
    expect(r.detail).toMatch(/09:15–15:15/);
  });
});

describe("startDayPlan", () => {
  it("paper: the Angel login only (paper capital confirms itself)", () => {
    expect(startDayPlan(input({ status: { sessionValid: false } }))).toEqual({ session: true, capital: null, blocked: null, done: false });
  });

  it("paper with a session: nothing to do", () => {
    expect(startDayPlan(input())).toEqual({ session: false, capital: null, blocked: null, done: true });
  });

  it("live: the login AND today's live capital from the saved values (with the standing futures budget)", () => {
    const p = startDayPlan(input({ status: { sessionValid: false }, settings: { globalPaperMode: false }, symbols: [RELIANCE] }));
    expect(p).toEqual({ session: true, capital: { amount: 300_000, mode: "live", futMarginBudget: 400_000 }, blocked: null, done: false });
  });

  it("live without a standing futures budget sends none", () => {
    const p = startDayPlan(input({ settings: { globalPaperMode: false }, symbols: [RELIANCE], futures: { ...FUTURES, futMarginBudgetStanding: undefined } }));
    expect(p.capital).toEqual({ amount: 300_000, mode: "live" });
  });

  it("live already confirmed today: no capital step", () => {
    const p = startDayPlan(input({ status: { capitalConfirmed: true }, settings: { globalPaperMode: false }, symbols: [RELIANCE] }));
    expect(p).toEqual({ session: false, capital: null, blocked: null, done: true });
  });

  it("live with no saved live capital: blocked with the fix", () => {
    const p = startDayPlan(input({ settings: { globalPaperMode: false, totalCapital: 0 }, symbols: [RELIANCE] }));
    expect(p.capital).toBeNull();
    expect(p.blocked).toMatch(/live capital/i);
  });
});

describe("alertOutcome", () => {
  const row = { state: "done", decision: null, reason: null, mode: null, heldReason: null } as const;
  it("a placed alert says which lane", () => {
    expect(alertOutcome({ ...row, decision: "PLACE", mode: "paper" })).toEqual({ label: "Traded (paper)", tone: "placed", why: null });
    expect(alertOutcome({ ...row, decision: "PLACE", mode: "live" }).label).toBe("Traded (live)");
  });
  it("a skipped alert gives the reason in words", () => {
    expect(alertOutcome({ ...row, decision: "SKIP", reason: "capital_not_confirmed" })).toEqual({ label: "Skipped", tone: "skipped", why: "Capital not confirmed" });
    expect(alertOutcome({ ...row, decision: "SKIP", reason: "brand_new_code" }).why).toBe("brand_new_code");
  });
  it("waiting, too old and not sent", () => {
    expect(alertOutcome({ ...row, state: "received", heldReason: "ltp_cold" })).toEqual({ label: "Waiting", tone: "waiting", why: "Waiting for a price" });
    expect(alertOutcome({ ...row, state: "stale" }).label).toBe("Too old");
    expect(alertOutcome({ ...row, state: "failed", reason: "place_failed" })).toMatchObject({ label: "Not sent", tone: "failed" });
  });
});
