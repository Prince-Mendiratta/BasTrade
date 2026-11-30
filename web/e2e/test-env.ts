// Shared env + constants for the Playwright e2e stack. The webServers and the
// global setup all run with these values so the operator that global-setup
// seeds is the same one the auth spec signs in as.
//
// SAFETY: this VM also runs the LIVE dashboard (:3000), the LIVE core (:8080)
// and an unrelated service (:8787). The e2e stack runs its own dev server and a
// MOCK core (e2e/mock-core.mjs) on separate ports, and refuses those (and 80 / 443, Caddy).

import { fileURLToPath } from "node:url";

const FORBIDDEN_PORTS = new Set([80, 443, 3000, 8080, 8787]);

function port(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : fallback;
  if (!Number.isInteger(n) || n <= 0 || n > 65_535) throw new Error(`${name} must be a TCP port`);
  if (FORBIDDEN_PORTS.has(n)) throw new Error(`${name}=${n} is a production port; pick another`);
  return n;
}

/** The e2e dev server's port (override with E2E_APP_PORT). */
export const APP_PORT = port("E2E_APP_PORT", 47613);
/** The mock core's port (override with E2E_CORE_PORT). */
export const CORE_PORT = port("E2E_CORE_PORT", 47614);

export const APP_URL = `http://127.0.0.1:${APP_PORT}`;
export const CORE_URL = `http://127.0.0.1:${CORE_PORT}`;

/** Absolute path to a dedicated e2e auth db (gitignored under data/). */
export const E2E_AUTH_DB = fileURLToPath(new URL("../data/e2e-auth.db", import.meta.url));

export const OPERATOR_EMAIL = "e2e-operator@bastrade.local";
export const OPERATOR_PASSWORD = "e2e-operator-password";
const CORE_PASSWORD = "e2e-core-password";

/** Env passed to the dev server (and used by global setup) for e2e runs. */
export const E2E_ENV: Record<string, string> = {
  BETTER_AUTH_SECRET: "e2e-better-auth-secret-e2e-better-auth-secret",
  BETTER_AUTH_URL: APP_URL,
  AUTH_DB_PATH: E2E_AUTH_DB,
  OPERATOR_EMAIL,
  OPERATOR_PASSWORD,
  // The server-only core client talks to the MOCK core, never the live one.
  CORE_BASE_URL: CORE_URL,
  CORE_DASHBOARD_PASSWORD: CORE_PASSWORD,
};

/** Env for the mock core process. */
export const MOCK_CORE_ENV: Record<string, string> = {
  E2E_CORE_PORT: String(CORE_PORT),
  CORE_DASHBOARD_PASSWORD: CORE_PASSWORD,
};
