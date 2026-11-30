// v2 Batch D — the Symbols route wires the Long / Short switches to the sides
// mutation. A paper symbol changes straight away; turning shorts ON for a LIVE
// symbol (real money) asks first. A core rejection is shown to the trader.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CoreSymbol } from "@/server/core-data";
import { CoreClientError } from "@/lib/core-client-error";

const useSymbols = vi.fn();
const sidesMutate = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("@/lib/queries", () => ({ useSymbols: () => useSymbols() }));
vi.mock("@/lib/mutations", () => {
  const idle = () => ({ mutate: vi.fn(), isPending: false, variables: undefined });
  return {
    useToggleSymbolEnabled: idle,
    useSaveSymbol: idle,
    useChangeSymbolMode: idle,
    useChangeSymbolSides: () => ({ mutate: sidesMutate, isPending: false, variables: undefined }),
  };
});
vi.mock("sonner", () => ({ toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) } }));

import { Route } from "@/routes/_authed/symbols";

const SymbolsPage = Route.options.component as () => ReactNode;

function sym(over: Partial<CoreSymbol>): CoreSymbol {
  return {
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 10,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 5,
    bandUpperPct: 5,
    paperMode: true,
    paperSlippageTicks: 1,
    allowLong: true,
    allowShort: false,
    kind: "EQ",
    exitMode: "pct",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useSymbols.mockReturnValue({
    data: [sym({}), sym({ symbol: "SBIN", paperMode: false })],
    isError: false,
  });
});

describe("Symbols route — Long / Short", () => {
  it("a paper symbol's short switch saves straight away and confirms with a toast", async () => {
    sidesMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("switch", { name: /allow short.*RELIANCE/i }));
    expect(sidesMutate).toHaveBeenCalledWith(
      { symbol: "RELIANCE", allowShort: true },
      expect.anything(),
    );
    expect(toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/RELIANCE.*short/i));
  });

  it("turning shorts on for a LIVE symbol asks first, then saves on confirm", async () => {
    sidesMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("switch", { name: /allow short.*SBIN/i }));
    expect(sidesMutate).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/real money/i);
    expect(dialog).toHaveTextContent(/SELL/);
    await userEvent.click(screen.getByRole("button", { name: /allow shorts/i }));
    expect(sidesMutate).toHaveBeenCalledWith({ symbol: "SBIN", allowShort: true }, expect.anything());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });

  it("cancelling the live confirm changes nothing", async () => {
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("switch", { name: /allow short.*SBIN/i }));
    await userEvent.click(await screen.findByRole("button", { name: /cancel/i }));
    expect(sidesMutate).not.toHaveBeenCalled();
  });

  it("turning shorts OFF on a live symbol needs no confirm", async () => {
    useSymbols.mockReturnValue({
      data: [sym({ symbol: "SBIN", paperMode: false, allowShort: true })],
      isError: false,
    });
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("switch", { name: /allow short.*SBIN/i }));
    expect(sidesMutate).toHaveBeenCalledWith({ symbol: "SBIN", allowShort: false }, expect.anything());
  });

  it("shows the core's reason when it refuses", async () => {
    sidesMutate.mockImplementation((_vars, opts) =>
      opts?.onError?.(
        new CoreClientError("allowShort requires product MIS (shorts are intraday only)", 400, { ok: false, error: "allowShort requires product MIS (shorts are intraday only)" }),
      ),
    );
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("switch", { name: /allow short.*RELIANCE/i }));
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/intraday/i));
  });
});
