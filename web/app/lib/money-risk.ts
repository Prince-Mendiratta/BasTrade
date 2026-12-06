// Simple-UX — Settings → Money & risk: one form over two core routes. Pure (tests/money-risk-lib.test.ts).
//   • PUT /api/settings: paper capital, live capital, daily max-loss, max open positions;
//   • PUT /api/futures-settings: the standing futures margin budget, max ₹ loss per futures trade
//     (an emptied value is cleared: null).
// Only changed values are sent. The core re-checks every value.

import type { CoreFuturesSettings, CoreSettings } from "@/server/core-data";
import type { FuturesSettingsPatch, SettingsPatchInput } from "@/server/core-mutations";

export interface MoneyForm {
  paperTotalCapital: string;
  totalCapital: string;
  futMarginBudgetStanding: string;
  maxRiskPerTrade: string;
  maxDailyLoss: string;
  maxOpenPositions: string;
}

export type MoneyErrors = Partial<Record<keyof MoneyForm, string>>;

export function moneyFormOf(s: CoreSettings, f: CoreFuturesSettings): MoneyForm {
  const opt = (v: number | undefined) => (v !== undefined && v > 0 ? String(v) : "");
  return {
    paperTotalCapital: opt(s.paperTotalCapital),
    totalCapital: opt(s.totalCapital),
    futMarginBudgetStanding: opt(f.futMarginBudgetStanding),
    maxRiskPerTrade: opt(f.maxRiskPerTrade),
    maxDailyLoss: String(s.maxDailyLoss),
    maxOpenPositions: String(s.maxOpenPositions),
  };
}

/** "1,00,000" / "₹ 5000" → a number; "" → null; anything else → NaN. */
function amount(raw: string): number | null {
  const t = raw.replace(/[₹,\s]/g, "");
  if (t === "") return null;
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
}

export function parseMoneyForm(
  form: MoneyForm,
  s: CoreSettings,
  f: CoreFuturesSettings,
): { errors: MoneyErrors; settings: SettingsPatchInput; futures: FuturesSettingsPatch } {
  const errors: MoneyErrors = {};
  const settings: SettingsPatchInput = {};
  const futures: FuturesSettingsPatch = {};

  // Paper capital: required (> 0) — the paper lane confirms itself from it every day.
  const paper = amount(form.paperTotalCapital);
  if (paper === null || !(paper > 0)) errors.paperTotalCapital = "Enter an amount above ₹0.";
  else if (paper !== s.paperTotalCapital) settings.paperTotalCapital = paper;

  // Live capital: optional until a symbol trades live; it cannot be set back to 0.
  const live = amount(form.totalCapital);
  if (live === null) {
    if (s.totalCapital > 0) errors.totalCapital = "Enter an amount above ₹0.";
  } else if (!(live > 0)) errors.totalCapital = s.totalCapital > 0 ? "Enter an amount above ₹0." : "Enter an amount above ₹0, or leave it empty.";
  else if (live !== s.totalCapital) settings.totalCapital = live;

  const loss = amount(form.maxDailyLoss);
  if (loss === null || Number.isNaN(loss) || loss < 0) errors.maxDailyLoss = "Enter ₹0 or more (0 turns the limit off).";
  else if (loss !== s.maxDailyLoss) settings.maxDailyLoss = loss;

  const open = amount(form.maxOpenPositions);
  if (open === null || !Number.isInteger(open) || open < 1) errors.maxOpenPositions = "Enter a whole number, 1 or more.";
  else if (open !== s.maxOpenPositions) settings.maxOpenPositions = open;

  // Futures values: empty clears (null); otherwise above 0.
  for (const key of ["futMarginBudgetStanding", "maxRiskPerTrade"] as const) {
    const v = amount(form[key]);
    const before = f[key] ?? null;
    if (v === null) {
      if (before !== null) futures[key] = null;
    } else if (!(v > 0)) errors[key] = "Enter an amount above ₹0, or leave it empty.";
    else if (v !== before) futures[key] = v;
  }
  return { errors, settings, futures };
}
