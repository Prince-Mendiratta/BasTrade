// Wave 2 F6 — the Futures settings page and the day-end times card.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FuturesSettingsView, friendlyFuturesError } from "@/components/futures/futures-settings-view";
import { DayEndCard, friendlyEodError } from "@/components/settings/day-end-card";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

function renderView(props: Partial<React.ComponentProps<typeof FuturesSettingsView>> = {}) {
  const onSave = vi.fn();
  render(<FuturesSettingsView settings={{}} futMarginBudget={null} maxDailyLoss={5_000} saving={false} error={null} onSave={onSave} {...props} />);
  return { onSave };
}

describe("FuturesSettingsView", () => {
  it("nothing set → Futures are OFF, listing what is missing; required fields say Not set", () => {
    renderView();
    const status = screen.getByRole("status");
    expect(within(status).getByText("Futures are OFF until these are set")).toBeInTheDocument();
    for (const t of ["Leverage cap", "Max ₹ risk per trade", "Last futures entry", "Expiry-day cut-off", "Today's futures margin budget (Setup)"]) {
      expect(within(status).getByText(t)).toBeInTheDocument();
    }
    expect(screen.getAllByText("Not set")).toHaveLength(4);
  });

  it("shows each field's range and what it does", () => {
    renderView();
    expect(screen.getByLabelText("Leverage cap")).toHaveAccessibleDescription(/exposure.*Allowed: more than 0, up to 20 ×/);
    expect(screen.getByLabelText("Stop-loss limit gap")).toHaveAccessibleDescription(/Allowed: more than 0, under 2 %/);
  });

  it("saves only what changed; an out-of-range value is refused before the core", async () => {
    const { onSave } = renderView({ settings: { futExpiryCutoff: "13:00" } });
    await userEvent.type(screen.getByLabelText("Leverage cap"), "25");
    await userEvent.click(screen.getByRole("button", { name: "Save futures settings" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("Allowed: more than 0, up to 20 ×")).toBeInTheDocument();
    const lev = screen.getByLabelText("Leverage cap");
    await userEvent.clear(lev);
    await userEvent.type(lev, "3");
    await userEvent.type(screen.getByLabelText("Max ₹ risk per trade"), "20000");
    await userEvent.click(screen.getByRole("button", { name: "Save futures settings" }));
    expect(onSave).toHaveBeenCalledWith({ futLeverageCap: 3, maxRiskPerTrade: 20_000 });
  });

  it("clearing a stored value sends null", async () => {
    const { onSave } = renderView({ settings: { futEntryLimitBufferPct: 0.3 } });
    await userEvent.clear(screen.getByLabelText("Entry price buffer"));
    await userEvent.click(screen.getByRole("button", { name: "Save futures settings" }));
    expect(onSave).toHaveBeenCalledWith({ futEntryLimitBufferPct: null });
  });

  it("everything set → Futures are ON", () => {
    renderView({
      settings: { futLeverageCap: 3, maxRiskPerTrade: 20_000, futLastEntry: "14:45", futExpiryCutoff: "13:00" },
      futMarginBudget: 500_000,
    });
    expect(within(screen.getByRole("status")).getByText("Futures are ON")).toBeInTheDocument();
  });

  it("words the core's errors", () => {
    expect(friendlyFuturesError("futLeverageCap must be a number > 0 and ≤ 20")).toBe("Leverage cap: must be a number > 0 and ≤ 20");
    expect(friendlyFuturesError("futLastEntry (15:12) must not be after futSquareOffTime (15:10)")).toMatch(/at or before the futures square-off/);
  });
});

describe("DayEndCard", () => {
  function renderCard(futLastEntry?: string) {
    const onSave = vi.fn();
    render(
      <DayEndCard
        times={{ lastEntryTime: "14:55", squareOffTime: "15:00", futSquareOffTime: "15:10" }}
        {...(futLastEntry ? { futLastEntry } : {})}
        saving={false}
        error={null}
        onSave={onSave}
      />,
    );
    return { onSave };
  }

  async function setTime(label: string, v: string) {
    const el = screen.getByLabelText(label);
    await userEvent.clear(el);
    await userEvent.type(el, v);
  }

  it("explains Angel's cut-offs and the caps", () => {
    renderCard();
    expect(screen.getByText(/shares at 15:10/)).toBeInTheDocument();
    expect(screen.getByText(/from 15:15 to 15:20/)).toBeInTheDocument();
    expect(screen.getByLabelText("Equity square-off")).toHaveAccessibleDescription(/Latest 15:08/);
    expect(screen.getByLabelText("Futures square-off")).toHaveAccessibleDescription(/Latest 15:13/);
  });

  it("refuses 15:09 / 15:14 with the reason; saves values within the caps", async () => {
    const { onSave } = renderCard();
    await setTime("Equity square-off", "15:09");
    await setTime("Futures square-off", "15:14");
    await userEvent.click(screen.getByRole("button", { name: "Save day-end times" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/15:08 or earlier — Angel squares off intraday equity at 15:10/)).toBeInTheDocument();
    expect(screen.getByText(/15:13 or earlier — Angel refuses orders from 15:15/)).toBeInTheDocument();
    await setTime("Equity square-off", "15:08");
    await setTime("Futures square-off", "15:13");
    await userEvent.click(screen.getByRole("button", { name: "Save day-end times" }));
    expect(onSave).toHaveBeenCalledWith({ lastEntryTime: "14:55", squareOffTime: "15:08", futSquareOffTime: "15:13" });
  });

  it("the futures square-off may not be before the last futures entry", async () => {
    const { onSave } = renderCard("15:12");
    await userEvent.click(screen.getByRole("button", { name: "Save day-end times" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/at or after the last futures entry \(15:12\)/)).toBeInTheDocument();
  });

  it("words the core's cap errors", () => {
    expect(friendlyEodError("squareOffTime must be on/before 15:08 (the 15:10 deadline minus the 60 s square-off margin; got 15:09)")).toMatch(/15:08 or earlier/);
    expect(friendlyEodError("futSquareOffTime must be before 15:15 (SmartAPI refuses orders 15:15–15:20; Angel squares F&O at 15:20) (got 15:16)")).toMatch(/15:13 or earlier/);
  });
});
