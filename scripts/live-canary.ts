// T0b / F0 — live canary CLI. See docs/runbooks/live-canary.md before running it for real.
//
// Places ONE far-from-market BUY LIMIT (1 share, or 1 NIFTY-futures lot), modifies it lower,
// cancels it, and saves a redacted fixture of everything Angel One sent back. ₹0 if nothing
// fills. Works without the trading server running: it reuses today's session from the DB if
// there is one (read-only), otherwise mints its own (TOTP login, as scripts/backtest-run.ts does).
//
// MCX M0 — `--mode mcx` (or `--exchange MCX`): 1 lot of the near-month MCX future (default
// CRUDEOILM), far LIMIT → modify → cancel, then a far SL-L, an off-tick and a below-band order, each
// closed in turn. `--qty-unit units|lots` is REQUIRED (no default): run scripts/mcx-margin-probe.ts
// first and pass its verdict. Window 09:15–22:30 IST Mon–Fri; run once by day and once after 20:00.
//
// Usage:
//   bun run scripts/live-canary.ts --dry-run [--mode equity|nfo|mcx] [--qty-unit units|lots] [--mock-unit units|lots] [--settle-ms 300] [--out DIR]
// Unknown flags are refused. A live run reuses today's session from the DB (read-only) and REFUSES
// without one unless --mint-session.
//
//   bun run scripts/live-canary.ts --mode equity --symbol SBIN [--product DELIVERY|INTRADAY] \
//       [--equity-pct 0.9] [--settle-ms 3000] [--out ./data/canary] [--mint-session] --confirm-live
//   bun run scripts/live-canary.ts --mode nfo [--underlying NIFTY] [--nfo-offset-pct 1.5] \
//       [--nfo-modify-offset-pct 1.75] [--settle-ms 3000] [--mint-session] --confirm-live
//   bun run scripts/live-canary.ts --mode mcx [--underlying CRUDEOILM] --qty-unit units|lots \
//       [--mcx-offset-pct N] [--mcx-sl-offset-pct N] \
//       [--mcx-skip sl,tick,band,positions] [--allow-bullion] [--point-value N] \
//       [--min-days-to-expiry 1] [--settle-ms 3000] [--mint-session] --confirm-live
//
// Exit codes: 0 ok · 1 error · 2 refused by a guard · 3 FILLED or an order left open (act now) ·
// 4 rejected by the broker/exchange (captured; nothing open) · 130 aborted (SIGINT/SIGTERM/SIGHUP;
// auto-cancelled and verified). Run it inside tmux: an SSH drop then cannot interrupt it.

import { config } from "../src/config.ts";
import { generateSession } from "../src/broker/session.ts";
import { totp } from "../src/broker/totp.ts";
import { loadInstrumentResolver } from "../src/broker/instrumentMaster.ts";
import { extractFuturesRows } from "../src/broker/futuresContracts.ts";
import type { ScripMasterRow } from "../src/broker/instruments.ts";
import type { AngelSession } from "../src/store/repositories.ts";
import {
  CanaryRefused,
  MCX_CHECK_NAMES,
  MIN_LIVE_SETTLE_MS,
  canaryExitCode,
  checkLiveGuards,
  runCanary,
  type CanaryMode,
  type CanaryOptions,
  type CanaryReport,
  type McxCheckName,
} from "../src/canary/canary.ts";
import { MCX_DEFAULT_UNDERLYING, extractMcxFuturesRows, type QtyUnit } from "../src/canary/mcx.ts";
import { chooseSession, type SessionChoice } from "../src/canary/liveSession.ts";
import { lookupPublicIp, makeCapturingRest, wsOrderUpdateTap } from "../src/canary/io.ts";
import { runDryRun } from "../src/canary/dryRun.ts";

const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "dry-run", "mode", "exchange", "symbol", "product", "equity-pct", "underlying", "nfo-offset-pct", "nfo-modify-offset-pct",
  "settle-ms", "out", "mint-session", "confirm-live", "qty-unit", "mock-unit", "mcx-offset-pct", "mcx-sl-offset-pct",
  "mcx-skip", "allow-bullion", "point-value", "min-days-to-expiry",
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

const num = (s: string | undefined): number | undefined => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * C1 — SIGINT (Ctrl-C), SIGTERM (kill / systemd) and SIGHUP (the SSH session dropped) all abort
 * the run the same way: cancel the canary order, verify the order book, exit 130. A second signal
 * force-quits without cleanup. Run it inside tmux so an SSH drop does not even send SIGHUP.
 */
function installAbortSignals(ac: AbortController): void {
  let count = 0;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      count += 1;
      if (count === 1) {
        safeErr(`[canary] ${sig} — cancelling the canary order and verifying the order book… (send it again to force-quit)`);
        ac.abort(sig); // N1 — the report and log name the actual signal
      } else {
        safeErr(`[canary] ${sig} again — forced exit. CHECK THE ANGEL ONE ORDER BOOK for a BTCANARY order NOW.`);
        process.exit(130);
      }
    });
  }
}

