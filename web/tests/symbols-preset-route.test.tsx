// Simple-UX — Symbols: the one-click "Add NIFTY futures" preset (paper, the one strategy alert, long +
// short, a 100-point safety stop), shown only while NIFTY1! is not configured.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CoreSymbol } from "@/server/core-data";
import { NIFTY_FUTURES_PRESET } from "@/lib/symbol-presets";

const useSymbols = vi.fn();
const saveMutate = vi.fn();

vi.mock("@/lib/queries", () => ({ useSymbols: () => useSymbols() }));
vi.mock("@/lib/mutations", () => {
  const idle = () => ({ mutate: vi.fn(), isPending: false, variables: undefined });
  return {
    useToggleSymbolEnabled: idle,
    useSaveSymbol: () => ({ mutate: saveMutate, isPending: false, variables: undefined }),
    useChangeSymbolMode: idle,
    useChangeSymbolSides: idle,
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route } from "@/routes/_authed/symbols";

const SymbolsPage = Route.options.component as () => ReactNode;

const RELIANCE: CoreSymbol = {
  symbol: "RELIANCE", enabled: true, product: "MIS", qty: 10, slPct: 1, targetPct: 2, bandLowerPct: 5, bandUpperPct: 5,
  paperMode: true, paperSlippageTicks: 1, allowLong: true, allowShort: false, kind: "EQ", exitMode: "pct",
};

beforeEach(() => vi.clearAllMocks());

describe("Add NIFTY futures", () => {
  it("one click saves the preset as a new symbol", async () => {
    useSymbols.mockReturnValue({ data: [RELIANCE], isError: false });
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("button", { name: "Add NIFTY futures" }));
    expect(saveMutate).toHaveBeenCalledWith(NIFTY_FUTURES_PRESET, expect.anything());
  });

  it("is gone once NIFTY1! exists", () => {
    useSymbols.mockReturnValue({ data: [RELIANCE, { ...RELIANCE, symbol: "NIFTY1!", kind: "FUT" }], isError: false });
    render(<SymbolsPage />);
    expect(screen.queryByRole("button", { name: "Add NIFTY futures" })).toBeNull();
  });
});
