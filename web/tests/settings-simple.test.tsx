// Simple-UX — Settings: the Trading section (paper / live, taking new trades, the webhook secret) and
// the Money & risk form. Presentational components: the route owns the mutations and the confirm
// modals for the dangerous directions (going live, pausing trading).

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TradingSection } from "@/components/settings/trading-section";
import { MoneyRiskForm } from "@/components/settings/money-risk-form";
import { ConfirmModal } from "@/components/confirm-modal";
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

function trading(over: Partial<CoreSettings> = {}) {
  const h = { onSetPaper: vi.fn(), onSetTradingOn: vi.fn(), onSaveSecret: vi.fn() };
  render(<TradingSection settings={{ ...SETTINGS, ...over }} switchingMode={false} togglingKill={false} savingSecret={false} secretError={null} {...h} />);
  return h;
}

describe("Settings → Trading", () => {
  it("paper is selected; choosing Live asks the route (which confirms)", async () => {
    const h = trading();
    expect(screen.getByRole("radio", { name: "Paper" })).toHaveAttribute("data-state", "on");
    await userEvent.click(screen.getByRole("radio", { name: "Live" }));
    expect(h.onSetPaper).toHaveBeenCalledWith(false);
  });

  it("'Take new trades' is the kill switch: on = armed; turning it off asks the route", async () => {
    const h = trading();
    const sw = screen.getByRole("switch", { name: "Take new trades" });
    expect(sw).toBeChecked();
    await userEvent.click(sw);
    expect(h.onSetTradingOn).toHaveBeenCalledWith(false);
  });

  it("the webhook secret is never shown; a typed one is saved", async () => {
    const h = trading();
    const input = screen.getByLabelText(/webhook secret/i) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(screen.getByText("Set")).toBeInTheDocument();
    await userEvent.type(input, "new-secret-123");
    await userEvent.click(screen.getByRole("button", { name: "Save secret" }));
    expect(h.onSaveSecret).toHaveBeenCalledWith("new-secret-123");
    expect(input.value).toBe("");
  });

  it("says when no secret is set", () => {
    trading({ webhookSecretSet: false });
    expect(screen.getByText("Not set")).toBeInTheDocument();
  });
});

function money(over: { settings?: Partial<CoreSettings>; futures?: CoreFuturesSettings; budget?: number | null; tradesFutures?: boolean } = {}) {
  const onSave = vi.fn();
  render(
    <MoneyRiskForm
      settings={{ ...SETTINGS, ...over.settings }}
      futures={over.futures ?? FUT}
      futMarginBudgetInForce={over.budget === undefined ? null : over.budget}
      tradesFutures={over.tradesFutures ?? true}
      saving={false}
      error={null}
      onSave={onSave}
    />,
  );
  return onSave;
}

describe("Settings → Money & risk", () => {
  it("prefills the saved values", () => {
    money();
    expect(screen.getByLabelText(/paper capital/i)).toHaveValue("500000");
    expect(screen.getByLabelText(/max loss per futures trade/i)).toHaveValue("7000");
    expect(screen.getByLabelText(/daily loss limit/i)).toHaveValue("15000");
    expect(screen.getByLabelText(/max open positions/i)).toHaveValue("1");
  });

  it("says futures are off without a margin budget, and saves the standing budget", async () => {
    const onSave = money();
    expect(screen.getByRole("status")).toHaveTextContent(/Futures are off.*Futures margin budget/);
    await userEvent.type(screen.getByLabelText(/futures margin budget/i), "400000");
    await userEvent.click(screen.getByRole("button", { name: "Save money & risk" }));
    expect(onSave).toHaveBeenCalledWith({ settings: {}, futures: { futMarginBudgetStanding: 400_000 } });
  });

  it("futures on when every value is set", () => {
    money({ futures: { ...FUT, futMarginBudgetStanding: 400_000 }, budget: 400_000 });
    expect(screen.getByRole("status")).toHaveTextContent("Futures are on.");
  });

  it("shows the error next to the field and sends nothing", async () => {
    const onSave = money();
    const paper = screen.getByLabelText(/paper capital/i);
    await userEvent.clear(paper);
    await userEvent.click(screen.getByRole("button", { name: "Save money & risk" }));
    expect(screen.getByText("Enter an amount above ₹0.")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe("the confirm modal (going live / pausing)", () => {
  it("confirms with the consequence on the button", async () => {
    const onConfirm = vi.fn();
    render(<ConfirmModal open title="Trade with real money?" message="Real orders." confirmLabel="Go live" destructive pending={false} onConfirm={onConfirm} onOpenChange={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Go live" }));
    expect(onConfirm).toHaveBeenCalled();
  });
});
