// Authenticated auth behaviour: an authed operator reaches the shell, and the
// account-menu sign-out clears the session and returns to /login.

import { test, expect } from "@playwright/test";
import { OPERATOR_EMAIL, OPERATOR_PASSWORD } from "./test-env";

test.describe("auth — signed in", () => {
  test("authed operator sees the shell and their email in the account menu", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();

    await page.getByRole("button", { name: /account menu/i }).click();
    // Wait for the dropdown to open, then find the operator email inside it.
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByText(OPERATOR_EMAIL)).toBeVisible();
  });
});

// Sign-out REVOKES the session server-side, so it must not use the shared stored
// session the other (parallel) specs rely on — it signs in on its own first.
test.describe("auth — sign out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("sign-out clears the session and returns to /login", async ({ page }) => {
    await page.goto("/login");
    await page.waitForLoadState("networkidle");
    await page.getByLabel(/email/i).fill(OPERATOR_EMAIL);
    await page.getByLabel(/password/i).fill(OPERATOR_PASSWORD);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();

    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: /account menu/i }).click();
    await page.getByRole("menuitem", { name: /sign out/i }).click();

    await expect(page).toHaveURL(/\/login/);

    // Session is gone: a protected route now bounces back to /login.
    await page.goto("/positions");
    await expect(page).toHaveURL(/\/login\?redirect=%2Fpositions/);
  });
});
