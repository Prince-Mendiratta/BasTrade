// Wave 2 F6 — the pure futures helpers (app/lib/futures.ts) and the trader labels map.

import { describe, expect, test } from "vitest";
import {
  futuresHints,
  parseFuturesField,
  futuresOffReasons,
  validateEodTimes,
  lockoutLabel,
  rangeText,
  FUTURES_FIELDS,
  PROTECTION_LABELS,
} from "@/lib/futures";
import { ALERT_LABELS, REASON_LABELS, describeReason, parseAlertReason } from "@/lib/trader-labels";

const field = (k: string) => FUTURES_FIELDS.find((f) => f.key === k)!;

describe("futuresHints", () => {
  const base = { lotSize: 65, lots: 2, price: 25_700, exitMode: "pct" as const, slPct: 1, targetPct: 2, slPoints: 0, targetPoints: 0, marginPerLot: 190_000, fallbackPct: 15 };

  test("% exits: notional, Angel's margin, ₹ at stop per lot and in total", () => {
    const h = futuresHints(base)!;
    expect(h).toMatchObject({ units: 130, notionalPerLot: 1_670_500, notional: 3_341_000, marginPerLot: 190_000, margin: 380_000, marginIsEstimate: false });
    expect(h.stopPoints).toBe(257);
    expect(h.stopPerLot).toBe(16_705);
    expect(h.stop).toBe(33_410);
    expect(h.targetPerLot).toBe(33_410);
  });

  test("points exits use the points; no Angel figure → the estimate, flagged", () => {
    const h = futuresHints({ ...base, exitMode: "points", slPoints: 50, targetPoints: 120, marginPerLot: null })!;
    expect(h.stopPerLot).toBe(3_250);
    expect(h.target).toBe(15_600);
    expect(h).toMatchObject({ marginIsEstimate: true, marginPerLot: 250_575 });
  });

  test("a missing price / lot size / lots → null", () => {
    expect(futuresHints({ ...base, price: 0 })).toBeNull();
    expect(futuresHints({ ...base, lots: 0 })).toBeNull();
    expect(futuresHints({ ...base, lots: 1.5 })).toBeNull();
  });
});

describe("futures settings fields", () => {
  test("ranges mirror the core: leverage (0, 20], stop gap (0, 2), attempts 1–10", () => {
    const lev = field("futLeverageCap");
    expect(parseFuturesField(lev, "0")).toHaveProperty("error");
    expect(parseFuturesField(lev, "20")).toEqual({ value: 20 });
    expect(parseFuturesField(lev, "21")).toHaveProperty("error");
    expect(parseFuturesField(field("futStopLimitGapPct"), "2")).toHaveProperty("error");
    expect(parseFuturesField(field("futStopLimitGapPct"), "1.5")).toEqual({ value: 1.5 });
    expect(parseFuturesField(field("stopRepriceAttempts"), "2.5")).toEqual({ error: "Enter a whole number." });
    expect(parseFuturesField(field("stopRepriceAttempts"), "1")).toEqual({ value: 1 });
    expect(rangeText(lev)).toBe("Allowed: more than 0, up to 20 ×");
  });

  test("empty = not set (null); a time must be HH:MM from 09:15", () => {
    expect(parseFuturesField(field("maxRiskPerTrade"), "  ")).toEqual({ value: null });
    expect(parseFuturesField(field("futLastEntry"), "9:30")).toEqual({ error: "Use HH:MM (24-hour)." });
    expect(parseFuturesField(field("futLastEntry"), "09:00")).toEqual({ error: "Must be 09:15 or later." });
    expect(parseFuturesField(field("futLastEntry"), "14:45")).toEqual({ value: "14:45" });
  });

  test("futures are OFF until the four risk values, today's margin budget and a daily max-loss are set", () => {
    expect(futuresOffReasons({}, { futMarginBudget: null, maxDailyLoss: 0 })).toEqual([
      "Leverage cap",
      "Max ₹ risk per trade",
      "Last futures entry",
      "Expiry-day cut-off",
      "Futures margin budget (Money & risk)",
      "Daily max-loss above ₹0 (Money & risk), or turn the daily risk budget off",
    ]);
    const all = { futLeverageCap: 3, maxRiskPerTrade: 20_000, futLastEntry: "14:45", futExpiryCutoff: "13:00" };
    expect(futuresOffReasons(all, { futMarginBudget: 500_000, maxDailyLoss: 10_000 })).toEqual([]);
    expect(futuresOffReasons({ ...all, riskBudgetMode: "off" }, { futMarginBudget: 500_000, maxDailyLoss: 0 })).toEqual([]);
  });
});

