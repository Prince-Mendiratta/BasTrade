import { defineConfig, devices } from "@playwright/test";
import { F_APP_ENV, F_APP_PORT, F_APP_URL, F_CORE_ENV, F_CORE_URL, F_STORAGE_STATE } from "./e2e/futures/env";

// Wave 2 F6 — the FUTURES e2e stack: its own dev server and a REAL core (wireApp on a temp DB,
// against the hermetic mock SmartAPI; e2e/futures/real-core.ts). Own ports — never the live
// dashboard (:3000), the live core (:8080) or :8787 — and never an existing server.
// The specs share one core (they create symbols and save settings), so they run in order, one worker.

export default defineConfig({
  testDir: "./e2e/futures",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? "github" : "list",
  globalSetup: "./e2e/futures/global-setup.ts",
  use: { baseURL: F_APP_URL, trace: "retain-on-failure" },
  projects: [
    { name: "futures-setup", testMatch: /futures\.setup\.ts$/ },
    {
      name: "futures",
      testMatch: /\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, storageState: F_STORAGE_STATE },
      dependencies: ["futures-setup"],
    },
  ],
  webServer: [
    {
      command: "bun e2e/futures/real-core.ts",
      // SIGTERM first so the launcher deletes its temp DB (it also sweeps old ones at start).
      gracefulShutdown: { signal: "SIGTERM", timeout: 2_000 },
      url: `${F_CORE_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: F_CORE_ENV,
    },
    {
      command: `npx vite dev --host 127.0.0.1 --port ${F_APP_PORT} --strictPort`,
      url: F_APP_URL,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
      env: F_APP_ENV,
    },
  ],
});
