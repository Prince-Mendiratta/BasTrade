import { test, expect } from "@playwright/test";

test.describe("control-plane shell", () => {
  test("loads the floating-sidebar shell with all nav items", async ({
    page,
  }) => {
    await page.goto("/");

    await expect(page).toHaveTitle(/BasTrade/);

    const nav = page.getByRole("navigation", { name: /primary/i });
    for (const label of [
      "Home",
      "Symbols",
      "Positions",
      "Reports",
      "Settings",
      "Setup",
    ]) {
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

    // Home is the active route.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Home");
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
    await page.getByRole("link", { name: "Reports" }).click();
    await expect(page).toHaveURL(/\/reports$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reports");
  });
});
