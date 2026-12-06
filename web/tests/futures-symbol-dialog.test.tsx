// Wave 2 F6 — adding / editing an index future in the symbol dialog: the band reference is
// required, the ₹ hints follow the lots and exits, the margin is marked as an estimate without
// Angel's figure, and the saved config carries every FUT field.

import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import type { CoreFuturesQuote, CoreSymbol } from "@/server/core-data";

const getFuturesQuote = vi.fn();
vi.mock("@/server/core-fns", () => ({ getFuturesQuote: (...a: unknown[]) => getFuturesQuote(...a) }));

const QUOTE: CoreFuturesQuote = {
  ok: true,
  underlying: "NIFTY",
  contract: { tradingsymbol: "NIFTY29DEC26FUT", expiry: "2026-12-29", lotSize: 65, tickSize: 0.1, label: "NFO:58875" },
  ltp: 25_700,
  spotLtp: null,
  spotSupported: true,
  margin: null,
  fallbackPct: 15,
};

function wrap() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function renderDialog(symbol: CoreSymbol | null = null, error: string | null = null) {
  const onSubmit = vi.fn();
  render(<SymbolEditDialog open symbol={symbol} pending={false} error={error} onSubmit={onSubmit} onOpenChange={() => {}} />, { wrapper: wrap() });
  return { onSubmit };
}

beforeEach(() => {
  getFuturesQuote.mockReset();
  getFuturesQuote.mockResolvedValue(QUOTE);
});

async function startFuture() {
  await userEvent.click(screen.getByRole("radio", { name: "Index future" }));
  await userEvent.type(screen.getByLabelText("TradingView symbol"), "NIFTY1!");
  await userEvent.click(screen.getByRole("radio", { name: "NIFTY" }));
}

/** Simple-UX: a new future defaults to long / short / exit; these tests use the entry-only exits. */
async function entryOnly() {
  await userEvent.click(screen.getByRole("radio", { name: "Entry only" }));
}

