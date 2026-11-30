import { SYMBOL_V2 } from "@/test/fixtures";
// Tests for the interactive Symbols table (Batch 5): per-row enable/disable,
// edit (qty / SL% / target% / band%), and the promote-to-live / switch-to-paper
// action. The table is presentational — it takes the symbols + action callbacks
// — so it renders synchronously with no network. The route wires the callbacks
// to the mutation hooks + dialog state.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import type { CoreSymbol } from "@/server/core-data";

// The dialog's futures panel reads a query (server fn); equity never calls it.
vi.mock("@/server/core-fns", () => ({}));

const SYMBOLS: CoreSymbol[] = [
  { ...SYMBOL_V2,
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
  },
  { ...SYMBOL_V2,
    symbol: "INFY",
    enabled: false,
    product: "CNC",
    qty: 5,
    slPct: 1.5,
    targetPct: 3,
    bandLowerPct: 4,
    bandUpperPct: 6,
    paperMode: false,
    paperSlippageTicks: 2,
    allowLong: true,
    allowShort: false,
  },
];

function noopHandlers() {
  return { onToggleEnabled: vi.fn(), onEdit: vi.fn(), onChangeMode: vi.fn() };
}

describe("SymbolsTable (interactive)", () => {
  it("still renders each symbol's config row", () => {
    render(<SymbolsTable symbols={SYMBOLS} {...noopHandlers()} />);
    const table = screen.getByRole("table", { name: /symbol/i });
    const rel = within(table).getByText("RELIANCE").closest("tr")!;
    expect(within(rel).getByText("MIS")).toBeInTheDocument();
    expect(within(rel).getByText("10")).toBeInTheDocument();
  });

  it("toggles a symbol on/off via the row action", async () => {
    const h = noopHandlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    const rel = screen.getByText("RELIANCE").closest("tr")!;
    // RELIANCE is enabled → its toggle reads "Disable" and flips to false.
    await userEvent.click(within(rel).getByRole("button", { name: /disable/i }));
    expect(h.onToggleEnabled).toHaveBeenCalledWith("RELIANCE", false);

    const infy = screen.getByText("INFY").closest("tr")!;
    await userEvent.click(within(infy).getByRole("button", { name: /enable/i }));
    expect(h.onToggleEnabled).toHaveBeenCalledWith("INFY", true);
  });

  it("opens the edit flow for a row", async () => {
    const h = noopHandlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    const rel = screen.getByText("RELIANCE").closest("tr")!;
    await userEvent.click(within(rel).getByRole("button", { name: /edit/i }));
    expect(h.onEdit).toHaveBeenCalledWith(SYMBOLS[0]);
  });

  it("a PAPER row offers Promote to Live → requests a live flip", async () => {
    const h = noopHandlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    const rel = screen.getByText("RELIANCE").closest("tr")!; // paperMode true
    await userEvent.click(within(rel).getByRole("button", { name: /promote to live/i }));
    expect(h.onChangeMode).toHaveBeenCalledWith("RELIANCE", "live");
  });

  it("a LIVE row offers Switch to Paper → requests a paper flip", async () => {
    const h = noopHandlers();
    render(<SymbolsTable symbols={SYMBOLS} {...h} />);
    const infy = screen.getByText("INFY").closest("tr")!; // paperMode false
    await userEvent.click(within(infy).getByRole("button", { name: /switch to paper/i }));
    expect(h.onChangeMode).toHaveBeenCalledWith("INFY", "paper");
  });

  it("shows an empty state when the universe is empty", () => {
    render(<SymbolsTable symbols={[]} {...noopHandlers()} />);
    expect(screen.getByText(/no symbols/i)).toBeInTheDocument();
  });
});

describe("SymbolEditDialog", () => {
  function renderEdit(props: Partial<React.ComponentProps<typeof SymbolEditDialog>> = {}) {
    const onSubmit = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <SymbolEditDialog
        open
        symbol={SYMBOLS[0]!}
        pending={false}
        error={null}
        onSubmit={onSubmit}
        onOpenChange={onOpenChange}
        {...props}
      />,
    );
    return { onSubmit, onOpenChange };
  }

  it("pre-fills the form from the symbol's current config", () => {
    renderEdit();
    expect(screen.getByLabelText(/quantity|qty/i)).toHaveValue(10);
    expect(screen.getByLabelText(/stop[- ]?loss|sl/i)).toHaveValue(1);
    expect(screen.getByLabelText(/target/i)).toHaveValue(2);
  });

  it("submits the edited config (qty / SL% / target% / band%)", async () => {
    const { onSubmit } = renderEdit();
    const qty = screen.getByLabelText(/quantity|qty/i);
    await userEvent.clear(qty);
    await userEvent.type(qty, "25");
    await userEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ symbol: "RELIANCE", qty: 25 });
  });

  it("rejects a non-positive quantity client-side (no submit)", async () => {
    const { onSubmit } = renderEdit();
    const qty = screen.getByLabelText(/quantity|qty/i);
    await userEvent.clear(qty);
    await userEvent.type(qty, "0");
    await userEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/positive|must be/i)).toBeInTheDocument();
  });

  it("surfaces a core validation error", () => {
    renderEdit({ error: "qty must be a positive integer" });
    expect(screen.getByText(/qty must be a positive integer/i)).toBeInTheDocument();
  });
});
