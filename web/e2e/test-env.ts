// Shared env + constants for the Playwright e2e stack. The webServer and the
// global setup both run with these values so the operator that global-setup
// seeds is the same one the auth spec signs in as.

import { fileURLToPath } from "node:url";

/** Absolute path to a dedicated e2e auth db (gitignored under data/). */
export const E2E_AUTH_DB = fileURLToPath(new URL("../data/e2e-auth.db", import.meta.url));

export const OPERATOR_EMAIL = "e2e-operator@bastrade.local";
export const OPERATOR_PASSWORD = "e2e-operator-password";

/** Env passed to the dev server (and used by global setup) for e2e runs. */
export const E2E_ENV: Record<string, string> = {
  BETTER_AUTH_SECRET: "e2e-better-auth-secret-e2e-better-auth-secret",
  BETTER_AUTH_URL: "http://127.0.0.1:3000",
  AUTH_DB_PATH: E2E_AUTH_DB,
  OPERATOR_EMAIL,
  OPERATOR_PASSWORD,
  // The core is not exercised by these specs, but the var must be present so the
  // env reader does not throw if a core proxy is touched.
  CORE_BASE_URL: "http://127.0.0.1:8080",
  CORE_DASHBOARD_PASSWORD: "e2e-core-password",
};
