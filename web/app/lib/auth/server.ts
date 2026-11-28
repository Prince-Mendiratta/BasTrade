// Better Auth server instance for the control-plane (server-only).
//
// Single-operator email+password auth backed by a dedicated SQLite store
// (web/data/auth.db, gitignored) — entirely separate from the trading core's
// own database. This module must NOT be imported from client code; it only runs
// on the server (route handlers, server functions, the seed script) and tests.
//
// We use `better-sqlite3` (not `bun:sqlite`) deliberately: the prod server runs
// under Bun, but `vite dev`'s SSR module runner evaluates server code under
// Node, which cannot import the `bun:` scheme. better-sqlite3 works under both,
// so login works in dev and in production with one code path.

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { AUTH_DB_PATH, authBaseURL, authSecret } from "./env";

export interface CreateAuthOptions {
  /** A better-sqlite3 Database instance (file-backed for the app, ":memory:" in tests). */
  database: Database.Database;
  /** The HMAC signing secret. */
  secret: string;
  /** The app's base URL (used for cookie domain + CSRF origin checks). */
  baseURL: string;
}

/**
 * Build a Better Auth instance. Kept as a factory (rather than a single module
 * singleton) so tests can inject an in-memory database and a fixed secret.
 *
 * Sign-ups are NOT disabled here — the seed path calls `signUpEmail` directly on
 * the server. The HTTP surface that *is* reachable from the browser disables the
 * sign-up endpoint at the route handler (see routes/api/auth.$.ts), so the only
 * way an account is created is the operator seed.
 */
export function createAuth(opts: CreateAuthOptions) {
  return betterAuth({
    appName: "BasTrade Control Plane",
    database: opts.database,
    secret: opts.secret,
    baseURL: opts.baseURL,
    emailAndPassword: {
      enabled: true,
      // The operator is seeded directly; no verification email infrastructure.
      requireEmailVerification: false,
      // Min length matches Better Auth's default; documented in .env.example.
      minPasswordLength: 8,
    },
    session: {
      // 12h, mirroring the core's session lifetime, so both lanes expire together.
      expiresIn: 60 * 60 * 12,
      updateAge: 60 * 60,
    },
    advanced: {
      // Honour HTTPS-only cookies in production (behind Caddy/TLS) while keeping
      // local plain-HTTP dev working.
      useSecureCookies: process.env.NODE_ENV === "production",
    },
    // Automatically attach Set-Cookie headers to TanStack Start responses when
    // server-side auth calls (signInEmail / signOut) set cookies.
    plugins: [tanstackStartCookies()],
  });
}

/** A Better Auth instance as returned by {@link createAuth}. */
export type Auth = ReturnType<typeof createAuth>;

/**
 * Apply (idempotently) the Better Auth schema — user/session/account/verification
 * tables — to the instance's database. Safe to call on every server boot: it only
 * runs the migrations that have not yet been applied.
 */
export async function applyAuthSchema(auth: Auth): Promise<void> {
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
}

export interface SeedOperatorInput {
  email: string;
  password: string;
  name?: string;
}

export interface SeedOperatorResult {
  /** True if the operator account was created by this call; false if it already existed. */
  created: boolean;
  email: string;
}

/**
 * Create the single operator account from the supplied credentials if (and only
 * if) it does not already exist. Idempotent: re-running it is a no-op and never
 * overwrites an existing password. Returns whether it created the account.
 */
export async function seedOperator(
  auth: Auth,
  input: SeedOperatorInput,
): Promise<SeedOperatorResult> {
  const ctx = await auth.$context;
  const existing = await ctx.internalAdapter.findUserByEmail(input.email);
  if (existing) {
    return { created: false, email: input.email };
  }

  await auth.api.signUpEmail({
    body: {
      email: input.email,
      password: input.password,
      name: input.name ?? "Operator",
    },
  });
  return { created: true, email: input.email };
}

let cachedAuth: Auth | null = null;

/**
 * The app's singleton Better Auth instance, built from env + the file-backed
 * SQLite store. Lazily constructed so importing this module for its types/factory
 * never touches the filesystem or env until the server actually needs auth.
 */
export function getAuth(): Auth {
  if (cachedAuth) return cachedAuth;
  // Ensure the data/ directory exists before opening the SQLite file.
  mkdirSync(dirname(AUTH_DB_PATH), { recursive: true });
  cachedAuth = createAuth({
    database: new Database(AUTH_DB_PATH),
    secret: authSecret(),
    baseURL: authBaseURL(),
  });
  return cachedAuth;
}
