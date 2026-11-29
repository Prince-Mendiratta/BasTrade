// v2 Batch D — the Latency / Trace screen against the MOCK core.

import { test, expect } from "@playwright/test";

test.describe("latency / trace", () => {
  test("open a trace's timeline from the recent alerts", async ({ page }) => {
    await page.goto("/latency");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Latency");

    const alerts = page.getByRole("table", { name: "Recent alerts" });
    await expect(alerts).toBeVisible();
    await alerts.getByRole("button", { name: /Open timeline for SBIN/ }).click();

    const sheet = page.getByRole("dialog");
    await expect(sheet.getByRole("heading", { name: /Alert timeline · SBIN/ })).toBeVisible();
    const timeline = sheet.getByRole("list", { name: "Timeline" });
    await expect(timeline.getByText("Decision made")).toBeVisible();
    await expect(timeline.getByText("Stop-loss placed")).toBeVisible();
    await expect(sheet.getByRole("region", { name: "Position" }).getByText("Short")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  });

  test("stage percentiles follow the chosen window, with the clock drift warning", async ({ page }) => {
    await page.goto("/latency");
    const table = page.getByRole("table", { name: "Stage percentiles" });
    const row = table.getByRole("row", { name: /Decision made/ });
    await expect(row.getByRole("cell").nth(1)).toHaveText("12");
    await page.getByRole("radio", { name: "7 d" }).click();
    await expect(row.getByRole("cell").nth(1)).toHaveText("48");
    await page.getByRole("radio", { name: "1 h" }).click();
    await expect(row.getByRole("cell").nth(1)).toHaveText("3");

    // The mock reports 6.2 ms drift (> 5 ms) → the warning shows.
    await expect(page.getByRole("alert").filter({ hasText: "Clock needs attention" })).toBeVisible();
  });
});
