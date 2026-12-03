// MCX M8 — adding / editing a commodity future (MCX) in the symbol dialog: the kind, the commodity from the
// core's table, the TradingView ticker saved as "MCX:<ticker>", no spot band, roll days ≥ 1 with the roll
// basis in words, and ₹ hints with the contract's ₹ per point (GOLDM ₹10 per point per lot, not ₹100).

import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import type { CoreFuturesQuote, CoreSymbol } from "@/server/core-data";
import { OVERVIEW } from "./mcx-fixtures";

const getFuturesQuote = vi.fn();
const getMcxOverview = vi.fn();
vi.mock("@/server/core-fns", () => ({
  getFuturesQuote: (...a: unknown[]) => getFuturesQuote(...a),
  getMcxOverview: (...a: unknown[]) => getMcxOverview(...a),
}));


const GOLDM_QUOTE: CoreFuturesQuote = {
  ok: true,
  exchange: "MCX",
  underlying: "GOLDM",
  pointValue: 0.1,
  qtyPerLot: 100,
  pointValuePerLot: 10,
  contract: { tradingsymbol: "GOLDM05JAN27FUT", expiry: "2027-01-05", lotSize: 100, tickSize: 1, label: "MCX:578779" },
  ltp: 130_000,
  spotLtp: null,
  spotSupported: false,
  margin: null,
  fallbackPct: 15,
};

function wrap() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function renderDialog(symbol: CoreSymbol | null = null, existingSymbols: string[] = []) {
  const onSubmit = vi.fn();
  render(<SymbolEditDialog open symbol={symbol} pending={false} error={null} onSubmit={onSubmit} onOpenChange={() => {}} existingSymbols={existingSymbols} />, { wrapper: wrap() });
  return { onSubmit };
}

beforeEach(() => {
  getFuturesQuote.mockReset();
  getMcxOverview.mockReset();
  getMcxOverview.mockResolvedValue(OVERVIEW);
  getFuturesQuote.mockResolvedValue({ ok: false, error: "mcx_not_loaded" });
});

async function startMcx() {
  await userEvent.click(screen.getByRole("radio", { name: "Commodity future (MCX)" }));
  await screen.findByRole("radio", { name: "CRUDEOIL" });
}

