import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { E2E_ENV } from "./e2e/test-env";

const PORT = 3000;
const BASE_URL = `http://127.0.0.1:${PORT}`;

/** Where the authenticated browser state (cookies) is cached between projects. */
const STORAGE_STATE = fileURLToPath(new URL("./test-results/.auth/operator.json", import.meta.url));

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? "github" : "list",
  // Seed the operator account into a clean e2e auth db before any test runs.
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
  },
  projects: [
    // 1) Sign in once and persist the session cookie for the authed specs.
    {
      name: "setup",
      testMatch: /auth\.setup\.ts$/,
    },
    // 2) Unauthenticated specs (login page, protected-route redirect).
    {
      name: "logged-out",
      testMatch: /\.guest\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"] },
    },
    // 3) Authenticated specs reuse the saved storage state.
    {
      name: "chromium",
      testIgnore: /\.guest\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"], storageState: STORAGE_STATE },
      dependencies: ["setup"],
    },
  ],
  webServer: {
    command: "bun run dev",
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: E2E_ENV,
  },
});

export { STORAGE_STATE };
