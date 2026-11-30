import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { APP_PORT, APP_URL, CORE_URL, E2E_ENV, MOCK_CORE_ENV } from "./e2e/test-env";

// Own ports (never the live dashboard's :3000) and a MOCK core — see e2e/test-env.ts.
const BASE_URL = APP_URL;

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
      testIgnore: /[\\/]futures[\\/]/,
    },
    // 2) Unauthenticated specs (login page, protected-route redirect).
    {
      name: "logged-out",
      testMatch: /\.guest\.spec\.ts$/,
      testIgnore: /[\\/]futures[\\/]/,
      use: { ...devices["Desktop Chrome"] },
    },
    // 3) Authenticated specs reuse the saved storage state.
    {
      name: "chromium",
      // e2e/futures/** runs in its own stack (playwright.futures.config.ts: a real core on a temp DB).
      testIgnore: [/\.guest\.spec\.ts$/, /[\\/]futures[\\/]/],
      use: { ...devices["Desktop Chrome"], storageState: STORAGE_STATE },
      dependencies: ["setup"],
    },
  ],
  // Never reuse an existing server: a stray process on the port must fail the run,
  // not silently become the system under test.
  webServer: [
    {
      command: "node e2e/mock-core.mjs",
      url: `${CORE_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: MOCK_CORE_ENV,
    },
    {
      command: `npx vite dev --host 127.0.0.1 --port ${APP_PORT} --strictPort`,
      url: BASE_URL,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
      env: E2E_ENV,
    },
  ],
});

export { STORAGE_STATE };
