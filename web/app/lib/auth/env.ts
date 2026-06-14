// Server-only environment configuration for the control-plane app.
//
// Every secret/config the app needs is read here from process.env so nothing is
// hardcoded and nothing leaks to the browser. This module must never be imported
// from client code — it reads secrets (auth secret, core dashboard password).

/** Throw a clear, actionable error when a required env var is missing. */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(
      `Missing required environment variable ${name}. ` +
        `Set it in web/.env (see web/.env.example).`,
    );
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

/** Absolute-ish path to the Better Auth SQLite store. Gitignored. */
export const AUTH_DB_PATH = optional("AUTH_DB_PATH", "data/auth.db");

/** Base URL the app is served from (Better Auth needs this for cookies/CSRF). */
export function authBaseURL(): string {
  return optional("BETTER_AUTH_URL", optional("APP_BASE_URL", "http://localhost:3000"));
}

/** The Better Auth signing secret (min 32 chars recommended). Required. */
export function authSecret(): string {
  return required("BETTER_AUTH_SECRET");
}

/** The single operator's seed credentials, read from env. Required for seeding. */
export function operatorCredentials(): { email: string; password: string; name: string } {
  return {
    email: required("OPERATOR_EMAIL"),
    password: required("OPERATOR_PASSWORD"),
    name: optional("OPERATOR_NAME", "Operator"),
  };
}

/** Base URL of the trading core the server-only client proxies to. */
export function coreBaseURL(): string {
  return optional("CORE_BASE_URL", "http://127.0.0.1:8080");
}

/** The core's dashboard password the server-only client logs in with. Required. */
export function coreDashboardPassword(): string {
  return required("CORE_DASHBOARD_PASSWORD");
}
