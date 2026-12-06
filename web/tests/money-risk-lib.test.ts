// Simple-UX — Settings → Money & risk (web/app/lib/money-risk.ts): one form over two core routes
// (PUT /api/settings and PUT /api/futures-settings). Only changed values are sent; bad values are
// refused in plain words, next to their field.

import { describe, it, expect } from "vitest";
import { moneyFormOf, parseMoneyForm } from "@/lib/money-risk";
import type { CoreFuturesSettings, CoreSettings } from "@/server/core-data";

const SETTINGS: CoreSettings = {
  killSwitch: true,
  maxOpenPositions: 1,
  maxDailyLoss: 15_000,
  totalCapital: 0,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  globalPaperMode: true,
  paperTotalCapital: 500_000,
  webhookSecretSet: true,
};
const FUT: CoreFuturesSettings = { futLeverageCap: 5, maxRiskPerTrade: 7000, futLastEntry: "15:00", futExpiryCutoff: "14:30" };

describe("moneyFormOf", () => {
  it("prefills from the core; an unset value is empty (0 live capital = not set)", () => {
    expect(moneyFormOf(SETTINGS, FUT)).toEqual({
      paperTotalCapital: "500000",
      totalCapital: "",
      futMarginBudgetStanding: "",
      maxRiskPerTrade: "7000",
      maxDailyLoss: "15000",
      maxOpenPositions: "1",
    });
  });
});

describe("parseMoneyForm", () => {
  it("nothing changed → no patches", () => {
    expect(parseMoneyForm(moneyFormOf(SETTINGS, FUT), SETTINGS, FUT)).toEqual({ errors: {}, settings: {}, futures: {} });
  });

  it("sends only what changed, to the right route", () => {
    const form = { ...moneyFormOf(SETTINGS, FUT), paperTotalCapital: "1,00,000", futMarginBudgetStanding: "200000", maxOpenPositions: "2" };
    expect(parseMoneyForm(form, SETTINGS, FUT)).toEqual({
      errors: {},
      settings: { paperTotalCapital: 100_000, maxOpenPositions: 2 },
      futures: { futMarginBudgetStanding: 200_000 },
    });
  });

  it("an emptied standing budget or max loss per trade is cleared (null)", () => {
    const fut = { ...FUT, futMarginBudgetStanding: 200_000 };
    const form = { ...moneyFormOf(SETTINGS, fut), futMarginBudgetStanding: "", maxRiskPerTrade: "" };
    expect(parseMoneyForm(form, SETTINGS, fut).futures).toEqual({ futMarginBudgetStanding: null, maxRiskPerTrade: null });
  });

  it("refuses bad values with the fix", () => {
    const form = { ...moneyFormOf(SETTINGS, FUT), paperTotalCapital: "0", totalCapital: "abc", maxDailyLoss: "-1", maxOpenPositions: "1.5", maxRiskPerTrade: "-5" };
    const r = parseMoneyForm(form, SETTINGS, FUT);
    expect(r.errors).toEqual({
      paperTotalCapital: "Enter an amount above ₹0.",
      totalCapital: "Enter an amount above ₹0, or leave it empty.",
      maxDailyLoss: "Enter ₹0 or more (0 turns the limit off).",
      maxOpenPositions: "Enter a whole number, 1 or more.",
      maxRiskPerTrade: "Enter an amount above ₹0, or leave it empty.",
    });
  });

  it("an empty live capital stays unset (it is needed only to trade live)", () => {
    expect(parseMoneyForm(moneyFormOf(SETTINGS, FUT), SETTINGS, FUT).settings).toEqual({});
  });
});
