// The Monday fallback lever, wired: Settings → Share order types → choose "MARKET + stop-market" → confirm
// → PUT /api/order-settings { orderPolicy: "market_slm" } (no restart; open positions keep theirs). Also
// Settings → MCX: turning MCX on asks first, then saves { mcxEnabled: true }.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithRouter } from "@/test/router-utils";
import type { CoreOrderSettings, CoreSettings } from "@/server/core-data";

const ORDERS: CoreOrderSettings = {
  settings: {},
  effective: { orderPolicy: "limit_sll", eqEntryBufferPct: 0.2, eqExitBufferPct: 0.2, eqStopLimitGapPct: 0.5, eqEntryTtlS: 30 },
};
const SETTINGS: CoreSettings = {
  killSwitch: true, maxOpenPositions: 5, maxDailyLoss: 5000, totalCapital: 500_000, tradingStart: "09:15", tradingEnd: "15:15",
  globalPaperMode: true, paperTotalCapital: 500_000, webhookSecretSet: true,
};

const saveOrders = vi.fn();
const saveFutures = vi.fn();
vi.mock("@/lib/queries", () => ({
  useSymbols: () => ({ data: [], isError: false }),
  useSettings: () => ({ data: SETTINGS, isError: false }),
  useFuturesSettings: () => ({ data: {} }),
  useMcxOverview: () => ({ data: null }),
  useOrderSettings: () => ({ data: ORDERS }),
  useStatus: () => ({ data: undefined }),
}));
vi.mock("@/lib/mutations", () => {
  const idle = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useSaveSettings: idle,
    useToggleKillSwitch: idle,
    useSaveFuturesSettings: () => ({ mutate: saveFutures, isPending: false }),
    useSaveOrderSettings: () => ({ mutate: saveOrders, isPending: false }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route as SettingsRoute } from "@/routes/_authed/settings";

const SettingsPage = SettingsRoute.options.component as () => ReactNode;

beforeEach(() => {
  saveOrders.mockReset();
  saveFutures.mockReset();
});

describe("Settings → the order-types switch", () => {
  it("choosing the fallback asks first, then PUTs orderPolicy market_slm", async () => {
    await renderWithRouter(<SettingsPage />);
    const card = screen.getByRole("region", { name: "Share order types" });
    await userEvent.click(within(card).getByRole("radio", { name: /MARKET \+ stop-market \(fallback\)/ }));
    expect(saveOrders).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("Switch to MARKET + stop-market?");
    expect(dialog).toHaveTextContent(/Positions already open keep the order types they started with/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Switch" }));
    expect(saveOrders).toHaveBeenCalledWith({ orderPolicy: "market_slm" }, expect.anything());
  });

  it("cancelling the confirmation saves nothing", async () => {
    await renderWithRouter(<SettingsPage />);
    await userEvent.click(screen.getByRole("radio", { name: /MARKET \+ stop-market \(fallback\)/ }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(saveOrders).not.toHaveBeenCalled();
  });
});

describe("Settings → MCX switch", () => {
  it("turning MCX on asks first, then saves mcxEnabled true", async () => {
    await renderWithRouter(<SettingsPage />);
    const card = screen.getByRole("region", { name: "MCX settings" });
    await userEvent.click(within(card).getByRole("switch"));
    expect(saveFutures).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("Turn MCX trading on?");
    await userEvent.click(within(dialog).getByRole("button", { name: "Turn MCX on" }));
    expect(saveFutures).toHaveBeenCalledWith({ mcxEnabled: true }, expect.anything());
  });
});
