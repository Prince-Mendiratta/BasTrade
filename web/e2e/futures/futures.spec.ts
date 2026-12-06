// Wave 2 F6 — futures on the dashboard, end to end against a REAL core (wireApp on a temp DB; see
// real-core.ts for the seed). The steps share that core, so they run in order.
//
// Set F6_SHOTS=<dir> to also save a full-page screenshot of each screen.

import { test, expect, type Page } from "@playwright/test";

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.F6_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test.describe.serial("futures", () => {
  test("an open FUT position shows its contract, lots, P&L, margin and protection badge", async ({ page }) => {
    await page.goto("/positions");
    const open = page.getByRole("table", { name: "Open positions" });
    const nifty = open.getByRole("row", { name: /NIFTY1!/ });
    await expect(nifty.getByText(/^NIFTY\d{2}[A-Z]{3}\d{2}FUT$/)).toBeVisible();
    await expect(nifty.getByText("2 lots")).toBeVisible();
    await expect(nifty.getByText("₹13,000.00")).toBeVisible();
    await expect(nifty.getByText("+100 pts")).toBeVisible();
    await expect(nifty.getByText("₹3,80,000.00")).toBeVisible();
    await expect(nifty.getByText("Stop working")).toBeVisible();

    // The seeded BANKNIFTY short used every exit attempt: act by hand, with a banner naming it.
    const bnf = open.getByRole("row", { name: /BNF1!/ });
    await expect(bnf.getByText("Act by hand")).toBeVisible();
    const banner = page.getByRole("alert").filter({ hasText: "1 position needs you" });
    await expect(banner).toContainText("BNF1!");

    // A futures stop-out locks the whole index for the day.
    const locked = page.getByRole("region", { name: "Locked for today" });
    await expect(locked.getByText("BANKNIFTY futures", { exact: true })).toBeVisible();
    await expect(locked.getByText("Every BANKNIFTY futures symbol is locked until tomorrow.")).toBeVisible();
    await shot(page, "f6-positions");
  });

  test("a core refusal crosses the server-function boundary in plain words; Add never overwrites", async ({ page }) => {
    await page.goto("/symbols");
    // NIFTY1! has an open position: the core answers 409 { reason: "open_position" }.
    const row = page.getByRole("table", { name: "Symbol universe" }).getByRole("row", { name: /NIFTY1!/ });
    await row.getByRole("button", { name: "Promote to Live" }).click();
    const modal = page.getByRole("alertdialog");
    await modal.getByRole("button", { name: "Promote to Live" }).click();
    await expect(modal.getByText("Open position exists — close it first.")).toBeVisible();
    await page.keyboard.press("Escape");

    // Add refuses a name that already exists (the core would 409 too: create: true).
    await page.getByRole("button", { name: "Add symbol" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: "Index future" }).click();
    await dialog.getByLabel("TradingView symbol").fill("NIFTY1!");
    await dialog.getByRole("button", { name: "Add symbol" }).click();
    await expect(dialog.getByText("NIFTY1! already exists. Use Edit.")).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("create a FUT symbol: the band reference is required and the ₹ hints follow the lots", async ({ page }) => {
    await page.goto("/symbols");
    await page.getByRole("button", { name: "Add symbol" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: "Index future" }).click();
    await dialog.getByLabel("TradingView symbol").fill("NIFTY");
    await dialog.getByRole("radio", { name: "NIFTY", exact: true }).click();
    await dialog.getByLabel("Lots per trade").fill("2");

    // The live hints: the real contract, its lot size, Angel's margin from the core's cache.
    const hints = dialog.getByRole("region", { name: "What this means in rupees" });
    await expect(hints.getByText(/^NIFTY\d{2}[A-Z]{3}\d{2}FUT$/)).toBeVisible();
    await expect(hints.getByText("65 units", { exact: true })).toBeVisible();
    await expect(hints.getByText("2 lots = 130 units")).toBeVisible();
    await expect(hints.getByText("Live price")).toBeVisible();
    await expect(hints.getByText("Margin needed")).toBeVisible();
    await expect(hints.getByText(/Margin from Angel/)).toBeVisible();
    // 1% of 25,800 = 258 points × 65 = ₹16,770 a lot; × 2 = ₹33,540.
    await expect(hints.getByText("− ₹33,540.00")).toBeVisible();
    await expect(hints.getByText(/− ₹16,770.00 per lot · 258 points/)).toBeVisible();

    // No band reference → refused, in plain words.
    await dialog.getByRole("button", { name: "Add symbol" }).click();
    await expect(dialog.getByText(/Choose which price your TradingView chart shows/)).toBeVisible();
    await shot(page, "f6-symbol-create");

    await dialog.getByRole("radio", { name: /Spot index/ }).check();
    await dialog.getByRole("button", { name: "Add symbol" }).click();
    await expect(page.getByText("NIFTY added (paper).")).toBeVisible();
    await expect(dialog).toBeHidden();

    const table = page.getByRole("table", { name: "Symbol universe" });
    const row = table.getByRole("row").filter({ has: page.getByText("NIFTY", { exact: true }) });
    await expect(row.getByText("NIFTY FUT")).toBeVisible();
    await expect(row.getByText("2 lots")).toBeVisible();
    await expect(row.getByText("band: spot")).toBeVisible();
    await expect(row.getByText("PAPER")).toBeVisible();
    await shot(page, "f6-symbols");
  });

  test("futures settings: OFF until set, then ON (with the standing margin budget; no morning form)", async ({ page }) => {
    // Simple-UX: the old /futures page redirects to Settings → Advanced (opened).
    await page.goto("/futures");
    await expect(page).toHaveURL(/\/settings#advanced/);
    const off = page.getByRole("status").filter({ hasText: "Futures are OFF until these are set" });
    await expect(off).toBeVisible();
    await expect(off.getByText("Leverage cap")).toBeVisible();
    await expect(off.getByText("Futures margin budget (Money & risk)")).toBeVisible();
    await expect(page.getByLabel("Leverage cap")).toHaveAccessibleDescription(/Allowed: more than 0, up to 20 ×/);
    await shot(page, "f6-futures-off");

    // A value past the futures square-off (15:10 by default) is refused by the core itself.
    await page.getByLabel("Leverage cap").fill("3");
    await page.getByLabel("Max ₹ risk per trade").fill("40000");
    await page.getByLabel("Last futures entry").fill("15:12");
    await page.getByLabel("Expiry-day cut-off").fill("13:00");
    await page.getByRole("button", { name: "Save futures settings" }).click();
    await expect(page.getByText(/last futures entry must be at or before the futures square-off/i)).toBeVisible();

    await page.getByLabel("Last futures entry").fill("14:45");
    await page.getByRole("button", { name: "Save futures settings" }).click();
    await expect(page.getByText("Futures settings saved.")).toBeVisible();
    // Still OFF: only the margin budget is missing now.
    await expect(off.getByText("Leverage cap")).toBeHidden();
    await expect(off.getByText("Futures margin budget (Money & risk)")).toBeVisible();

    // Money & risk: the STANDING budget, saved once (no daily capital form).
    const money = page.getByRole("form", { name: "Money and risk" });
    await money.getByLabel(/Futures margin budget/).fill("500000");
    await money.getByRole("button", { name: "Save money & risk" }).click();
    await expect(page.getByText("Money & risk saved.")).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Futures are ON" })).toBeVisible();
    await shot(page, "f6-futures-on");
  });

  test("day-end times: past 15:08 / 15:13 is refused with Angel's reason", async ({ page }) => {
    await page.goto("/settings#advanced");
    const card = page.getByRole("form", { name: "Day-end times" });
    await expect(page.getByText(/Angel closes intraday positions on its own/)).toBeVisible();
    await card.getByLabel("Equity square-off").fill("15:09");
    await card.getByLabel("Futures square-off").fill("15:14");
    await card.getByRole("button", { name: "Save day-end times" }).click();
    await expect(card.getByText(/15:08 or earlier — Angel squares off intraday equity at 15:10/)).toBeVisible();
    await expect(card.getByText(/15:13 or earlier — Angel refuses orders from 15:15/)).toBeVisible();
    await shot(page, "f6-day-end-refused");

    // Within the caps → saved by the core.
    await card.getByLabel("Equity square-off").fill("15:08");
    await card.getByLabel("Futures square-off").fill("15:13");
    await card.getByRole("button", { name: "Save day-end times" }).click();
    await expect(page.getByText("Day-end times saved.")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("form", { name: "Day-end times" }).getByLabel("Futures square-off")).toHaveValue("15:13");
  });

  test("health: session, the price feed by symbol and the margin figure", async ({ page }) => {
    await page.goto("/");
    // Simple-UX: the full health panel is folded under Today → Health details.
    await page.getByText("Health details").click();
    const health = page.getByRole("region", { name: "System health" });
    await expect(health.getByText("Logged in today")).toBeVisible();
    await expect(health.getByRole("region", { name: "Margin figures" }).getByText(/^Fresh/)).toBeVisible();
    await shot(page, "f6-home-health");
  });
});
