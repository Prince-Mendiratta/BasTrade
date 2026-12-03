// MCX M0 — the margin probe CLI. ZERO RISK: it places NO order. See docs/runbooks/live-canary.md §7.
//
// Settles whether Angel's MCX order `quantity` is in UNITS (lots × lotsize) or LOTS, from Angel's
// margin calculator (margin/v1/batch) for one MCX contract at qty = lotsize, 1 and 2 × lotsize.
// Run it BEFORE the MCX canary; its verdict is the canary's --qty-unit.
//
// Usage:
//   # Dry run (the default): the in-process mock, no network, no credentials.
//   bun run scripts/mcx-margin-probe.ts [--simulate units|lots] [--nonmultiple reject|prorata|roundup] [--underlying CRUDEOILM] [--out DIR]
//   # Live (read-only calls to Angel: one FULL quote + the margin calculator):
//   bun run scripts/mcx-margin-probe.ts --live --confirm-live [--underlying CRUDEOILM] [--qtys 10,1,20]
//       [--products INTRADAY,CARRYFORWARD] [--point-value N] [--min-days-to-expiry 1] [--mint-session] [--out ./data/canary]
//
// Session: today's session from the trading DB (read-only), as the canary does. With none, it
// REFUSES unless --mint-session (a second TOTP login; not while the core is trading).
// Unknown flags are refused. A verdict needs CARRYFORWARD (no broker leverage) to be conclusive.
// Exit codes: 0 a verdict (units or lots) · 1 error · 2 refused · 5 inconclusive.

import { config } from "../src/config.ts";
import { generateSession } from "../src/broker/session.ts";
import { totp } from "../src/broker/totp.ts";
import { loadInstrumentResolver } from "../src/broker/instrumentMaster.ts";
import type { ScripMasterRow } from "../src/broker/instruments.ts";
import type { AngelSession } from "../src/store/repositories.ts";
import { lookupPublicIp, makeCapturingRest } from "../src/canary/io.ts";
import { chooseSession, type SessionChoice } from "../src/canary/liveSession.ts";
import { CanaryRefused } from "../src/canary/errors.ts";
import { MCX_DEFAULT_UNDERLYING, extractMcxFuturesRows } from "../src/canary/mcx.ts";
import {
  PROBE_PRODUCTS,
  checkProbeGuards,
  probeExitCode,
  runMarginProbe,
  runProbeDryRun,
  type MarginProbeOptions,
  type ProbeProduct,
} from "../src/canary/marginProbe.ts";

const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "live", "confirm-live", "underlying", "qtys", "products", "point-value", "min-days-to-expiry", "mint-session", "out", "simulate", "nonmultiple",
]);

function parseArgs(argv: readonly string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    // Review L2 — a typo must never silently change a run against Angel: unknown flags and stray
    // words are refused.
    if (!a.startsWith("--")) refuse(`unexpected argument "${a}" (flags start with --)`);
    const key = a.slice(2);
    if (!KNOWN_FLAGS.has(key)) refuse(`unknown flag --${key}`);
    const next = argv[i + 1];
    m.set(key, next !== undefined && !next.startsWith("--") ? (i += 1, next) : "true");
  }
  return m;
}

function refuse(message: string): never {
  console.error(`[probe] REFUSED: ${message}`);
  process.exit(2);
}

