import { test, expect } from "@playwright/test";

test.describe("control-plane shell", () => {
  test("loads the floating-sidebar shell with all nav items", async ({
    page,
  }) => {
    await page.goto("/");

    await expect(page).toHaveTitle(/BasTrade/);

    const nav = page.getByRole("navigation", { name: /primary/i });
    for (const label of ["Today", "Trades", "Symbols", "Settings"]) {
      await expect(nav.getByRole("link", { name: label })).toBeVisible();
    }

    // Top bar controls.
    await expect(
      page.getByRole("button", { name: /theme/i }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /account menu/i }),
    ).toBeVisible();
    await expect(
      page.getByRole("status", { name: /trading mode/i }),
    ).toBeVisible();

    // Today is the active route, with its one status line.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Today");
    await expect(page.getByTestId("today-status")).toBeVisible();
  });

  test("theme toggle flips the document theme and persists", async ({
    page,
  }) => {
    await page.goto("/");

    const toggle = page.getByRole("button", { name: /theme/i });
    await expect(toggle).toBeEnabled();

    const html = page.locator("html");
    const initialIsDark = await html.evaluate((el) =>
      el.classList.contains("dark"),
    );

    // Click, then assert the flip. toPass tolerates the brief hydration window
    // by re-driving toward the target state (idempotent: only clicks when the
    // current state does not yet match the target).
    const targetDark = !initialIsDark;
    await expect(async () => {
      const isDark = await html.evaluate((el) => el.classList.contains("dark"));
      if (isDark !== targetDark) await toggle.click();
      if (targetDark) {
        await expect(html).toHaveClass(/dark/, { timeout: 500 });
      } else {
        await expect(html).not.toHaveClass(/dark/, { timeout: 500 });
      }
    }).toPass({ timeout: 5000 });

    if (initialIsDark) {
      await expect(html).not.toHaveClass(/dark/);
    } else {
      await expect(html).toHaveClass(/dark/);
    }

    // The choice survives a reload (localStorage persistence + FOUC script).
    await page.reload();
    if (initialIsDark) {
      await expect(html).not.toHaveClass(/dark/);
    } else {
      await expect(html).toHaveClass(/dark/);
    }
  });

  test("navigates between routes", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Trades", exact: true }).click();
    await expect(page).toHaveURL(/\/trades/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Trades");
  });

  test("the old URLs redirect (Simple-UX)", async ({ page }) => {
    await page.goto("/reports");
    await expect(page).toHaveURL(/\/trades\?tab=reports/);
    await page.goto("/positions");
    await expect(page).toHaveURL(/\/trades\?tab=open/);
    await page.goto("/setup");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Today");
    await page.goto("/futures");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  });
});
