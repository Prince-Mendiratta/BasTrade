// Simple-UX — Settings → Trading: the one-strategy-alert helper. Every command is pinned to the setup
// guide (docs/specs/tradingview-alert-setup.md "One alert for a strategy"), byte for byte.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { STRATEGY_ALERT_MESSAGE, STRATEGY_COMMAND_BOXES, strategyCommand } from "@/lib/alert-templates";
import { StrategyAlertPanel } from "@/components/settings/strategy-alert-panel";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const guide = readFileSync(join(ROOT, "docs/specs/tradingview-alert-setup.md"), "utf8");
const section = guide.slice(guide.indexOf("## One alert for a strategy"), guide.indexOf("## MCX commodity futures"));

describe("strategy alert commands", () => {
  it("each of the four commands is the guide's line, byte for byte", () => {
    for (const { signal } of STRATEGY_COMMAND_BOXES) expect(section).toContain(`\n${strategyCommand(signal)}\n`);
  });
  it("the alert message is the guide's", () => {
    expect(section).toContain(`\`${STRATEGY_ALERT_MESSAGE}\``);
  });
});

describe("StrategyAlertPanel", () => {
  it("shows the webhook URL, the four commands and the one-line message", () => {
    render(<StrategyAlertPanel webhookUrl="https://example.test/webhook" />);
    expect(screen.getByText("https://example.test/webhook")).toBeInTheDocument();
    for (const { box } of STRATEGY_COMMAND_BOXES) expect(screen.getByText(box)).toBeInTheDocument();
    expect(screen.getAllByText(STRATEGY_ALERT_MESSAGE).length).toBeGreaterThan(0);
    expect(screen.getByText(/Order fills only/)).toBeInTheDocument();
  });
});
