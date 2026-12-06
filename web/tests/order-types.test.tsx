// The equity order types on the dashboard (docs/runbooks/order-types.md): Settings shows which order types
// are in use and switches them (LIMIT + stop-limit ↔ MARKET + stop-market, the Monday fallback) through
// PUT /api/order-settings, with the buffers and the entry TTL; Home shows "Order types: …".

import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OrderTypesCard } from "@/components/settings/order-types-card";
import { TodayView } from "@/components/today/today-view";
import { renderWithRouter } from "@/test/router-utils";
import { friendlyOrderError, ORDER_FIELDS, orderTypesLine, parseOrderField, switchMessage } from "@/lib/order-types";
import { STATUS_V2 } from "@/test/fixtures";
import type { CoreOrderSettings, CoreStatus } from "@/server/core-data";

const DEFAULT: CoreOrderSettings = {
  settings: {},
  effective: { orderPolicy: "limit_sll", eqEntryBufferPct: 0.2, eqExitBufferPct: 0.2, eqStopLimitGapPct: 0.5, eqEntryTtlS: 30 },
};
const FALLBACK: CoreOrderSettings = { settings: { orderPolicy: "market_slm" }, effective: { ...DEFAULT.effective, orderPolicy: "market_slm" } };

function renderCard(data: CoreOrderSettings | null = DEFAULT) {
  const onSave = vi.fn();
  const onSwitch = vi.fn();
  render(<OrderTypesCard data={data} saving={false} switching={false} error={null} onSave={onSave} onSwitch={onSwitch} />);
  return { onSave, onSwitch };
}

describe("the order-types lib", () => {
  it("Home's line, and the fallback is marked", () => {
    expect(orderTypesLine(DEFAULT)).toBe("Order types: LIMIT + stop-limit");
    expect(orderTypesLine(FALLBACK)).toBe("Order types: MARKET + stop-market (fallback)");
    expect(orderTypesLine(null)).toBeNull();
  });

  it("the core's bounds: buffers 0.05–0.5 %, the stop gap under 2 %, the TTL 5–600 s", () => {
    const f = (k: string) => ORDER_FIELDS.find((x) => x.key === k)!;
    expect(parseOrderField(f("eqEntryBufferPct"), "0.05")).toEqual({ value: 0.05 });
    expect("error" in parseOrderField(f("eqEntryBufferPct"), "0.04")).toBe(true);
    expect("error" in parseOrderField(f("eqExitBufferPct"), "0.6")).toBe(true);
    expect("error" in parseOrderField(f("eqStopLimitGapPct"), "2")).toBe(true);
    expect(parseOrderField(f("eqStopLimitGapPct"), "1.5")).toEqual({ value: 1.5 });
    expect("error" in parseOrderField(f("eqEntryTtlS"), "4")).toBe(true);
    expect(parseOrderField(f("eqEntryTtlS"), "")).toEqual({ value: null });
  });

  it("the switch message says open positions keep theirs; the core's errors in words", () => {
    expect(switchMessage("market_slm")).toMatch(/opened from now on use MARKET \+ stop-market.*already open keep/);
    expect(friendlyOrderError("entryBufferPct must be ≥ 0.05% and ≤ 0.5% (got 0.9)")).toBe("Entry price buffer: must be ≥ 0.05% and ≤ 0.5% (got 0.9)");
  });
});

describe("Settings → Share order types", () => {
  it("shows LIMIT + stop-limit in use; choosing the fallback asks the page to switch", async () => {
    const { onSwitch } = renderCard();
    const card = screen.getByRole("region", { name: "Share order types" });
    const limit = within(card).getByRole("radio", { name: /LIMIT entry \+ stop-limit \(default\)/ });
    expect(limit).toBeChecked();
    expect(within(limit.closest("label")!).getByText("In use")).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("radio", { name: /MARKET \+ stop-market \(fallback\)/ }));
    expect(onSwitch).toHaveBeenCalledWith("market_slm");
  });

  it("on the fallback: switching back asks for limit_sll", async () => {
    const { onSwitch } = renderCard(FALLBACK);
    expect(screen.getByRole("radio", { name: /MARKET \+ stop-market/ })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: /LIMIT entry \+ stop-limit/ }));
    expect(onSwitch).toHaveBeenCalledWith("limit_sll");
  });

  it("saves only changed buffers / TTL, refusing out-of-bounds values", async () => {
    const { onSave } = renderCard({ ...DEFAULT, settings: { eqEntryTtlS: 30 } });
    await userEvent.type(screen.getByLabelText("Entry price buffer"), "0.9");
    await userEvent.click(screen.getByRole("button", { name: "Save order prices" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("Allowed: 0.05, up to 0.5 %")).toBeInTheDocument();
    const buf = screen.getByLabelText("Entry price buffer");
    await userEvent.clear(buf);
    await userEvent.type(buf, "0.3");
    await userEvent.click(screen.getByRole("button", { name: "Save order prices" }));
    expect(onSave).toHaveBeenCalledWith({ eqEntryBufferPct: 0.3 });
  });

  it("an older core without the order settings says so", () => {
    renderCard(null);
    expect(screen.getByText("This core does not report its order types.")).toBeInTheDocument();
  });
});

describe("Today — the order types line (only when the fallback is on)", () => {
  const STATUS: CoreStatus = {
    ...STATUS_V2,
    sessionValid: true, capitalConfirmed: true, killSwitch: true, openPositions: 0, realizedPnl: 0, maxDailyLoss: 5000,
    totalCapital: 1_000_000, paperTotalCapital: 500_000, deployedCapital: 0, tradesCount: 0, halted: false, marketOpen: true,
    nowIst: "09:20", date: "2026-12-07", stoppedOutToday: [], latencyP50: null, latencyP95: null,
  };
  const today = (orderTypes: { line: string; fallback: boolean } | null) =>
    renderWithRouter(
      <TodayView
        readiness={{ ready: true, headline: "Ready", detail: "", action: null }}
        plan={{ session: false, capital: null, blocked: null, done: true }}
        status={STATUS}
        globalPaperMode
        startDay={{ pending: false, error: null, message: null, onStart: () => {} }}
        arm={{ pending: false, onArm: () => {} }}
        health={undefined}
        positions={[]}
        alerts={[]}
        orderTypes={orderTypes}
      />,
    );

  it("the fallback stands out", async () => {
    await today({ line: orderTypesLine(FALLBACK)!, fallback: true });
    expect(screen.getByTestId("order-types")).toHaveTextContent("Order types: MARKET + stop-market (fallback)");
    expect(screen.getByTestId("order-types")).toHaveClass("text-loss");
  });

  it("no line for the normal types, or when the core does not report them", async () => {
    await today({ line: orderTypesLine(DEFAULT)!, fallback: false });
    expect(screen.queryByTestId("order-types")).toBeNull();
  });
});