describe("add a commodity future (MCX)", () => {
  it("picks the commodity from the core's table, fills the ticker, has no spot band, and saves MCX:<ticker> as a FUT", async () => {
    const { onSubmit } = renderDialog();
    await startMcx();
    await userEvent.click(screen.getByRole("radio", { name: "CRUDEOIL" }));
    expect(screen.getByLabelText("TradingView ticker")).toHaveValue("CRUDEOIL1!");
    expect(screen.getByText(/Saved as MCX:CRUDEOIL1!/)).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /Spot/ })).toBeNull();
    expect(screen.getByText(/1 lot = 100 bbl; a 1-point move is ₹100.00 per lot/)).toBeInTheDocument();
    // Roll days start at 1, worded by settlement (crude: before expiry).
    expect(screen.getByLabelText("Move to next month's contract (trading days)")).toHaveValue(1);
    expect(screen.getByText("New trades move to the next month 1 trading day before this month's contract expires.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: /The chart's contract/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({
      symbol: "MCX:CRUDEOIL1!",
      kind: "FUT",
      underlying: "CRUDEOIL",
      product: "MIS",
      qty: 0,
      lots: 1,
      bandRef: "chart_contract",
      rollDaysBeforeExpiry: 1,
    });
  });

  it("typing the ticker picks the commodity; a delivery commodity rolls before Angel's block", async () => {
    renderDialog();
    await startMcx();
    await userEvent.type(screen.getByLabelText("TradingView ticker"), "mcx:goldm2!");
    expect(screen.getByRole("radio", { name: "GOLDM" })).toBeChecked();
    expect(screen.getByText(/Saved as MCX:GOLDM2!.*The second contract/)).toBeInTheDocument();
    expect(screen.getByText(/before Angel blocks this month's contract \(Angel blocks it 5 trading days before its 3-day delivery period\)/)).toBeInTheDocument();
  });

  it("refuses a bad ticker, a duplicate, roll days of 0 and a missing band, in plain words", async () => {
    const { onSubmit } = renderDialog(null, ["MCX:CRUDEOIL1!"]);
    await startMcx();
    await userEvent.type(screen.getByLabelText("TradingView ticker"), "CRUDEOIL");
    await userEvent.click(screen.getByRole("radio", { name: "CRUDEOIL" }));
    // Clicking the commodity replaced the bad ticker with CRUDEOIL1! — which already exists.
    const roll = screen.getByLabelText("Move to next month's contract (trading days)");
    await userEvent.clear(roll);
    await userEvent.type(roll, "0");
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText("CRUDEOIL1! (MCX) already exists. Use Edit.")).toBeInTheDocument();
    expect(screen.getByText("A whole number from 1 to 20.")).toBeInTheDocument();
    expect(screen.getByText(/Choose which price your TradingView chart shows/)).toBeInTheDocument();
    const t = screen.getByLabelText("TradingView ticker");
    await userEvent.clear(t);
    await userEvent.type(t, "CRUDEOIL");
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(screen.getByText(/Use the chart's ticker: CRUDEOIL1!/)).toBeInTheDocument();
  });

  it("a ticker for another commodity than the one picked is refused", async () => {
    renderDialog();
    await startMcx();
    await userEvent.click(screen.getByRole("radio", { name: "CRUDEOIL" }));
    const t = screen.getByLabelText("TradingView ticker");
    await userEvent.clear(t);
    await userEvent.type(t, "SILVER1!"); // not in this table → the commodity stays CRUDEOIL
    await userEvent.click(screen.getByRole("radio", { name: /The traded contract/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(screen.getByText("The ticker is for SILVER, not CRUDEOIL.")).toBeInTheDocument();
  });
});

describe("₹ hints for a commodity (the contract's ₹ per point)", () => {
  it("MCX loaded: GOLDM 1 lot, the v3 30-point stop = ₹300 (₹10 per point per lot), contract value ₹13 L", async () => {
    getFuturesQuote.mockResolvedValue(GOLDM_QUOTE);
    renderDialog();
    await startMcx();
    await userEvent.click(screen.getByRole("radio", { name: "GOLDM" }));
    await userEvent.click(screen.getByRole("radio", { name: "Long / short / exit" }));
    const panel = await screen.findByRole("region", { name: "What this means in rupees" });
    expect(await within(panel).findByText("GOLDM05JAN27FUT")).toBeInTheDocument();
    expect(within(panel).getByText("100 g")).toBeInTheDocument();
    expect(within(panel).getByText("₹10.00 per lot")).toBeInTheDocument();
    expect(within(panel).getByText("− ₹300.00")).toBeInTheDocument();
    expect(within(panel).getByText(/− ₹300.00 per lot · 30 points/)).toBeInTheDocument();
    expect(within(panel).getByText("₹13,00,000.00")).toBeInTheDocument();
    expect(getFuturesQuote).toHaveBeenCalledWith({ data: { underlying: "GOLDM", rollDays: 1, exchange: "MCX", ticker: "GOLDM1!" } });
  });

  it("MCX not loaded yet: the commodity table's figures; CRUDEOIL's 30-point stop = ₹3,000 per lot without a price", async () => {
    renderDialog();
    await startMcx();
    await userEvent.click(screen.getByRole("radio", { name: "CRUDEOIL" }));
    await userEvent.click(screen.getByRole("radio", { name: "Long / short / exit" }));
    const panel = await screen.findByRole("region", { name: "What this means in rupees" });
    expect(await within(panel).findByText("Chosen once MCX is on")).toBeInTheDocument();
    expect(within(panel).getByText("₹100.00 per lot")).toBeInTheDocument();
    expect(within(panel).getByText("− ₹3,000.00")).toBeInTheDocument();
    await userEvent.type(within(panel).getByLabelText("Approximate price"), "6000");
    expect(within(panel).getByText("₹6,00,000.00")).toBeInTheDocument();
  });
});

describe("edit a commodity future", () => {
  const MCX_SYMBOL: CoreSymbol = {
    symbol: "MCX:CRUDEOIL1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
    paperMode: true, paperSlippageTicks: 1, allowLong: true, allowShort: false, kind: "FUT", underlying: "CRUDEOIL", lots: 2,
    exitMode: "pct", bandRef: "traded", rollDaysBeforeExpiry: 0, signalMode: "v2_entry_only",
  };

  it("shows it as a commodity future, keeps the key, and moves a stored 0 roll to 1", async () => {
    const { onSubmit } = renderDialog(MCX_SYMBOL);
    expect(screen.getByText("Commodity future (MCX)")).toBeInTheDocument();
    await screen.findByRole("radio", { name: "CRUDEOIL" });
    expect(screen.getByRole("radio", { name: "CRUDEOIL" })).toBeChecked();
    expect(screen.getByLabelText("Move to next month's contract (trading days)")).toHaveValue(1);
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ symbol: "MCX:CRUDEOIL1!", kind: "FUT", underlying: "CRUDEOIL", lots: 2, bandRef: "traded", rollDaysBeforeExpiry: 1 });
  });
});
