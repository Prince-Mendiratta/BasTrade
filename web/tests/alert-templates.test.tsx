// The Setup page's TradingView alert messages (web/app/lib/alert-templates.ts + the WebhookPanel).
//
// The panel used to hand out an obsolete template (barTime {{timenow}}, no exchange, strategyId
// "ema-cross"): pasted into TradingView it would break v3's earlier-bar rule, the dedup key and the
// delayed-chart guard. These tests pin every message the panel offers to the checked-in sources:
//   • KK v9 → contracts/tv-alert.{buy,sell,exit}.json, byte for byte (the core's contract test pins
//     those files to the webhook);
//   • Anjana Reversal (s1) → the three messages in pine/scripts/s1-alerts.md, byte for byte;
//   • any other indicator → the contract format with a strategyId placeholder the webhook accepts.
// Each message, rendered the way TradingView fills it in, must parse as JSON and carry the contract's
// field names.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ALERT_INDICATORS,
  ALERT_SIGNALS,
  OTHER_STRATEGY_PLACEHOLDER,
  SECRET_PLACEHOLDER,
  alertMessage,
  type AlertIndicator,
  type AlertSignal,
} from "@/lib/alert-templates";
import { WebhookPanel } from "@/components/setup/webhook-panel";

// The repo root, two levels up from web/tests/ (plain path joins: Vite rewrites `new URL(…, import.meta.url)`).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoFile = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const CONTRACT_FILE: Record<AlertSignal, string> = {
  BUY: "contracts/tv-alert.buy.json",
  SELL: "contracts/tv-alert.sell.json",
  EXIT: "contracts/tv-alert.exit.json",
};

/** The s1 message lines of pine/scripts/s1-alerts.md, by action. */
function s1Messages(): Record<AlertSignal, string> {
  const lines = repoFile("pine/scripts/s1-alerts.md")
    .split("\n")
    .filter((l) => l.startsWith('{"secret"'));
  const by = (a: AlertSignal) => {
    const found = lines.filter((l) => l.includes(`"action":"${a}"`));
    expect(found, `exactly one ${a} message in s1-alerts.md`).toHaveLength(1);
    return found[0]!;
  };
  return { BUY: by("BUY"), SELL: by("SELL"), EXIT: by("EXIT") };
}

/**
 * What TradingView sends: it replaces every {{…}} placeholder. Numbers ({{close}}, {{plot(…)}}) are
 * written bare; the rest sit inside quotes in the template, so any text there keeps the JSON valid.
 */
