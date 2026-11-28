// Tests for the Setup screen pieces (Batch 5.3 + 5.4):
//   • CapitalForm — per-mode (paper/live) capital confirm matching the core's
//     { amount, mode } contract, with a mode selector; rejects empty/negative
//     client-side, and posts the SELECTED mode.
//   • GenerateSessionCard — Generate Session: success + Angel-error rendering.
//   • WebhookPanel — read-only TradingView webhook URL + alert payload.
//
// All presentational (props + callbacks) so they render synchronously.

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CapitalForm } from "@/components/setup/capital-form";
import { GenerateSessionCard } from "@/components/setup/generate-session-card";
import { WebhookPanel } from "@/components/setup/webhook-panel";

describe("CapitalForm", () => {
  function renderForm(props: Partial<React.ComponentProps<typeof CapitalForm>> = {}) {
    const onConfirm = vi.fn();
    render(
      <CapitalForm
        pending={false}
        error={null}
        result={null}
        paperCapital={500000}
        liveCapital={1000000}
        defaultMode="paper"
        onConfirm={onConfirm}
        {...props}
      />,
    );
    return onConfirm;
  }

  it("defaults to the provided mode and posts { amount, mode }", async () => {
    const onConfirm = renderForm({ defaultMode: "paper" });
    await userEvent.type(screen.getByLabelText(/amount/i), "100000");
    await userEvent.click(screen.getByRole("button", { name: /confirm capital/i }));
    expect(onConfirm).toHaveBeenCalledWith({ amount: 100000, mode: "paper" });
  });

  it("posts the LIVE lane when the operator selects live", async () => {
    const onConfirm = renderForm({ defaultMode: "paper" });
    // Select the live lane via the mode toggle.
    await userEvent.click(screen.getByRole("radio", { name: /^live$/i }));
    await userEvent.type(screen.getByLabelText(/amount/i), "250000");
    await userEvent.click(screen.getByRole("button", { name: /confirm capital/i }));
    expect(onConfirm).toHaveBeenCalledWith({ amount: 250000, mode: "live" });
  });

  it("rejects an empty amount client-side (no post)", async () => {
    const onConfirm = renderForm();
    await userEvent.click(screen.getByRole("button", { name: /confirm capital/i }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText(/positive amount/i)).toBeInTheDocument();
  });

  it("rejects a negative amount client-side (no post)", async () => {
    const onConfirm = renderForm();
    await userEvent.type(screen.getByLabelText(/amount/i), "-5");
    await userEvent.click(screen.getByRole("button", { name: /confirm capital/i }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText(/positive amount/i)).toBeInTheDocument();
  });

  it("shows a success result for the confirmed lane", () => {
    renderForm({ result: { amount: 100000, mode: "paper" } });
    // The success line names the amount + the confirmed lane.
    expect(screen.getByText(/confirmed .* paper lane/i)).toBeInTheDocument();
  });

  it("surfaces a core error", () => {
    renderForm({ error: "invalid_amount" });
    expect(screen.getByText(/invalid_amount/i)).toBeInTheDocument();
  });
});

describe("GenerateSessionCard", () => {
  function renderCard(props: Partial<React.ComponentProps<typeof GenerateSessionCard>> = {}) {
    const onGenerate = vi.fn();
    render(
      <GenerateSessionCard
        pending={false}
        status="idle"
        message={null}
        sessionValid={false}
        onGenerate={onGenerate}
        {...props}
      />,
    );
    return onGenerate;
  }

  it("fires onGenerate when clicked", async () => {
    const onGenerate = renderCard();
    await userEvent.click(screen.getByRole("button", { name: /generate session/i }));
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  it("renders a success state", () => {
    renderCard({ status: "success", message: "Session generated at 09:01.", sessionValid: true });
    // The exact success message (the AlertTitle also says "Session generated").
    expect(screen.getByText(/session generated at 09:01/i)).toBeInTheDocument();
  });

  it("renders the Angel error message on failure", () => {
    renderCard({ status: "error", message: "Invalid TOTP" });
    expect(screen.getByText(/invalid totp/i)).toBeInTheDocument();
  });

  it("disables the button while pending", () => {
    renderCard({ pending: true });
    expect(screen.getByRole("button", { name: /generate session/i })).toBeDisabled();
  });
});

describe("WebhookPanel", () => {
  it("shows the webhook URL (read-only)", () => {
    render(<WebhookPanel webhookUrl="https://app.example.com/webhook" webhookSecretSet />);
    expect(screen.getByText("https://app.example.com/webhook")).toBeInTheDocument();
  });

  it("shows the alert JSON payload template with the placeholders", () => {
    render(<WebhookPanel webhookUrl="https://app.example.com/webhook" webhookSecretSet />);
    // The TradingView alert message template references the signal fields.
    expect(screen.getByText(/"symbol"/)).toBeInTheDocument();
    expect(screen.getByText(/"barTime"/)).toBeInTheDocument();
    expect(screen.getByText(/"action"/)).toBeInTheDocument();
  });

  it("warns when no webhook secret is configured", () => {
    render(<WebhookPanel webhookUrl="https://app.example.com/webhook" webhookSecretSet={false} />);
    expect(screen.getByText(/no webhook secret|not set/i)).toBeInTheDocument();
  });

  it("is read-only: no inputs", () => {
    render(<WebhookPanel webhookUrl="https://app.example.com/webhook" webhookSecretSet />);
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
