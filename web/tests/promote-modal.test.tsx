// Tests for the Promote-to-Live / Switch-to-Paper confirm modal.
//
// This is the most sensitive control in the dashboard: confirming "Promote to
// LIVE" routes the symbol's NEXT entry signal to the real broker account. The
// modal MUST carry the cross-lane day-lockout note (preserved verbatim from the
// current vanilla dashboard / src/dashboard/app.js): a stop-loss lockout from
// earlier today applies across BOTH modes for the rest of today.
//
// The modal is presentational: it takes the symbol, the target mode, a confirm
// callback, an optional error string (e.g. the core's open-position block), and
// open/onOpenChange. No network here.

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ModeChangeModal } from "@/components/symbols/mode-change-modal";

function renderModal(props: Partial<React.ComponentProps<typeof ModeChangeModal>> = {}) {
  const onConfirm = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <ModeChangeModal
      open
      symbol="RELIANCE"
      targetMode="live"
      pending={false}
      error={null}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
      {...props}
    />,
  );
  return { onConfirm, onOpenChange };
}

describe("ModeChangeModal — Promote to LIVE", () => {
  it("titles the dialog 'Promote to LIVE'", () => {
    renderModal({ targetMode: "live" });
    expect(screen.getByRole("alertdialog", { name: /promote to live/i })).toBeInTheDocument();
  });

  it("warns the next entry signal routes to the REAL broker account", () => {
    renderModal({ targetMode: "live" });
    expect(screen.getByText(/real broker account/i)).toBeInTheDocument();
    expect(screen.getByText(/RELIANCE/)).toBeInTheDocument();
  });

  it("CARRIES the cross-lane day-lockout note (both modes, rest of today)", () => {
    renderModal({ targetMode: "live" });
    // The exact behavioural promise from the current UX — must be preserved.
    expect(
      screen.getByText(
        /stop-loss lockouts for this symbol from earlier today continue to apply across both modes for the rest of today/i,
      ),
    ).toBeInTheDocument();
  });

  it("calls onConfirm when the confirm button is clicked", async () => {
    const { onConfirm } = renderModal({ targetMode: "live" });
    await userEvent.click(screen.getByRole("button", { name: /promote to live|confirm/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("surfaces a core error (e.g. open-position block) without closing", () => {
    renderModal({ targetMode: "live", error: "Open position exists — close it first." });
    expect(screen.getByText(/open position exists/i)).toBeInTheDocument();
  });

  it("disables the confirm button while the mutation is pending", () => {
    renderModal({ targetMode: "live", pending: true });
    expect(screen.getByRole("button", { name: /promote to live|confirm/i })).toBeDisabled();
  });
});

describe("ModeChangeModal — Switch to PAPER", () => {
  it("titles the dialog 'Switch to PAPER' and notes the next entry is simulated", () => {
    renderModal({ targetMode: "paper" });
    expect(screen.getByRole("alertdialog", { name: /switch to paper/i })).toBeInTheDocument();
    expect(screen.getByText(/simulated/i)).toBeInTheDocument();
  });

  it("STILL carries the cross-lane lockout note in the paper direction", () => {
    renderModal({ targetMode: "paper" });
    expect(
      screen.getByText(/apply across both modes for the rest of today/i),
    ).toBeInTheDocument();
  });

  it("renders in dark theme", () => {
    document.documentElement.classList.add("dark");
    renderModal({ targetMode: "paper" });
    expect(screen.getByText(/simulated/i)).toBeInTheDocument();
    document.documentElement.classList.remove("dark");
  });
});
