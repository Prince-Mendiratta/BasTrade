// MCX M8 — Settings → MCX: the switch, what keeps MCX off, the entry window with the resolved clock times
// for today and the next US-DST date, the expiry rule, and saving only changed, in-bounds values.

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { McxSettingsCard } from "@/components/settings/mcx-settings-card";
import type { CoreFuturesSettings, CoreMcxDay, CoreMcxOverview } from "@/server/core-data";
import { OVERVIEW, WINTER_DAY } from "./mcx-fixtures";

const SUMMER_DAY: CoreMcxDay = {
  ...WINTER_DAY,
  date: "2027-03-15",
  sessions: [{ open: "09:00", close: "23:30" }],
  close: "23:30",
  regime: "us_summer",
  closeVerified: false,
  devolvement: "assumed",
  brokerCutoff: "22:45",
  squareOffAt: "22:05",
  entryStart: "09:15",
  lastEntry: "21:35",
  dayLastEntry: "21:35",
  hardLastEntry: "22:12",
  covered: false,
};

const OV: CoreMcxOverview = { ...OVERVIEW, today: WINTER_DAY, nextSwitch: { date: "2027-03-15", close: "23:30", regime: "us_summer", verified: false, day: SUMMER_DAY } };

function renderCard(settings: CoreFuturesSettings = {}, overview: CoreMcxOverview | null = OV) {
  const onSave = vi.fn();
  const onToggleEnabled = vi.fn();
  render(
    <McxSettingsCard settings={settings} overview={overview} maxDailyLoss={5000} saving={false} toggling={false} error={null} onSave={onSave} onToggleEnabled={onToggleEnabled} />,
  );
  return { onSave, onToggleEnabled };
}

const timesTable = () => screen.getByRole("table", { name: "MCX clock times" });
const row = (label: string) => within(timesTable()).getByText(label).closest("tr")!;

describe("Settings → MCX", () => {
  it("off by default, with what keeps MCX from trading; the switch asks the page", async () => {
    const { onToggleEnabled } = renderCard();
    expect(screen.getByText("OFF")).toBeInTheDocument();
    expect(screen.getByText("MCX does not trade until these are set")).toBeInTheDocument();
    expect(screen.getByText("The MCX switch is off.")).toBeInTheDocument();
    expect(screen.getByText("MCX margin budget (₹) is not set.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch"));
    expect(onToggleEnabled).toHaveBeenCalledWith(true);
  });

  it("today and the next US-DST date: open, new trades, our and Angel's square-off", () => {
    renderCard();
    expect(within(timesTable()).getByText("Today, Wed 9 Dec 2026")).toBeInTheDocument();
    expect(within(timesTable()).getByText(/From Mon 15 Mar 2027 \(US clocks change\)/)).toBeInTheDocument();
    expect(within(row("MCX open")).getByText("09:00–23:55")).toBeInTheDocument();
    expect(within(row("MCX open")).getByText("09:00–23:30")).toBeInTheDocument();
    expect(within(row("New trades")).getByText("09:15–22:30")).toBeInTheDocument();
    // 15 Mar 2027: MCX's calendar is not confirmed yet → no MCX entry that day (the engine's rule).
    expect(within(row("New trades")).getByText("None (calendar not confirmed)")).toBeInTheDocument();
    expect(within(row("Our square-off")).getByText("23:00")).toBeInTheDocument();
    expect(within(row("Our square-off")).getByText("22:05")).toBeInTheDocument();
    expect(within(row("Angel's square-off")).getByText("23:40")).toBeInTheDocument();
    expect(within(row("Angel's square-off")).getByText("22:45")).toBeInTheDocument();
    expect(screen.getByText(/assumes Angel's earlier square-off/)).toBeInTheDocument();
    expect(screen.getByText(/No new MCX trade in a contract on its expiry day/)).toBeInTheDocument();
  });

  it("the window follows what is typed, capped by the day", async () => {
    renderCard();
    const first = screen.getByLabelText("First MCX entry");
    await userEvent.type(first, "10:00");
    expect(within(row("New trades")).getByText("10:00–22:30")).toBeInTheDocument();
    const last = screen.getByLabelText("Last MCX entry");
    await userEvent.type(last, "23:00");
    expect(within(row("New trades")).getByText("10:00–22:30")).toBeInTheDocument();
    expect(screen.getByText(/Your last entry is later than this day allows: new trades stop at 22:30/)).toBeInTheDocument();
  });

  it("saves only changed values; refuses out-of-bounds values and a last entry before the first", async () => {
    const { onSave } = renderCard({ mcxEntryStart: "09:15" });
    const first = screen.getByLabelText("First MCX entry");
    await userEvent.clear(first);
    await userEvent.type(first, "08:30");
    await userEvent.click(screen.getByRole("button", { name: "Save MCX settings" }));
    expect(screen.getByText("Must be from 09:00 to 23:07.")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    await userEvent.clear(first);
    await userEvent.type(first, "22:45");
    await userEvent.click(screen.getByRole("button", { name: "Save MCX settings" }));
    expect(screen.getByText("The last MCX entry (22:30) must be after the first (22:45).")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    await userEvent.clear(first);
    await userEvent.type(first, "09:30");
    await userEvent.type(screen.getByLabelText("MCX margin budget"), "50000");
    await userEvent.type(screen.getByLabelText("Entry price buffer"), "0.6");
    await userEvent.click(screen.getByRole("button", { name: "Save MCX settings" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("Allowed: more than 0, up to 0.5 %")).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Entry price buffer"));
    await userEvent.click(screen.getByRole("button", { name: "Save MCX settings" }));
    expect(onSave).toHaveBeenCalledWith({ mcxEntryStart: "09:30", mcxMarginBudget: 50_000 });
  });

  it("on and complete: says so", () => {
    renderCard({ mcxEnabled: true, mcxMarginBudget: 50_000, futLeverageCap: 3, maxRiskPerTrade: 5000 });
    expect(screen.getByText("ON")).toBeInTheDocument();
    expect(screen.getByText("MCX settings are complete")).toBeInTheDocument();
  });

  it("an older core without /api/mcx: the times say they are unavailable", () => {
    renderCard({}, null);
    expect(screen.getByText("MCX clock times are not available from the core right now.")).toBeInTheDocument();
  });
});