describe("add an index future", () => {
  it("Simple-UX: NIFTY1! defaults to the one strategy alert, short on, the near-month band and the index from the ticker", async () => {
    const { onSubmit } = renderDialog();
    await userEvent.click(screen.getByRole("radio", { name: "Index future" }));
    await userEvent.type(screen.getByLabelText("TradingView symbol"), "NIFTY1!");
    expect(screen.getByRole("radio", { name: /Near-month future/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: "NIFTY" })).toHaveAttribute("data-state", "on");
    expect(screen.getByRole("switch", { name: "Short (SELL)" })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: "NIFTY1!", kind: "FUT", underlying: "NIFTY", bandRef: "chart_contract", signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "none", allowLong: true, allowShort: true, rollDaysBeforeExpiry: 0, bandLowerPct: 1, bandUpperPct: 1 }),
    );
  });

  it("refuses to save without a band reference, in plain words (a ticker with no default)", async () => {
    const { onSubmit } = renderDialog();
    await userEvent.click(screen.getByRole("radio", { name: "Index future" }));
    await userEvent.type(screen.getByLabelText("TradingView symbol"), "NIFTYDEC");
    await userEvent.click(screen.getByRole("radio", { name: "NIFTY" }));
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/Choose which price your TradingView chart shows/)).toBeInTheDocument();
  });

  it("shows the contract, lot size and the ₹ at stop per lot and in total; margin marked as an estimate", async () => {
    renderDialog();
    await startFuture();
    await entryOnly();
    const lots = screen.getByLabelText("Lots per trade");
    await userEvent.clear(lots);
    await userEvent.type(lots, "2");
    const panel = await screen.findByRole("region", { name: "What this means in rupees" });
    expect(within(panel).getByText("NIFTY29DEC26FUT")).toBeInTheDocument();
    expect(within(panel).getByText("65 units")).toBeInTheDocument();
    expect(within(panel).getByText("2 lots = 130 units")).toBeInTheDocument();
    // 1% of 25,700 = 257 points × 65 = ₹16,705 per lot; × 2 lots = ₹33,410.
    expect(within(panel).getByText("− ₹33,410.00")).toBeInTheDocument();
    expect(within(panel).getByText(/− ₹16,705.00 per lot · 257 points/)).toBeInTheDocument();
    expect(within(panel).getByText("Margin (estimate)")).toBeInTheDocument();
    expect(within(panel).getByText(/Estimate: 15% of the contract value/)).toBeInTheDocument();
    expect(getFuturesQuote).toHaveBeenCalledWith({ data: { underlying: "NIFTY", rollDays: 0 } });
  });

  it("uses Angel's margin when the core has it; points exits change the ₹ at stop", async () => {
    getFuturesQuote.mockResolvedValue({ ...QUOTE, margin: { perLot: 190_000, asOf: new Date().toISOString(), source: "angel" } });
    renderDialog();
    await startFuture();
    await entryOnly();
    await userEvent.click(screen.getByRole("radio", { name: "Index points" }));
    await userEvent.type(screen.getByLabelText("Stop-loss (points)"), "50");
    await userEvent.type(screen.getByLabelText("Target (points)"), "120");
    const panel = await screen.findByRole("region", { name: "What this means in rupees" });
    expect(within(panel).getByText("Margin needed")).toBeInTheDocument();
    expect(within(panel).getByText("₹1,90,000.00")).toBeInTheDocument();
    expect(within(panel).getByText("− ₹3,250.00")).toBeInTheDocument();
    expect(within(panel).getByText(/Margin from Angel/)).toBeInTheDocument();
  });

  it("asks for an approximate price when there is no live one", async () => {
    getFuturesQuote.mockResolvedValue({ ...QUOTE, ltp: null });
    renderDialog();
    await startFuture();
    await entryOnly();
    const panel = await screen.findByRole("region", { name: "What this means in rupees" });
    expect(within(panel).getByText(/Enter the lots and an approximate price/)).toBeInTheDocument();
    await userEvent.type(within(panel).getByLabelText("Approximate price"), "25700");
    expect(within(panel).getByText("− ₹16,705.00")).toBeInTheDocument();
  });

  it("carry-forward is shown but disabled, with the reason", async () => {
    renderDialog();
    await userEvent.click(screen.getByRole("radio", { name: "Index future" }));
    const nrml = screen.getByRole("radio", { name: "Carry-forward (NRML)" });
    expect(nrml).toBeDisabled();
    expect(nrml).toHaveAccessibleDescription(/Carry-forward comes later/);
  });

  it("spot is off for an index without a spot feed", async () => {
    renderDialog();
    await userEvent.click(screen.getByRole("radio", { name: "Index future" }));
    await userEvent.click(screen.getByRole("radio", { name: "FINNIFTY" }));
    expect(screen.getByRole("radio", { name: /Spot index/ })).toBeDisabled();
  });

  it("saves the full FUT config (MIS, qty 0, lots, bandRef, exits, roll days)", async () => {
    const { onSubmit } = renderDialog();
    await startFuture();
    await entryOnly();
    await userEvent.click(screen.getByRole("radio", { name: /Near-month future/ }));
    const roll = screen.getByLabelText("Move to next month's contract");
    await userEvent.clear(roll);
    await userEvent.type(roll, "3");
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(onSubmit).toHaveBeenCalledWith({
      symbol: "NIFTY1!",
      enabled: true,
      bandLowerPct: 1,
      bandUpperPct: 1,
      product: "MIS",
      qty: 0,
      slPct: 1,
      targetPct: 2,
      kind: "FUT",
      underlying: "NIFTY",
      lots: 1,
      bandRef: "chart_contract",
      exitMode: "pct",
      rollDaysBeforeExpiry: 3,
      allowLong: true,
      allowShort: false,
    });
  });
});

describe("edit an index future", () => {
  const FUT: CoreSymbol = {
    symbol: "NIFTY1!", enabled: false, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
    paperMode: true, paperSlippageTicks: 1, allowLong: true, allowShort: true,
    kind: "FUT", underlying: "NIFTY", lots: 3, exitMode: "points", slPoints: 40, targetPoints: 90, bandRef: "spot", rollDaysBeforeExpiry: 2,
  };

  it("pre-fills every FUT field and keeps the kind (an edit never turns it into equity)", async () => {
    const { onSubmit } = renderDialog(FUT);
    expect(screen.queryByRole("radio", { name: "Shares" })).toBeNull();
    expect(screen.getByLabelText("Lots per trade")).toHaveValue(3);
    expect(screen.getByLabelText("Stop-loss (points)")).toHaveValue(40);
    expect(screen.getByRole("radio", { name: /Spot index/ })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({
      symbol: "NIFTY1!", enabled: false, kind: "FUT", underlying: "NIFTY", lots: 3, exitMode: "points", slPoints: 40, targetPoints: 90, bandRef: "spot", rollDaysBeforeExpiry: 2,
    });
  });

  it("shows the core's error", () => {
    renderDialog(FUT, "Choose which price your TradingView chart shows (band reference). It is required for futures.");
    expect(screen.getByText(/It is required for futures/)).toBeInTheDocument();
  });
});
