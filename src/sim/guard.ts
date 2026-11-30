// Wave 2 T1 — the SIM-TIME GUARD. Simulated time must never be active in a process that could
// reach Angel One, production, the production database or the production caches.
//
// The rule is an ALLOWLIST, not a denylist: every Angel endpoint the core reads from the env must be
// SET (unset means the production default in src/config.ts) and must point at a LOOPBACK host on a
// port that is not one of the VM's production ports. The instance must be "test" or "dev"
// (BASTRADE_INSTANCE unset = "prod", fail-safe). The DB, the scrip-master cache, the HTTP port and
// (when recording) the recordings dir must be explicit and not the production defaults; the port is
// parsed as config.ts parses it (no alias of 8080 slips through), BIND_HOST must be loopback, and no
// alerting integration (TELEGRAM_*, HEALTHCHECKS*) may be configured.
//
// Used by the core's preload (src/sim/clockPreload.ts — the ONLY place sim time is switched on),
// by scripts/angel-sim.ts and by scripts/sim-run.ts before anything is started.

import { resolve } from "node:path";
import { blockedInTests, isAngelHost, isProdHost, normaliseHost, PROD_IP } from "../util/netTarget.ts";
import { instanceFromEnv } from "../config.ts";

/** The env vars that name an Angel endpoint (their src/config.ts defaults are production). */
export const ANGEL_URL_VARS = ["ANGEL_REST_BASE_URL", "ANGEL_WS_URL", "ANGEL_ORDER_UPDATE_URL", "ANGEL_INSTRUMENT_MASTER_URL"] as const;

/** Ports that must never be the sim core's own listener (the core, Caddy, the dashboard, a VM service). */
export const PRODUCTION_PORTS: ReadonlySet<string> = new Set(["8080", "80", "443", "3000", "8787"]);

const isLoopbackHost = (h: string): boolean => {
  const host = normaliseHost(h);
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
};

/** Why `raw` is not a safe sim endpoint, or null when it is. */
export function simEndpointProblem(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "") return "unset (the default is the production Angel URL)";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (isAngelHost(u.hostname)) return "is Angel One";
  if (isProdHost(u.hostname) || normaliseHost(u.hostname) === PROD_IP) return "is production";
  if (!isLoopbackHost(u.hostname)) return "is not a loopback host (the angel-sim runs on 127.0.0.1)";
  if (blockedInTests(raw) !== null) return "uses a production port";
  return null;
}

/**
 * A safe sim port: parsed the way src/config.ts parses PORT (`Number(...)`), so every alias of a
 * production port ("08080", "0x1F90", "8080.0", " 8080") is caught. An integer 1024–65535 that is not
 * in PRODUCTION_PORTS, else null.
 */
export function parseSafePort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return null;
  if (PRODUCTION_PORTS.has(String(n))) return null;
  return n;
}

/** BIND_HOST values the sim core may listen on (unset = src/config.ts's 127.0.0.1 default). */
const LOOPBACK_BIND = new Set(["127.0.0.1", "::1"]);

/** Alerting integrations that must never fire from a practice session (R4: Telegram, Healthchecks.io). */
const ALERTING_ENV_RE = /^(TELEGRAM_|HEALTHCHECKS)/i;

const isProdDbPath = (p: string): boolean => /(^|[\\/])data[\\/]bastrade\.db$/.test(resolve(p)) || resolve(p) === resolve("./data/bastrade.db");

/** Every reason this environment must not run on simulated time (empty = safe). */
export function simSafetyViolations(env: Record<string, string | undefined>): string[] {
  const v: string[] = [];
  if (instanceFromEnv(env.BASTRADE_INSTANCE) === "prod") {
    v.push(`BASTRADE_INSTANCE must be "test" or "dev" (got ${JSON.stringify(env.BASTRADE_INSTANCE ?? null)}; unset = prod)`);
  }
  for (const key of ANGEL_URL_VARS) {
    const p = simEndpointProblem(env[key]);
    if (p) v.push(`${key} ${p}`);
  }
  const db = env.DB_PATH?.trim();
  if (!db) v.push("DB_PATH must be set explicitly (the default is the production DB)");
  else if (db !== ":memory:" && isProdDbPath(db)) v.push(`DB_PATH ${db} is the production database`);
  const cache = env.ANGEL_INSTRUMENT_MASTER_CACHE_PATH?.trim();
  if (!cache) v.push("ANGEL_INSTRUMENT_MASTER_CACHE_PATH must be set explicitly (the default is the production cache)");
  else if (/(^|[\\/])data[\\/]scripmaster\.json$/.test(resolve(cache))) v.push(`ANGEL_INSTRUMENT_MASTER_CACHE_PATH ${cache} is the production cache`);
  const port = env.PORT;
  if (port === undefined || port.trim() === "") v.push("PORT must be set explicitly (the default 8080 is the production core)");
  else if (parseSafePort(port) === null) v.push(`PORT ${JSON.stringify(port)} must be an integer 1024–65535 that is not a production port (8080 / 80 / 443 / 3000 / 8787, in any spelling)`);
  // Untrimmed: config.ts hands BIND_HOST to Bun.serve as-is, so " 127.0.0.1" is NOT what it looks like.
  if (env.BIND_HOST !== undefined && !LOOPBACK_BIND.has(env.BIND_HOST)) {
    v.push(`BIND_HOST ${JSON.stringify(env.BIND_HOST)} must be loopback (unset, 127.0.0.1 or ::1)`);
  }
  for (const key of Object.keys(env)) {
    if (ALERTING_ENV_RE.test(key) && env[key] !== undefined) v.push(`${key} is set: alerting integrations must not run in a practice session`);
  }
  const recording = env.RECORDER_ENABLED === "1" || env.RECORDER_ENABLED?.toLowerCase() === "true";
  if (recording) {
    const dir = env.RECORDER_DIR?.trim();
    if (!dir || /(^|[\\/])data[\\/]recordings[\\/]?$/.test(resolve(dir))) {
      v.push("RECORDER_DIR must be an explicit non-production dir when RECORDER_ENABLED is on");
    }
  }
  return v;
}

/** Throw (listing every violation) unless the environment is safe for simulated time. */
export function assertSimSafe(env: Record<string, string | undefined>): void {
  const v = simSafetyViolations(env);
  if (v.length > 0) throw new Error(`sim clock refused — this environment could reach production:\n  - ${v.join("\n  - ")}`);
}
