// MCX M8 — MCX on the dashboard, end to end against the REAL core (real-core.ts seeds an open GOLDM paper
// position and an MCX lockout). NOT RUN on the build VM (no Playwright browser there): run with
// `bun run test:web -- --e2e` where the browser is installed.
//
// Done when (03 §4 M8): creating an MCX symbol, setting the MCX times, viewing an open evening MCX position.

import { test, expect } from "@playwright/test";

test.describe.serial("MCX", () => {
  test("create an MCX symbol: Commodity future (MCX), the commodity, the chart's contract → MCX:CRUDEOIL1!", async ({ page }) => {
    await page.goto("/symbols");
    await page.getByRole("button", { name: "Add symbol" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: "Commodity future (MCX)" }).click();
    await dialog.getByRole("radio", { name: "CRUDEOIL", exact: true }).click();
    await expect(dialog.getByLabel("TradingView ticker")).toHaveValue("CRUDEOIL1!");
    await expect(dialog.getByText(/Saved as MCX:CRUDEOIL1!/)).toBeVisible();
    await expect(dialog.getByRole("radio", { name: /Spot/ })).toHaveCount(0);
    await dialog.getByRole("radio", { name: /The chart's contract/ }).click();
    // MCX is off in this core: the ₹ figures come from the commodity table (₹100 per point per lot).
    const panel = dialog.getByRole("region", { name: "What this means in rupees" });
    await expect(panel.getByText("₹100.00 per lot")).toBeVisible();
    await dialog.getByRole("button", { name: "Add symbol" }).click();
    await expect(dialog).toBeHidden();
    const row = page.getByRole("table", { name: "Symbol universe" }).getByRole("row", { name: /CRUDEOIL1!/ });
    await expect(row.getByText("CRUDEOIL MCX")).toBeVisible();
  });

  test("set the MCX times: entry window, margin budget; the resolved times show", async ({ page }) => {
    await page.goto("/settings#advanced");
    const card = page.getByRole("region", { name: "MCX settings" });
    await card.getByLabel("First MCX entry").fill("09:30");
    await card.getByLabel("Last MCX entry").fill("22:00");
    await card.getByLabel("MCX margin budget").fill("50000");
    await card.getByRole("button", { name: "Save MCX settings" }).click();
    await expect(page.getByText("MCX settings saved.")).toBeVisible();
    await page.reload();
    const again = page.getByRole("region", { name: "MCX settings" });
    await expect(again.getByLabel("First MCX entry")).toHaveValue("09:30");
    await expect(again.getByLabel("Last MCX entry")).toHaveValue("22:00");
    await expect(again.getByRole("table", { name: "MCX clock times" })).toBeVisible();
    await expect(again.getByText(/US clocks change/)).toBeVisible();
  });

  test("view an open evening MCX position: GOLDM 1 lot, ₹ P&L × ₹0.1 per point; the MCX lockout", async ({ page }) => {
    await page.goto("/positions");
    const open = page.getByRole("table", { name: "Open positions" });
    const goldm = open.getByRole("row", { name: /GOLDM1!/ });
    await expect(goldm.getByText("GOLDM1! · MCX")).toBeVisible();
    await expect(goldm.getByText("GOLDM05JAN27FUT")).toBeVisible();
    await expect(goldm.getByText("1 lot")).toBeVisible();
    // 100 points × 100 g × ₹0.1 = ₹1,000 (not ₹10,000).
    await expect(goldm.getByText("+100 pts")).toBeVisible();
    await expect(goldm.getByText("₹1,000.00")).toBeVisible();
    const locked = page.getByRole("region", { name: "Locked for today" });
    await expect(locked.getByText("CRUDEOIL (MCX)")).toBeVisible();

    await page.goto("/");
    const mcx = page.getByRole("region", { name: "MCX" });
    await expect(mcx).toBeVisible();
    await expect(mcx.getByText("OFF")).toBeVisible();
  });
});
