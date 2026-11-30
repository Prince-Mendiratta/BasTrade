// Sign the operator in once for the futures stack and keep the session cookie.

import { test as setup, expect } from "@playwright/test";
import { F_OPERATOR_EMAIL, F_OPERATOR_PASSWORD, F_STORAGE_STATE } from "./env";

setup("authenticate the operator (futures stack)", async ({ page }) => {
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  await page.getByLabel(/email/i).fill(F_OPERATOR_EMAIL);
  await page.getByLabel(/password/i).fill(F_OPERATOR_PASSWORD);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
  await page.context().storageState({ path: F_STORAGE_STATE });
});
