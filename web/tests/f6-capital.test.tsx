// Wave 2 F6 — the morning capital confirm carries the optional futures margin budget.

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CapitalForm } from "@/components/setup/capital-form";

function renderForm(futMarginBudget: number | null = null) {
  const onConfirm = vi.fn();
  render(
    <CapitalForm pending={false} error={null} result={null} paperCapital={1} liveCapital={1} defaultMode="paper" futMarginBudget={futMarginBudget} onConfirm={onConfirm} />,
  );
  return { onConfirm };
}

describe("futures margin budget at the morning confirm", () => {
  it("is optional: empty → not sent", async () => {
    const { onConfirm } = renderForm();
    expect(screen.getByLabelText(/Futures margin budget/)).toHaveAccessibleDescription(/Not confirmed today/);
    await userEvent.type(screen.getByLabelText("Amount (₹)"), "1000000");
    await userEvent.click(screen.getByRole("button", { name: "Confirm capital" }));
    expect(onConfirm).toHaveBeenCalledWith({ amount: 1_000_000, mode: "paper" });
  });

  it("is sent with the capital when given; today's figure shows", async () => {
    const { onConfirm } = renderForm(400_000);
    expect(screen.getByLabelText(/Futures margin budget/)).toHaveAccessibleDescription(/Today: ₹4,00,000.00 confirmed/);
    await userEvent.type(screen.getByLabelText("Amount (₹)"), "1000000");
    await userEvent.type(screen.getByLabelText(/Futures margin budget/), "500000");
    await userEvent.click(screen.getByRole("button", { name: "Confirm capital" }));
    expect(onConfirm).toHaveBeenCalledWith({ amount: 1_000_000, mode: "paper", futMarginBudget: 500_000 });
  });

  it("refuses a non-positive budget in plain words", async () => {
    const { onConfirm } = renderForm();
    await userEvent.type(screen.getByLabelText("Amount (₹)"), "1000000");
    await userEvent.type(screen.getByLabelText(/Futures margin budget/), "0");
    await userEvent.click(screen.getByRole("button", { name: "Confirm capital" }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText(/leave it empty if you are not trading futures today/)).toBeInTheDocument();
  });
});
