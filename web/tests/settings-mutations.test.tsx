// Tests for the interactive Settings screen (Batch 5.2).
//
// SettingsView is presentational: it renders the editable global rules form +
// the global-paper and kill-switch toggles, and calls request callbacks. The
// route owns the mutation hooks and the confirm modals for the two dangerous
// toggles (kill-switch OFF = disarm/halt trading; global-paper OFF = go live).

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsView } from "@/components/settings/settings-view";
import { ConfirmModal } from "@/components/confirm-modal";
import type { CoreSettings } from "@/server/core-data";

const SETTINGS: CoreSettings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 5000,
  totalCapital: 1000000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  globalPaperMode: true,
  paperTotalCapital: 500000,
  webhookSecretSet: true,
};

function handlers() {
  return {
    onSaveRules: vi.fn(),
    onToggleGlobalPaper: vi.fn(),
    onToggleKillSwitch: vi.fn(),
  };
}

function renderView(props: Partial<React.ComponentProps<typeof SettingsView>> = {}) {
  const h = handlers();
  render(
    <SettingsView
      settings={SETTINGS}
      savingRules={false}
      rulesError={null}
      togglingPaper={false}
      togglingKill={false}
      {...h}
      {...props}
    />,
  );
  return h;
}

describe("SettingsView — rules form", () => {
  it("pre-fills the editable global rules", () => {
    renderView();
    expect(screen.getByLabelText(/max open positions/i)).toHaveValue(5);
    expect(screen.getByLabelText(/daily max.?loss/i)).toHaveValue(5000);
    expect(screen.getByLabelText(/trading start/i)).toHaveValue("09:15");
    expect(screen.getByLabelText(/trading end/i)).toHaveValue("15:15");
  });

  it("saves edited rules (max-open, daily-loss, window)", async () => {
    const h = renderView();
    const maxOpen = screen.getByLabelText(/max open positions/i);
    await userEvent.clear(maxOpen);
    await userEvent.type(maxOpen, "8");
    await userEvent.click(screen.getByRole("button", { name: /save (rules|settings|changes)/i }));
    expect(h.onSaveRules).toHaveBeenCalledTimes(1);
    expect(h.onSaveRules.mock.calls[0]![0]).toMatchObject({ maxOpenPositions: 8 });
  });

  it("rejects an invalid trading window time client-side", async () => {
    const h = renderView();
    const start = screen.getByLabelText(/trading start/i);
    // A text-cleared time field is empty/invalid → save must be blocked.
    await userEvent.clear(start);
    await userEvent.click(screen.getByRole("button", { name: /save (rules|settings|changes)/i }));
    expect(h.onSaveRules).not.toHaveBeenCalled();
  });

  it("only sends the webhook secret when the operator enters a new one", async () => {
    const h = renderView();
    // Untouched secret field → patch omits webhookSecret (don't overwrite with "").
    await userEvent.click(screen.getByRole("button", { name: /save (rules|settings|changes)/i }));
    expect(h.onSaveRules.mock.calls[0]![0]).not.toHaveProperty("webhookSecret");
  });

  it("includes the new webhook secret when typed", async () => {
    const h = renderView();
    await userEvent.type(screen.getByLabelText(/webhook secret/i), "n3wsecret");
    await userEvent.click(screen.getByRole("button", { name: /save (rules|settings|changes)/i }));
    expect(h.onSaveRules.mock.calls[0]![0]).toMatchObject({ webhookSecret: "n3wsecret" });
  });

  it("surfaces a core rules error", () => {
    renderView({ rulesError: "maxOpenPositions must be a positive integer" });
    expect(screen.getByText(/maxOpenPositions must be a positive integer/i)).toBeInTheDocument();
  });
});

describe("SettingsView — toggles", () => {
  it("renders the global-paper and kill-switch switches reflecting state", () => {
    renderView();
    expect(screen.getByRole("switch", { name: /global paper/i })).toBeChecked();
    expect(screen.getByRole("switch", { name: /kill switch/i })).toBeChecked();
  });

  it("requests a global-paper flip (the route confirms the dangerous direction)", async () => {
    const h = renderView();
    await userEvent.click(screen.getByRole("switch", { name: /global paper/i }));
    // Currently ON → requesting OFF (live everywhere).
    expect(h.onToggleGlobalPaper).toHaveBeenCalledWith(false);
  });

  it("requests a kill-switch flip", async () => {
    const h = renderView();
    await userEvent.click(screen.getByRole("switch", { name: /kill switch/i }));
    // Currently ARMED → requesting disarm.
    expect(h.onToggleKillSwitch).toHaveBeenCalledWith(false);
  });
});

describe("ConfirmModal (reused for dangerous toggles)", () => {
  it("shows the title/message and confirms", async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmModal
        open
        title="Disarm the kill switch?"
        message="Disarming halts all new entries."
        confirmLabel="Disarm"
        destructive
        pending={false}
        onConfirm={onConfirm}
        onOpenChange={() => {}}
      />,
    );
    expect(screen.getByRole("alertdialog", { name: /disarm the kill switch/i })).toBeInTheDocument();
    expect(screen.getByText(/halts all new entries/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /disarm/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