const num = (s: string | undefined): number | undefined => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  const log = (l: string): void => console.log(l);
  const live = args.has("live");
  const confirmLive = args.has("confirm-live");
  if (confirmLive && !live) refuse("--confirm-live is only meaningful with --live (both are needed to call Angel; neither = a dry run)");
  if (live && !confirmLive) refuse("--live calls Angel One (read-only: a quote and the margin calculator). Add --confirm-live too, or drop --live for a dry run");

  // Options shared by the dry run and the live run.
  const underlying = (args.get("underlying") ?? MCX_DEFAULT_UNDERLYING).toUpperCase();
  const probe: Partial<MarginProbeOptions> = { underlying };
  const qtysArg = args.get("qtys");
  if (qtysArg !== undefined) {
    const qtys = qtysArg.split(",").map((x) => Number(x.trim()));
    if (qtys.length === 0 || qtys.some((x) => !Number.isInteger(x) || x <= 0)) refuse(`--qtys must be a comma list of positive integers (got "${qtysArg}")`);
    probe.qtys = qtys;
  }
  const productsArg = args.get("products");
  if (productsArg !== undefined) {
    const products = productsArg.split(",").map((x) => x.trim().toUpperCase());
    if (products.length === 0 || products.some((p) => !PROBE_PRODUCTS.includes(p as ProbeProduct))) refuse(`--products must be a comma list of ${PROBE_PRODUCTS.join(", ")}`);
    probe.products = products as ProbeProduct[];
  }
  const pv = num(args.get("point-value"));
  if (args.has("point-value") && !(pv !== undefined && pv > 0)) refuse("--point-value must be a positive number (₹ per ₹1 move per lot)");
  if (pv !== undefined) probe.pointValue = pv;
  const mdte = num(args.get("min-days-to-expiry"));
  if (args.has("min-days-to-expiry") && !(mdte !== undefined && mdte >= 0)) refuse("--min-days-to-expiry must be ≥ 0");
  if (mdte !== undefined) probe.minDaysToExpiry = mdte;

  if (!live) {
    const simulate = args.get("simulate") ?? "units";
    if (simulate !== "units" && simulate !== "lots") refuse(`--simulate must be units or lots (got "${simulate}")`);
    const nonMultiple = args.get("nonmultiple") ?? "reject";
    if (nonMultiple !== "reject" && nonMultiple !== "prorata" && nonMultiple !== "roundup") refuse("--nonmultiple must be reject, prorata or roundup");
    const { report } = await runProbeDryRun({ simulate, nonMultiple, outDir: args.get("out") ?? "./data/canary/dry-run", log, probe });
    process.exit(probeExitCode(report));
  }

  // ── LIVE (read-only) ── every refusal below happens before any call to Angel.
  const { apiKey, clientCode, mpin, totpSecret } = config.angel;
  if (!apiKey || !clientCode) refuse("ANGEL_API_KEY / ANGEL_CLIENT_CODE are not set (run from the deployed checkout so .env is loaded)");
  try {
    await checkProbeGuards({ live: true, confirmLive, baseUrl: config.angel.restBaseUrl, publicIp: () => lookupPublicIp() });
  } catch (e) {
    if (e instanceof CanaryRefused) refuse(e.message);
    throw e;
  }

  let session: AngelSession;
  let choice: SessionChoice;
  try {
    choice = chooseSession({ dbPath: config.dbPath, mintSession: args.has("mint-session") });
  } catch (e) {
    if (e instanceof CanaryRefused) refuse(e.message.replace(/^refused: /, ""));
    throw e;
  }
  if (choice.kind === "reuse") {
    session = choice.session;
    log(`[probe] reusing today's session from ${config.dbPath} (generated ${session.generatedAt}; read-only)`);
  } else {
    if (!mpin || !totpSecret) refuse("--mint-session needs ANGEL_MPIN / ANGEL_TOTP_SECRET");
    log("[probe] minting an Angel session (TOTP login)…");
    const { rest: loginRest } = makeCapturingRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => "" });
    session = await generateSession(loginRest, clientCode, mpin, totp(totpSecret));
  }
  const s = session;

  let mcxRows: ScripMasterRow[] = [];
  await loadInstrumentResolver({
    url: config.angel.instrumentMasterUrl,
    cachePath: config.angel.instrumentMasterCachePath,
    onRows: (rows) => {
      mcxRows = extractMcxFuturesRows(rows, [underlying]);
    },
  });

  const { rest, captures } = makeCapturingRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => s.jwtToken });
  const report = await runMarginProbe(
    { live: true, confirmLive, baseUrl: config.angel.restBaseUrl, outDir: args.get("out") ?? "./data/canary", ...probe },
    {
      rest,
      captures,
      futuresRows: () => mcxRows,
      now: () => new Date(),
      publicIp: () => lookupPublicIp(),
      secrets: [s.jwtToken, s.feedToken, apiKey, clientCode, mpin, totpSecret],
      log,
    },
  );
  process.exit(probeExitCode(report));
}

main().catch((e) => {
  console.error(`[probe] unexpected failure: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