describe("day-end times", () => {
  const ok = { lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10" };
  test("within the caps → no errors", () => {
    expect(validateEodTimes(ok)).toEqual({});
    expect(validateEodTimes({ ...ok, squareOffTime: "15:08", futSquareOffTime: "15:13" })).toEqual({});
  });
  test("past 15:08 / 15:13 → refused with Angel's reason", () => {
    const e = validateEodTimes({ ...ok, squareOffTime: "15:09", futSquareOffTime: "15:14" });
    expect(e.squareOffTime).toMatch(/15:08 or earlier.*15:10/);
    expect(e.futSquareOffTime).toMatch(/15:13 or earlier.*15:15/);
  });
  test("last entry must come before the square-off; the futures square-off after the last futures entry", () => {
    expect(validateEodTimes({ ...ok, lastEntryTime: "15:00" }).lastEntryTime).toBeDefined();
    expect(validateEodTimes(ok, "15:11").futSquareOffTime).toMatch(/last futures entry/);
  });
});

describe("labels", () => {
  test("lockout keys", () => {
    expect(lockoutLabel("FUT:NIFTY")).toMatchObject({ name: "NIFTY futures", isFutures: true });
    expect(lockoutLabel("SBIN")).toMatchObject({ name: "SBIN", isFutures: false });
  });

  test("every protection state has words", () => {
    for (const s of ["stop_working", "entry_working", "gap_repricing", "exit_in_flight", "unprotected", "act_by_hand"] as const) {
      expect(PROTECTION_LABELS[s].label.length).toBeGreaterThan(0);
    }
  });

  test("every engine SkipReason (incl. the 11 futures ones) has a label", () => {
    const skipReasons = [
      "bad_secret", "bad_action", "duplicate", "symbol_not_allowed", "short_requires_mis", "side_not_allowed", "stopped_out_today",
      "capital_not_confirmed", "kill_switch_off", "outside_hours", "position_exists", "max_positions", "daily_loss_halt",
      "outside_price_band", "insufficient_capital", "futures_not_configured", "invalid_exit_config", "contract_unresolved",
      "expiry_cutoff", "band_ref_unavailable", "band_ref_invalid", "margin_unavailable", "insufficient_margin", "notional_cap",
      "risk_per_trade", "risk_budget", "fut_carry_disabled", "stale", "no_session", "live_blocked_echo_unverified",
    ];
    for (const r of skipReasons) expect(REASON_LABELS[r], r).toBeDefined();
  });

  test("the act-by-hand alerts are urgent and say so", () => {
    for (const k of ["stop_gap_flatten_exhausted", "exit_reprice_exhausted", "squareoff_gave_up"]) {
      expect(ALERT_LABELS[k]!.tone).toBe("urgent");
      expect(ALERT_LABELS[k]!.action).toMatch(/by hand/i);
    }
  });

  test("describeReason reads alert:P1:<kind>, plain codes, and leaves operator notes alone", () => {
    expect(parseAlertReason("alert:P1:stop_gapped_through")).toEqual({ level: "P1", kind: "stop_gapped_through" });
    expect(describeReason("alert:P1:stop_gap_flatten_exhausted")).toMatchObject({ level: "P1", tone: "urgent" });
    expect(describeReason("alert:P2:brand_new_kind")).toMatchObject({ label: "brand_new_kind", level: "P2" });
    expect(describeReason("risk_per_trade")).toMatchObject({ label: "Too much risk per trade" });
    expect(describeReason("mode_changed:paper->live")).toBeNull();
    expect(describeReason(null)).toBeNull();
  });
});
