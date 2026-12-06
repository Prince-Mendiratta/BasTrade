// Trading rules v3 — the dashboard side (written before the code):
//   • the symbol dialog: a signal-mode choice; v3 shows the broker stop in points (default 30) and the
//     target (none by default, or points) instead of the % exits, and saves them;
//   • the trader labels name every new SKIP reason, HOLD and P1 kind, and the new exit reasons.

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import { ALERT_LABELS, REASON_LABELS, describeReason } from "@/lib/trader-labels";
import type { CoreSymbol } from "@/server/core-data";
import { SYMBOL_V2 } from "@/test/fixtures";

vi.mock("@/server/core-fns", () => ({}));

const RELIANCE: CoreSymbol = {
  ...SYMBOL_V2,
  symbol: "RELIANCE",
  enabled: true,
  product: "MIS",
  qty: 10,
  slPct: 1,
  targetPct: 2,
  bandLowerPct: 1,
  bandUpperPct: 1,
  paperMode: true,
  paperSlippageTicks: 1,
  allowLong: true,
  allowShort: true,
};

function renderDialog(symbol: CoreSymbol) {
  const onSubmit = vi.fn();
  render(<SymbolEditDialog open symbol={symbol} pending={false} error={null} onSubmit={onSubmit} onOpenChange={() => {}} />);
  return { onSubmit };
}

describe("symbol dialog — v3 signals", () => {
  it("switching to v3 shows a 30-point stop and no target, and saves them", async () => {
    const { onSubmit } = renderDialog(RELIANCE);
    await userEvent.click(screen.getByRole("radio", { name: /Long \/ short \/ exit/i }));
    const stop = screen.getByLabelText("Safety-net stop (points)") as HTMLInputElement;
    expect(stop.value).toBe("30");
    expect(screen.queryByLabelText("Stop-loss %")).toBeNull();
    expect(screen.getByRole("radio", { name: "No target" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ signalMode: "v3_long_short_exit", slPoints: 30, targetMode: "none" }));
  });

  it("a target in points needs a positive number", async () => {
    const { onSubmit } = renderDialog({ ...RELIANCE, signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "none" });
    expect((screen.getByLabelText("Safety-net stop (points)") as HTMLInputElement).value).toBe("25");
    await userEvent.click(screen.getByRole("radio", { name: "Target in points" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText("Target (points)"), "60");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ signalMode: "v3_long_short_exit", slPoints: 25, targetMode: "fixed", targetPoints: 60 }));
  });

  it("review MED-2: an equity v3 stop shows its ₹ (points × shares) and, with a price, its %; above 3% it warns", async () => {
    renderDialog({ ...RELIANCE, signalMode: "v3_long_short_exit", slPoints: 30 }); // 10 shares
    expect(screen.getByText("Loss at the stop: ₹300.00 (30 points × 10 shares)")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Reference price (₹)"), "2500");
    expect(screen.getByText("= 1.2% of ₹2,500.00")).toBeInTheDocument();
    expect(screen.queryByText(/Wide stop/)).toBeNull();
    await userEvent.clear(screen.getByLabelText("Reference price (₹)"));
    await userEvent.type(screen.getByLabelText("Reference price (₹)"), "500");
    expect(screen.getByText("= 6.0% of ₹500.00")).toBeInTheDocument();
    expect(screen.getByText(/Wide stop/)).toBeInTheDocument();
  });

  it("a v2 symbol saves exactly as before (no v3 fields)", async () => {
    const { onSubmit } = renderDialog(RELIANCE);
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const cfg = onSubmit.mock.calls[0]![0] as Record<string, unknown>;
    expect(cfg.signalMode).toBeUndefined();
    expect(cfg.slPoints).toBeUndefined();
    expect(cfg.targetMode).toBeUndefined();
  });

  it("switching a v3 symbol back to v2 says so explicitly", async () => {
    const { onSubmit } = renderDialog({ ...RELIANCE, signalMode: "v3_long_short_exit" });
    await userEvent.click(screen.getByRole("radio", { name: /Entry only/i }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ signalMode: "v2_entry_only" }));
  });
});

describe("trader labels — v3", () => {
  it("every new SKIP / HOLD reason has a label", () => {
    for (const r of [
      "delayed_data_alert", "exit_not_enabled", "exit_no_position", "exit_strategy_mismatch", "exit_older_than_position",
      "position_pending", "reverse_close_failed", "exit_close_failed", "reverse_closing", "exit_broker_flat", "bar_time_invalid", "entry_cancelled",
    ]) expect(REASON_LABELS[r], r).toBeDefined();
  });

  it("every new P1 kind has a label; a failed reversal close is urgent", () => {
    for (const k of ["reverse_close_failed", "exit_close_failed", "delayed_data_alert", "exit_position_pending", "exit_broker_flat", "delayed_data_exit"]) expect(ALERT_LABELS[k], k).toBeDefined();
    expect(describeReason("alert:P1:reverse_close_failed")).toMatchObject({ level: "P1", tone: "urgent" });
  });
});
