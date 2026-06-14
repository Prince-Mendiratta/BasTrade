// Playwright setup project: sign the operator in through the real login form and
// persist the resulting session cookie so the authenticated specs can reuse it.

import { test as setup, expect } from "@playwright/test";
import { STORAGE_STATE } from "../playwright.config";
import { OPERATOR_EMAIL, OPERATOR_PASSWORD } from "./test-env";

setup("authenticate the operator", async ({ page }) => {
  await page.goto("/login");
  // Wait for hydration so the controlled inputs keep their typed values and the
  // submit handler is attached before we interact.
  await page.waitForLoadState("networkidle");

  await page.getByLabel(/email/i).fill(OPERATOR_EMAIL);
  await page.getByLabel(/password/i).fill(OPERATOR_PASSWORD);
  await page.getByRole("button", { name: /sign in/i }).click();

  // Successful sign-in lands on the authed shell (Home).
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();

  await page.context().storageState({ path: STORAGE_STATE });
});
