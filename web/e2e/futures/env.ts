// Shared constants for the FUTURES Playwright stack (playwright.futures.config.ts): its own dev
// server + a REAL core (wireApp, exactly the production wiring) on a throwaway temp DB, against the
// hermetic mock SmartAPI — never Angel, never the live core / dashboard / DB.
//
// SAFETY: this VM runs the LIVE dashboard (:3000), the LIVE core (:8080) and an unrelated service
// (:8787). These ports are refused; the core launcher also refuses any DB outside the OS temp dir.

import { fileURLToPath } from "node:url";

const FORBIDDEN_PORTS = new Set([80, 443, 3000, 8080, 8787]);

function port(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : fallback;
  if (!Number.isInteger(n) || n <= 0 || n > 65_535) throw new Error(`${name} must be a TCP port`);
  if (FORBIDDEN_PORTS.has(n)) throw new Error(`${name}=${n} is a production port; pick another`);
  return n;
}

export const F_APP_PORT = port("E2E_F_APP_PORT", 47615);
export const F_CORE_PORT = port("E2E_F_CORE_PORT", 47616);
export const F_APP_URL = `http://127.0.0.1:${F_APP_PORT}`;
export const F_CORE_URL = `http://127.0.0.1:${F_CORE_PORT}`;

/** A dedicated auth db for this stack (gitignored under data/). */
export const F_AUTH_DB = fileURLToPath(new URL("../../data/e2e-futures-auth.db", import.meta.url));
export const F_STORAGE_STATE = fileURLToPath(new URL("../../test-results/.auth/futures-operator.json", import.meta.url));

export const F_OPERATOR_EMAIL = "e2e-futures@bastrade.local";
export const F_OPERATOR_PASSWORD = "e2e-futures-operator-password";
const F_CORE_PASSWORD = "e2e-futures-core-password";

export const F_APP_ENV: Record<string, string> = {
  BETTER_AUTH_SECRET: "e2e-futures-auth-secret-e2e-futures-auth-secret",
  BETTER_AUTH_URL: F_APP_URL,
  AUTH_DB_PATH: F_AUTH_DB,
  OPERATOR_EMAIL: F_OPERATOR_EMAIL,
  OPERATOR_PASSWORD: F_OPERATOR_PASSWORD,
  CORE_BASE_URL: F_CORE_URL,
  CORE_DASHBOARD_PASSWORD: F_CORE_PASSWORD,
};

export const F_CORE_ENV: Record<string, string> = {
  E2E_F_CORE_PORT: String(F_CORE_PORT),
  CORE_DASHBOARD_PASSWORD: F_CORE_PASSWORD,
  // The core's own config: a test instance, never prod defaults.
  BASTRADE_INSTANCE: "test",
  BIND_HOST: "127.0.0.1",
};
