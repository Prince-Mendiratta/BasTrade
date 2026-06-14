// Unauthenticated (guest) auth behaviour: the login page renders, protected
// routes bounce to /login, and a wrong password shows an inline error.

import { test, expect } from "@playwright/test";
import { OPERATOR_EMAIL } from "./test-env";

test.describe("auth — logged out", () => {
  test("renders the split-screen login page", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1, name: /sign in/i })).toBeVisible();
    await expect(page.getByLabel(/email/i)).toBeVisible();
    await expect(page.getByLabel(/password/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /sign in/i })).toBeEnabled();
  });

  test("redirects a protected route to /login", async ({ page }) => {
    await page.goto("/positions");
    await expect(page).toHaveURL(/\/login\?redirect=%2Fpositions/);
    await expect(page.getByRole("heading", { level: 1, name: /sign in/i })).toBeVisible();
  });

  test("shows an error for a wrong password", async ({ page }) => {
    await page.goto("/login");
    // Wait for hydration so controlled inputs retain values + handler is bound.
    await page.waitForLoadState("networkidle");
    await page.getByLabel(/email/i).fill(OPERATOR_EMAIL);
    await page.getByLabel(/password/i).fill("definitely-wrong");
    await page.getByRole("button", { name: /sign in/i }).click();

    await expect(page.getByRole("alert")).toBeVisible();
    // Still on the login page (not navigated away).
    await expect(page).toHaveURL(/\/login/);
  });
});
