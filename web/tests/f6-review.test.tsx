// F6 review fixes: Add never overwrites, errors mapped on the message, the margin hint when the
// estimate is disabled, the positions banner (act by hand vs a brief re-arm, worded per lane).

import type { ReactNode } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import { PositionsView } from "@/components/positions/positions-view";
import { futuresHints } from "@/lib/futures";
import { REASON_LABELS } from "@/lib/trader-labels";
import type { CoreActivePosition } from "@/server/core-data";

const getFuturesQuote = vi.fn();
vi.mock("@/server/core-fns", () => ({ getFuturesQuote: (...a: unknown[]) => getFuturesQuote(...a) }));
// The route module (errorMessage) imports hooks; they are not called here.
vi.mock("@/lib/queries", () => ({ useSymbols: vi.fn(), useFuturesQuote: (u: string, r: number) => useFuturesQuoteMock(u, r) }));
const useFuturesQuoteMock = vi.fn();
vi.mock("@/lib/mutations", () => ({}));

import { errorMessage } from "@/routes/_authed/symbols";

function wrap() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe("Add never overwrites", () => {
  it("refuses a name that is already configured (any case)", async () => {
    const onSubmit = vi.fn();
    render(<SymbolEditDialog open symbol={null} existingSymbols={["INFY"]} pending={false} error={null} onSubmit={onSubmit} onOpenChange={() => {}} />, { wrapper: wrap() });
    await userEvent.type(screen.getByLabelText("TradingView symbol"), "infy");
    await userEvent.type(screen.getByLabelText("Quantity (shares)"), "50");
    await userEvent.click(screen.getByRole("button", { name: "Add symbol" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText("INFY already exists. Use Edit.")).toBeInTheDocument();
  });

  it("maps core errors on the message (what crosses the server-fn boundary)", () => {
    expect(errorMessage(new Error("symbol_exists"), "x", "edit", "INFY")).toBe("INFY already exists. Use Edit.");
    expect(errorMessage(new Error("open_position"), "x")).toBe("Open position exists — close it first.");
    expect(errorMessage(new Error("allowShort requires product MIS (shorts are intraday only)"), "x", "edit")).toMatch(/Turn Short off first/);
    expect(errorMessage(new Error("bandRef is required for futures: traded, chart_contract or spot"), "x")).toMatch(/band reference/);
    expect(errorMessage({}, "fallback")).toBe("fallback");
  });
});

describe("margin hint with the estimate disabled", () => {
  it("no Angel figure and fallback null → no margin figure, not a 15% estimate", () => {
    const h = futuresHints({ lotSize: 65, lots: 1, price: 25_000, exitMode: "pct", slPct: 1, targetPct: 2, slPoints: 0, targetPoints: 0, marginPerLot: null, fallbackPct: null })!;
    expect(h.margin).toBeNull();
    expect(h.marginIsEstimate).toBe(false);
    expect(futuresHints({ lotSize: 65, lots: 1, price: 25_000, exitMode: "pct", slPct: 1, targetPct: 2, slPoints: 0, targetPoints: 0, marginPerLot: null, fallbackPct: undefined })!.marginIsEstimate).toBe(true);
  });
});

describe("labels", () => {
  it("covers the inbox outcomes", () => {
    for (const r of ["placed", "entry_failed", "place_failed", "reservation_missing", "entry_unresolved", "settings_missing"]) expect(REASON_LABELS[r], r).toBeDefined();
  });
});

const NOW = Date.parse("2026-12-01T05:00:00Z");
const pos = (over: Partial<CoreActivePosition>): CoreActivePosition => ({
  symbol: "NIFTY1!", qty: 65, entryPrice: 25_000, slPrice: 24_750, targetPrice: 25_500, product: "MIS", openedAt: "2026-12-01T04:00:00Z", side: "LONG",
  id: 1, status: "open", mode: "live", kind: "FUT", underlying: "NIFTY", contract: "NIFTY29DEC26FUT", expiry: null, lotSize: 65, lots: 1,
  capitalCharge: 190_000, riskAtStop: 16_250, ltp: null, pnlPoints: null, pnlRupees: null,
  protection: { state: "stop_working", reason: "stop_working", stopReprices: 0, gapFlattens: 0, since: null },
  ...over,
});

describe("positions banner", () => {
  it("a stop being put back for a few seconds is a soft note, not 'needs you'", () => {
    render(<PositionsView nowMs={NOW} closed={[]} active={[pos({ protection: { state: "unprotected", reason: "no_working_stop", stopReprices: 0, gapFlattens: 0, since: "2026-12-01T04:59:50Z" } })]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(screen.getByRole("status")).getByText("Putting a stop back")).toBeInTheDocument();
    expect(screen.getAllByText("Putting the stop back").length).toBeGreaterThan(0);
  });

  it("no stop for over 30 s → needs you, LIVE wording sends the trader to the Angel app", () => {
    render(<PositionsView nowMs={NOW} closed={[]} active={[pos({ protection: { state: "unprotected", reason: "no_working_stop", stopReprices: 0, gapFlattens: 0, since: "2026-12-01T04:59:00Z" } })]} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("1 position needs you");
    expect(alert).toHaveTextContent(/LIVE: No stop working/);
    expect(alert).toHaveTextContent(/Angel app/);
  });

  it("a PAPER row with no stop and no since is timed from its open time (amber, then urgent past 30 s)", () => {
    const unprotected = { state: "unprotected" as const, reason: "no_working_stop", stopReprices: 0, gapFlattens: 0, since: null };
    const fresh = render(<PositionsView nowMs={NOW} closed={[]} active={[pos({ mode: "paper", openedAt: "2026-12-01T04:59:50Z", protection: unprotected })]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(screen.getByRole("status")).getByText("Putting a stop back")).toBeInTheDocument();
    fresh.unmount();
    render(<PositionsView nowMs={NOW} closed={[]} active={[pos({ mode: "paper", openedAt: "2026-12-01T04:58:00Z", protection: unprotected })]} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/paper: No stop working/);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/Angel app/);
  });

  it("no stop with no usable since AND no usable open time → needs you at once (fails loud)", () => {
    for (const since of [null, undefined, "not-a-date"]) {
      const { unmount } = render(
        <PositionsView nowMs={NOW} closed={[]} active={[pos({ openedAt: "bad", protection: { state: "unprotected", reason: "no_working_stop", stopReprices: 0, gapFlattens: 0, since } })]} />,
      );
      expect(screen.getByRole("alert")).toHaveTextContent("1 position needs you");
      expect(screen.queryByText("Putting a stop back")).toBeNull();
      unmount();
    }
  });

  it("a PAPER act-by-hand row never says to use the Angel app", () => {
    render(<PositionsView nowMs={NOW} closed={[]} active={[pos({ mode: "paper", protection: { state: "act_by_hand", reason: "stop_gap_flatten_exhausted", stopReprices: 3, gapFlattens: 3, since: null } })]} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/paper: Act by hand/);
    expect(alert).toHaveTextContent(/Paper trade: no real money at risk/);
    expect(alert).not.toHaveTextContent(/Angel app/);
  });
});
