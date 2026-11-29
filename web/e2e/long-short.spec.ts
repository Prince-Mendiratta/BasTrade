// v2 Batch D — long/short flows against the MOCK core (e2e/mock-core.mjs).

import { test, expect } from "@playwright/test";

test.describe("long / short", () => {
  test("toggle allow-short on an MIS symbol", async ({ page }) => {
    await page.goto("/symbols");
    const short = page.getByRole("switch", { name: "Allow short (SELL) for E2EMIS" });
    await expect(short).toBeVisible();
    await expect(short).toBeEnabled();

    const before = (await short.getAttribute("aria-checked")) === "true";
    await short.click();
    await expect(page.getByText(`E2EMIS: short entries ${before ? "off" : "on"}.`)).toBeVisible();
    // The switch reflects the core's state after the refetch.
    await expect(short).toHaveAttribute("aria-checked", before ? "false" : "true");
  });

  test("short is off-limits on a CNC symbol, with the reason", async ({ page }) => {
    await page.goto("/symbols");
    const short = page.getByRole("switch", { name: "Allow short (SELL) for E2ECNC" });
    await expect(short).toBeDisabled();
    await expect(short).toHaveAccessibleDescription(/shorts are intraday \(MIS\) only/i);
  });

  test("positions show the side of each trade", async ({ page }) => {
    await page.goto("/positions");
    const open = page.getByRole("table", { name: "Open positions" });
    await expect(open.getByRole("row", { name: /SBIN/ }).getByText("Short")).toBeVisible();
    await expect(open.getByRole("row", { name: /INFY/ }).getByText("Long")).toBeVisible();
  });

  test("reports split long / short and filter by side", async ({ page }) => {
    await page.goto("/reports");
    await expect(page.getByRole("group", { name: "Short trades" })).toBeVisible();
    await page.getByRole("radio", { name: "Short", exact: true }).click();
    const table = page.getByRole("table", { name: "Strategy report" });
    await expect(table.getByRole("row", { name: /SBIN/ })).toHaveCount(1);
    await expect(table.getByText("Short")).toBeVisible();
  });
});