function renderLikeTradingView(msg: string): Record<string, unknown> {
  const filled = msg
    .replace(/\{\{close\}\}/g, "1245.25")
    .replace(/\{\{plot\("[^"]*"\)\}\}/g, "1240.5")
    .replace(/\{\{ticker\}\}/g, "RELIANCE")
    .replace(/\{\{exchange\}\}/g, "NSE")
    .replace(/\{\{time\}\}/g, "2026-12-07T04:00:00Z")
    .replace(/\{\{timenow\}\}/g, "2026-12-07T04:00:01Z")
    .replace(/\{\{interval\}\}/g, "5");
  expect(filled).not.toMatch(/\{\{/);
  return JSON.parse(filled) as Record<string, unknown>;
}

/** The webhook's strategyId rule (src/server/webhook.ts parseStrategyId): otherwise a 400. */
const STRATEGY_ID_OK = (v: string) => /^[A-Za-z0-9_-]+$/.test(v) && v.length <= 32 && v.toLowerCase() !== "default";

/** Extra fields the webhook accepts and ignores (src/server/webhook.ts parseSignal). */
const IGNORED_EXTRAS = new Set(["sl", "reason", "interval"]);

describe("alert-templates: every message matches its source", () => {
  it.each(ALERT_SIGNALS)("KK v9 %s is contracts/ byte for byte", (signal) => {
    expect(alertMessage("kk-v9", signal)).toBe(repoFile(CONTRACT_FILE[signal]).trimEnd());
  });

  it.each(ALERT_SIGNALS)("Anjana Reversal (s1) %s is pine/scripts/s1-alerts.md byte for byte", (signal) => {
    expect(alertMessage("anjana-rev", signal)).toBe(s1Messages()[signal]);
  });

  it.each(ALERT_SIGNALS)("another indicator's %s is the contract with only the strategyId replaced", (signal) => {
    const contract = repoFile(CONTRACT_FILE[signal]).trimEnd();
    expect(alertMessage("other", signal)).toBe(contract.replace('"strategyId": "kk-v9"', `"strategyId": "${OTHER_STRATEGY_PLACEHOLDER}"`));
  });

  it("the strategyId placeholder is one the webhook accepts (a forgotten one still trades, never a 400)", () => {
    expect(STRATEGY_ID_OK(OTHER_STRATEGY_PLACEHOLDER)).toBe(true);
  });
});

describe("alert-templates: every message parses and carries the contract fields", () => {
  const cases: [AlertIndicator, AlertSignal][] = ALERT_INDICATORS.flatMap((i) => ALERT_SIGNALS.map((s) => [i.id, s] as [AlertIndicator, AlertSignal]));

  it.each(cases)("%s %s", (indicator, signal) => {
    const body = renderLikeTradingView(alertMessage(indicator, signal));
    const contractKeys = Object.keys(renderLikeTradingView(repoFile(CONTRACT_FILE[signal])));
    for (const k of contractKeys) expect(body, `field ${k}`).toHaveProperty(k);
    for (const k of Object.keys(body)) expect(contractKeys.includes(k) || IGNORED_EXTRAS.has(k), `unexpected field ${k}`).toBe(true);
    expect(body.action).toBe(signal);
    expect(body.secret).toBe(SECRET_PLACEHOLDER);
    expect(typeof body.price).toBe("number");
    expect(STRATEGY_ID_OK(String(body.strategyId))).toBe(true);
    // The raw template: the candle time, the chart's exchange, the fire time.
    const raw = alertMessage(indicator, signal);
    expect(raw).toMatch(/"barTime": ?"\{\{time\}\}"/);
    expect(raw).toMatch(/"exchange": ?"\{\{exchange\}\}"/);
    expect(raw).toMatch(/"firedAt": ?"\{\{timenow\}\}"/);
    expect(raw).not.toContain("ema-cross");
  });
});

describe("WebhookPanel: the alert message", () => {
  function setup() {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<WebhookPanel webhookUrl="https://app.example.com/webhook" webhookSecretSet />);
    return { writeText, message: () => screen.getByTestId("alert-message").textContent };
  }

  it("starts on KK v9 GO LONG, the contract BUY message", () => {
    const { message } = setup();
    expect(screen.getByRole("radio", { name: "KK v9" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /GO LONG/ })).toHaveAttribute("aria-checked", "true");
    expect(message()).toBe(alertMessage("kk-v9", "BUY"));
  });

  it("copies exactly the message shown, for the chosen indicator and signal", async () => {
    const { writeText, message } = setup();
    await userEvent.click(screen.getByRole("radio", { name: /Anjana Reversal/ }));
    await userEvent.click(screen.getByRole("radio", { name: /EXIT/ }));
    expect(message()).toBe(alertMessage("anjana-rev", "EXIT"));
    await userEvent.click(screen.getByRole("button", { name: "Copy alert message" }));
    expect(writeText).toHaveBeenCalledWith(alertMessage("anjana-rev", "EXIT"));
    const copied = writeText.mock.calls[0]![0] as string;
    expect(renderLikeTradingView(copied)).toMatchObject({ action: "EXIT", strategyId: "anjana-rev", barTime: "2026-12-07T04:00:00Z", exchange: "NSE" });
  });

  it("names the TradingView condition and the trigger for the chosen alert", async () => {
    setup();
    await userEvent.click(screen.getByRole("radio", { name: /Anjana Reversal/ }));
    await userEvent.click(screen.getByRole("radio", { name: /GO SHORT/ }));
    expect(screen.getByText(/1b - SELL signal \(with SL\)/)).toBeInTheDocument();
    expect(screen.getAllByText(/Once Per Bar Close/).length).toBeGreaterThan(0);
  });

  it("another indicator: says to replace the strategyId placeholder", async () => {
    const { message } = setup();
    await userEvent.click(screen.getByRole("radio", { name: "Another indicator" }));
    expect(message()).toContain(OTHER_STRATEGY_PLACEHOLDER);
    expect(screen.getAllByText(new RegExp(OTHER_STRATEGY_PLACEHOLDER)).length).toBeGreaterThan(1);
  });

  it("is still read-only: no text inputs", () => {
    setup();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