/** Writes that can never throw (after SIGHUP the terminal may be gone). */
function safeOut(line: string): void {
  try {
    console.log(line);
  } catch {
    /* terminal gone */
  }
}
function safeErr(line: string): void {
  try {
    console.error(line);
  } catch {
    /* terminal gone */
  }
}
process.stdout.on?.("error", () => {});
process.stderr.on?.("error", () => {});

function worst(reports: readonly CanaryReport[]): number {
  const codes = reports.map((r) => canaryExitCode(r.outcome.status));
  if (codes.includes(3)) return 3;
  return codes.find((c) => c !== 0) ?? 0;
}

function refuse(message: string): never {
  safeErr(`[canary] REFUSED: ${message}`);
  process.exit(2);
}

const EXCHANGE_MODE: Record<string, CanaryMode> = { NSE: "equity", NFO: "nfo", MCX: "mcx" };

/** The MCX-only options, validated (refuses on a bad value). */
function mcxOptions(args: Map<string, string>): Partial<CanaryOptions> {
  const o: Partial<CanaryOptions> = {};
  const pct = (flag: string, key: "mcxOffsetPct" | "mcxStopOffsetPct"): void => {
    if (!args.has(flag)) return;
    const v = num(args.get(flag));
    if (v === undefined) refuse(`--${flag} must be a number`);
    o[key] = v;
  };
  pct("mcx-offset-pct", "mcxOffsetPct");
  pct("mcx-sl-offset-pct", "mcxStopOffsetPct");
  const skip = args.get("mcx-skip");
  if (skip !== undefined) {
    const names = skip.split(",").map((x) => x.trim());
    if (names.some((n) => !MCX_CHECK_NAMES.includes(n as McxCheckName))) refuse(`--mcx-skip takes a comma list of ${MCX_CHECK_NAMES.join(", ")}`);
    o.mcxSkip = names as McxCheckName[];
  }
  if (args.has("allow-bullion")) o.allowBullion = true;
  if (args.has("point-value")) {
    const v = num(args.get("point-value"));
    if (!(v !== undefined && v > 0)) refuse("--point-value must be a positive number (₹ per ₹1 move per lot)");
    o.pointValue = v;
  }
  if (args.has("min-days-to-expiry")) {
    const v = num(args.get("min-days-to-expiry"));
    if (!(v !== undefined && v >= 0)) refuse("--min-days-to-expiry must be ≥ 0");
    o.minDaysToExpiry = v;
  }
  return o;
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  const log = safeOut;
  let modeArg = args.get("mode");
  if (modeArg !== undefined && modeArg !== "equity" && modeArg !== "nfo" && modeArg !== "mcx") refuse(`--mode must be equity, nfo or mcx (got "${modeArg}")`);
  const exchangeArg = args.get("exchange");
  if (exchangeArg !== undefined) {
    const m = EXCHANGE_MODE[exchangeArg.toUpperCase()];
    if (!m) refuse(`--exchange must be NSE, NFO or MCX (got "${exchangeArg}")`);
    if (modeArg !== undefined && modeArg !== m) refuse(`--exchange ${exchangeArg} and --mode ${modeArg} disagree`);
    modeArg = m;
  }
  const qtyUnitArg = args.get("qty-unit");
  if (qtyUnitArg !== undefined && qtyUnitArg !== "units" && qtyUnitArg !== "lots") {
    refuse(`--qty-unit must be units or lots (got "${qtyUnitArg}"); take it from scripts/mcx-margin-probe.ts`);
  }
  const settleMs = num(args.get("settle-ms"));
  const mcx = mcxOptions(args);
  const underlyingArg = args.get("underlying");

  if (args.has("dry-run")) {
    const modes: CanaryMode[] = modeArg ? [modeArg as CanaryMode] : ["equity", "nfo", "mcx"];
    const mockUnit = args.get("mock-unit");
    if (mockUnit !== undefined && mockUnit !== "units" && mockUnit !== "lots") refuse("--mock-unit must be units or lots");
    const dryAc = new AbortController();
    installAbortSignals(dryAc);
    const { reports } = await runDryRun({
      modes,
      outDir: args.get("out") ?? "./data/canary/dry-run",
      ...(settleMs !== undefined ? { settleMs } : {}),
      log,
      signal: dryAc.signal,
      qtyUnit: (qtyUnitArg as QtyUnit | undefined) ?? "units",
      ...(mockUnit ? { mockOptions: { mcx: { qtyUnit: mockUnit as QtyUnit } } } : {}),
      extra: { ...mcx, ...(underlyingArg && modes.length === 1 && modes[0] === "mcx" ? { underlying: underlyingArg } : {}) },
    });
    process.exit(worst(reports));
  }

  // ── LIVE ── every refusal below happens before any network call.
  const confirmLive = args.has("confirm-live");
  if (!confirmLive) refuse("this places a REAL order. Re-run with --confirm-live (or use --dry-run). See docs/runbooks/live-canary.md");
  if (!modeArg) refuse("--mode equity|nfo|mcx is required for a live run (one mode at a time)");
  const mode = modeArg as CanaryMode;
  if (mode === "mcx" && !qtyUnitArg) {
    refuse("--qty-unit units|lots is required for --mode mcx (there is no default). Run scripts/mcx-margin-probe.ts first and pass its verdict");
  }
  const symbol = args.get("symbol");
  if (mode === "equity" && !symbol) refuse("--symbol is required in equity mode (a cheap, liquid NSE stock with a 20% band)");
  if (settleMs !== undefined && settleMs < MIN_LIVE_SETTLE_MS) {
    refuse(`--settle-ms must be ≥ ${MIN_LIVE_SETTLE_MS} for a live run (getOrderBook allows 1 request/s)`);
  }
  const product = (args.get("product") ?? (mode === "mcx" ? "INTRADAY" : "DELIVERY")).toUpperCase();
  if (product !== "DELIVERY" && product !== "INTRADAY") refuse("--product must be DELIVERY or INTRADAY");
  if (mode === "mcx" && product !== "INTRADAY") refuse("the MCX canary is INTRADAY only (carry-forward stays disabled)");
  const underlying = (underlyingArg ?? (mode === "mcx" ? MCX_DEFAULT_UNDERLYING : "NIFTY")).toUpperCase();

  const { apiKey, clientCode, mpin, totpSecret } = config.angel;
  if (!apiKey || !clientCode) refuse("ANGEL_API_KEY / ANGEL_CLIENT_CODE are not set (run from the deployed checkout so .env is loaded)");

  // Window + static IP before touching Angel at all.
  try {
    await checkLiveGuards({ confirmLive, mode, now: () => new Date(), publicIp: () => lookupPublicIp() });
  } catch (e) {
    if (e instanceof CanaryRefused) refuse(e.message);
    throw e;
  }

  // Session: reuse today's (read-only DB); mint only with --mint-session (review L1).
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
    log(`[canary] reusing today's session from ${config.dbPath} (generated ${session.generatedAt}; read-only)`);
  } else {
    if (!mpin || !totpSecret) refuse("--mint-session needs ANGEL_MPIN / ANGEL_TOTP_SECRET");
    log("[canary] minting an Angel session (TOTP login)…");
    const { rest: loginRest } = makeCapturingRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => "" });
    session = await generateSession(loginRest, clientCode, mpin, totp(totpSecret));
  }
  const s = session;

  let futuresRows: ScripMasterRow[] = [];
  const resolver = await loadInstrumentResolver({
    url: config.angel.instrumentMasterUrl,
    cachePath: config.angel.instrumentMasterCachePath,
    onRows: (rows) => {
      // MCX: exch_seg "MCX" futures only (never the NCO rows that share the name).
      futuresRows = mode === "mcx" ? extractMcxFuturesRows(rows, [underlying]) : extractFuturesRows(rows, [underlying]);
    },
  });

  const ac = new AbortController();
  installAbortSignals(ac);

  const { rest, captures } = makeCapturingRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => s.jwtToken });
  const nfoOffset = num(args.get("nfo-offset-pct"));
  const nfoModify = num(args.get("nfo-modify-offset-pct"));
  const equityPct = num(args.get("equity-pct"));
  const report = await runCanary(
    {
      mode,
      confirmLive,
      dryRun: false,
      symbol,
      product: product as "DELIVERY" | "INTRADAY",
      ...(equityPct !== undefined ? { equityPct } : {}),
      underlying,
      ...(nfoOffset !== undefined ? { nfoOffsetPct: nfoOffset } : {}),
      ...(nfoModify !== undefined ? { nfoModifyOffsetPct: nfoModify } : {}),
      settleMs: settleMs ?? 3000,
      outDir: args.get("out") ?? "./data/canary",
      ...(mode === "mcx" ? { qtyUnit: qtyUnitArg as QtyUnit, ...mcx } : {}),
    },
    {
      rest,
      captures,
      orderUpdates: wsOrderUpdateTap({ url: config.angel.orderUpdateUrl, jwtToken: s.jwtToken, feedToken: s.feedToken, apiKey, clientCode }),
      resolveEquity: (sym) => resolver.resolve(sym),
      futuresRows: () => futuresRows,
      now: () => new Date(),
      publicIp: () => lookupPublicIp(),
      secrets: [s.jwtToken, s.feedToken, apiKey, clientCode, mpin, totpSecret],
      log,
      signal: ac.signal,
    },
  );
  process.exit(canaryExitCode(report.outcome.status));
}

main().catch((e) => {
  safeErr(`[canary] unexpected failure: ${e instanceof Error ? e.message : String(e)}`);
  safeErr("[canary] if an order was placed, CHECK THE ANGEL ONE ORDER BOOK for a BTCANARY order.");
  process.exit(1);
});
