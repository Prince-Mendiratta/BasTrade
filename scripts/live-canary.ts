// T0b / F0 — live canary CLI. See docs/runbooks/live-canary.md before running it for real.
//
// Places ONE far-from-market BUY LIMIT (1 share, or 1 NIFTY-futures lot), modifies it lower,
// cancels it, and saves a redacted fixture of everything Angel One sent back. ₹0 if nothing
// fills. Works without the trading server running: it reuses today's session from the DB if
// there is one (read-only), otherwise mints its own (TOTP login, as scripts/backtest-run.ts does).
//
// Usage:
//   bun run scripts/live-canary.ts --dry-run [--mode equity|nfo] [--settle-ms 300] [--out DIR]
//   bun run scripts/live-canary.ts --mode equity --symbol SBIN [--product DELIVERY|INTRADAY] \
//       [--equity-pct 0.9] [--settle-ms 3000] [--out ./data/canary] [--mint-session] --confirm-live
//   bun run scripts/live-canary.ts --mode nfo [--underlying NIFTY] [--nfo-offset-pct 1.5] \
//       [--nfo-modify-offset-pct 1.75] [--settle-ms 3000] [--mint-session] --confirm-live
//
// Exit codes: 0 ok · 1 error · 2 refused by a guard · 3 FILLED or an order left open (act now) ·
// 4 rejected by the broker/exchange (captured; nothing open) · 130 aborted (SIGINT/SIGTERM/SIGHUP;
// auto-cancelled and verified). Run it inside tmux: an SSH drop then cannot interrupt it.

import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { config } from "../src/config.ts";
import { generateSession } from "../src/broker/session.ts";
import { totp } from "../src/broker/totp.ts";
import { loadInstrumentResolver } from "../src/broker/instrumentMaster.ts";
import { extractFuturesRows, type FuturesMasterRow } from "../src/broker/futuresContracts.ts";
import { angelSessionRepo, type AngelSession } from "../src/store/repositories.ts";
import {
  CanaryRefused,
  MIN_LIVE_SETTLE_MS,
  canaryExitCode,
  checkLiveGuards,
  runCanary,
  type CanaryMode,
  type CanaryReport,
} from "../src/canary/canary.ts";
import { lookupPublicIp, makeCapturingRest, wsOrderUpdateTap } from "../src/canary/io.ts";
import { runDryRun } from "../src/canary/dryRun.ts";

function parseArgs(argv: readonly string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    m.set(a.slice(2), next !== undefined && !next.startsWith("--") ? (i += 1, next) : "true");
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

const IST_OFFSET_MS = 5.5 * 3600_000;
const istDay = (ms: number): string => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Today's session from the trading DB (read-only), or undefined. */
function reuseSession(dbPath: string): AngelSession | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const s = angelSessionRepo.get(db);
    if (s && istDay(Date.parse(s.generatedAt)) === istDay(Date.now())) return s;
  } catch {
    /* fall through to minting */
  } finally {
    db?.close();
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  const log = safeOut;
  const modeArg = args.get("mode");
  if (modeArg !== undefined && modeArg !== "equity" && modeArg !== "nfo") refuse(`--mode must be equity or nfo (got "${modeArg}")`);
  const settleMs = num(args.get("settle-ms"));

  if (args.has("dry-run")) {
    const modes: CanaryMode[] = modeArg ? [modeArg as CanaryMode] : ["equity", "nfo"];
    const dryAc = new AbortController();
    installAbortSignals(dryAc);
    const { reports } = await runDryRun({
      modes,
      outDir: args.get("out") ?? "./data/canary/dry-run",
      ...(settleMs !== undefined ? { settleMs } : {}),
      log,
      signal: dryAc.signal,
    });
    process.exit(worst(reports));
  }

  // ── LIVE ── every refusal below happens before any network call.
  const confirmLive = args.has("confirm-live");
  if (!confirmLive) refuse("this places a REAL order. Re-run with --confirm-live (or use --dry-run). See docs/runbooks/live-canary.md");
  if (!modeArg) refuse("--mode equity|nfo is required for a live run (one mode at a time)");
  const mode = modeArg as CanaryMode;
  const symbol = args.get("symbol");
  if (mode === "equity" && !symbol) refuse("--symbol is required in equity mode (a cheap, liquid NSE stock with a 20% band)");
  if (settleMs !== undefined && settleMs < MIN_LIVE_SETTLE_MS) {
    refuse(`--settle-ms must be ≥ ${MIN_LIVE_SETTLE_MS} for a live run (getOrderBook allows 1 request/s)`);
  }
  const product = (args.get("product") ?? "DELIVERY").toUpperCase();
  if (product !== "DELIVERY" && product !== "INTRADAY") refuse("--product must be DELIVERY or INTRADAY");

  const { apiKey, clientCode, mpin, totpSecret } = config.angel;
  if (!apiKey || !clientCode) refuse("ANGEL_API_KEY / ANGEL_CLIENT_CODE are not set (run from the deployed checkout so .env is loaded)");

  // Window + static IP before touching Angel at all.
  try {
    await checkLiveGuards({ confirmLive, now: () => new Date(), publicIp: () => lookupPublicIp() });
  } catch (e) {
    if (e instanceof CanaryRefused) refuse(e.message);
    throw e;
  }

  // Session: reuse today's (read-only DB), else mint.
  let session = args.has("mint-session") ? undefined : reuseSession(config.dbPath);
  if (session) {
    log(`[canary] reusing today's session from ${config.dbPath} (generated ${session.generatedAt})`);
  } else {
    if (!mpin || !totpSecret) refuse("no session today and ANGEL_MPIN / ANGEL_TOTP_SECRET are not set to mint one");
    log("[canary] minting an Angel session (TOTP login)…");
    const { rest: loginRest } = makeCapturingRest({ baseUrl: config.angel.restBaseUrl, apiKey, getJwt: () => "" });
    session = await generateSession(loginRest, clientCode, mpin, totp(totpSecret));
  }
  const s = session;

  let futuresRows: FuturesMasterRow[] = [];
  const resolver = await loadInstrumentResolver({
    url: config.angel.instrumentMasterUrl,
    cachePath: config.angel.instrumentMasterCachePath,
    onRows: (rows) => {
      futuresRows = extractFuturesRows(rows, [args.get("underlying") ?? "NIFTY"]);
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
      underlying: args.get("underlying") ?? "NIFTY",
      ...(nfoOffset !== undefined ? { nfoOffsetPct: nfoOffset } : {}),
      ...(nfoModify !== undefined ? { nfoModifyOffsetPct: nfoModify } : {}),
      settleMs: settleMs ?? 3000,
      outDir: args.get("out") ?? "./data/canary",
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
