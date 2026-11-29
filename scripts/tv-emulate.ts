#!/usr/bin/env bun
// tv-emulate — a synthetic TradingView alert sender (v2 Wave 2, Batch T0).
//
// Renders the checked-in alert template (contracts/tv-alert.{buy,sell}.json) EXACTLY the way
// TradingView does and POSTs it to a BasTrade webhook, then checks what TradingView itself
// would check: HTTP 200 within 3 s. It prints the latency, the decision and the `x-trace-id`,
// and with --follow fetches the alert's trace timeline from the core API.
//
// Usage (see docs/specs/tradingview-alert-setup.md → "Testing without TradingView"):
//
//   TV_EMULATE_SECRET=… bun scripts/tv-emulate.ts --one --symbol RELIANCE --action BUY --price 1245.25
//   … --duplicate   --symbol … --action … --price …   same body twice → 2nd is SKIP duplicate
//   … --bad-secret  --symbol … --action … --price …   wrong secret   → SKIP bad_secret
//   … --text-plain  --symbol … --action … --price …   script.pine's plain-text message → 400 invalid_json
//   … --csv <List-of-Trades.csv> --symbol KALYANKJIL [--speed 60|max] [--sides both|long|short] [--dry-run]
//
//   Common: --url <webhook url> (default http://127.0.0.1:8799/webhook) · --bar-time <ISO>
//           --interval <tf, text-plain only> · --follow [--core-url <origin>] · --secret-file <path>
//           --i-know-this-is-prod
//
// SAFETY
//   • Production targets — the public host, the static IP, and loopback :8080 (where the
//     production core daemon binds on the VM) — are refused unless --i-know-this-is-prod is given.
//     --dry-run never sends, so it is always allowed.
//   • Before any POST, GET <origin>/health must answer {"service":"bastrade"}, so a wrong port
//     or an unrelated local service never receives an alert body.
//   • The webhook secret comes ONLY from $TV_EMULATE_SECRET or --secret-file; a --secret flag on
//     argv is refused (argv leaks into shell history and `ps`). The secret is never printed: the
//     printed body is rendered with "***", and every output line is scrubbed as a backstop.
//   • --follow reads the dashboard password from $CORE_DASHBOARD_PASSWORD (or $DASHBOARD_PASSWORD).
//
// FIDELITY LIMITS: the source IP is not one of TradingView's, and TradingView's own delivery
// delays/failures are not reproduced. In --csv mode `{{time}}` is the List-of-Trades entry time
// (TradingView's fill time), which is close to — but not exactly — the signal bar's open time.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTradeList, type SideFilter } from "../src/backtest/ingest.ts";

// ── The contract ─────────────────────────────────────────────────────────────────────────────

/** The literal the trader replaces with the real webhook secret in the alert dialog. */
export const SECRET_PLACEHOLDER = "PASTE-YOUR-WEBHOOK-SECRET-HERE";

const REPO_ROOT = join(import.meta.dir, "..");
const CONTRACT_DIR = join(REPO_ROOT, "contracts");
const PINE_PATH = join(REPO_ROOT, "script.pine");

export type Action = "BUY" | "SELL";

/** Path of the checked-in alert template for an action (Condition 3 = BUY, Condition 4 = SELL). */
export function templatePath(action: Action): string {
  return join(CONTRACT_DIR, action === "BUY" ? "tv-alert.buy.json" : "tv-alert.sell.json");
}

/** The raw template text (NOT valid JSON until rendered: `{{close}}` is unquoted). */
export function loadTemplate(action: Action): string {
  return readFileSync(templatePath(action), "utf8");
}

/** TradingView's `{{time}}` / `{{timenow}}` format: UTC, whole seconds, `yyyy-MM-ddTHH:mm:ssZ`. */
export function formatTvTime(d: Date): string {
  const ms = d.getTime();
  if (!Number.isFinite(ms)) throw new Error(`formatTvTime: invalid date`);
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * TradingView's `{{close}}`: a plain fixed-point decimal (never exponent notation). NSE ticks
 * are 0.05, so two decimals is exact for equities; pass more for finer instruments.
 */
export function formatTvPrice(n: number, decimals = 2): string {
  if (!Number.isFinite(n)) throw new Error(`formatTvPrice: not a finite number`);
  return n.toFixed(decimals);
}

export interface TvVars {
  ticker: string;
  close: number;
  /** The signal bar's time → `{{time}}`. */
  time: Date;
  /** When the alert fired → `{{timenow}}`. */
  timenow: Date;
  /** `{{interval}}` (Pine plain-text messages use it). Default "5". */
  interval?: string;
  /** `{{exchange}}`. Default "NSE". */
  exchange?: string;
  /** Replaces {@link SECRET_PLACEHOLDER}; omitted = leave the placeholder (as an unedited alert). */
  secret?: string;
  /** Decimals for `{{close}}` (default 2). */
  decimals?: number;
}

/**
 * Substitute TradingView placeholders the way TradingView does. Unknown placeholders are left
 * verbatim. Plain string replacement — the output is exactly the template with values spliced in.
 */
export function renderTvTemplate(template: string, v: TvVars): string {
  const values: Record<string, string> = {
    ticker: v.ticker,
    close: formatTvPrice(v.close, v.decimals ?? 2),
    time: formatTvTime(v.time),
    timenow: formatTvTime(v.timenow),
    interval: v.interval ?? "5",
    exchange: v.exchange ?? "NSE",
  };
  let out = template.replace(/\{\{([a-z_]+)\}\}/g, (whole, name: string) => values[name] ?? whole);
  if (v.secret !== undefined) out = out.split(SECRET_PLACEHOLDER).join(v.secret);
  return out;
}

export interface PineAlertMessage {
  kind: "alertcondition" | "alert";
  title: string | null;
  message: string;
}

const PINE_STR = String.raw`"((?:[^"\\]|\\.)*)"`;

/** Extract every `alertcondition(..., title="…", message="…")` and `alert("…")` string. */
export function extractPineAlertMessages(pine: string): PineAlertMessage[] {
  // Drop `//` comments so commented-out alerts don't count (Pine strings never contain `//` here).
  const src = pine
    .split("\n")
    .map((l) => l.replace(/^\s*\/\/.*$/, ""))
    .join("\n");
  const out: PineAlertMessage[] = [];
  const starts = [...src.matchAll(/\balertcondition\s*\(/g)].map((m) => m.index ?? 0);
  for (let i = 0; i < starts.length; i++) {
    const seg = src.slice(starts[i], starts[i + 1] ?? src.length);
    const msg = new RegExp(String.raw`\bmessage\s*=\s*` + PINE_STR).exec(seg);
    if (!msg) continue;
    const title = new RegExp(String.raw`\btitle\s*=\s*` + PINE_STR).exec(seg);
    out.push({ kind: "alertcondition", title: title?.[1] ?? null, message: msg[1] ?? "" });
  }
  for (const m of src.matchAll(new RegExp(String.raw`\balert\s*\(\s*` + PINE_STR, "g"))) {
    out.push({ kind: "alert", title: null, message: m[1] ?? "" });
  }
  return out;
}

/** script.pine's CURRENT plain-text message for Condition 3 (BUY) / Condition 4 (SELL). */
export function pinePlainTextMessage(action: Action, pine = readFileSync(PINE_PATH, "utf8")): string {
  const want = action === "BUY" ? "Breakout Retest Confirmed" : "Breakdown Retest Confirmed";
  const m = extractPineAlertMessages(pine).find((x) => x.title?.includes(want));
  if (!m) throw new Error(`script.pine has no alertcondition titled "*${want}*"`);
  return m.message;
}

// ── CLI options ──────────────────────────────────────────────────────────────────────────────

export class UsageError extends Error {}

export type Mode = "one" | "duplicate" | "bad-secret" | "text-plain" | "csv";

export interface EmulatorOptions {
  mode: Mode;
  url: string;
  symbol: string;
  action: Action;
  price: number;
  /** Explicit `{{time}}` (ISO). Default: now, to the second. */
  barTime?: string;
  interval: string;
  csv?: string;
  /** Wall-clock speed-up for --csv (1 = real time). Infinity = back to back ("max"). */
  speed: number;
  sides: SideFilter;
  dryRun: boolean;
  follow: boolean;
  coreUrl?: string;
  secretFile?: string;
  iKnowThisIsProd: boolean;
}

export const DEFAULT_URL = "http://127.0.0.1:8799/webhook";

const MODE_FLAGS: Record<string, Mode> = {
  "--one": "one",
  "--duplicate": "duplicate",
  "--bad-secret": "bad-secret",
  "--text-plain": "text-plain",
};

export function parseArgs(argv: readonly string[]): EmulatorOptions {
  const modes: Mode[] = [];
  const o: Omit<EmulatorOptions, "mode"> = {
    url: DEFAULT_URL,
    symbol: "RELIANCE",
    action: "BUY",
    price: 1245.25,
    interval: "5",
    speed: 1,
    sides: "both",
    dryRun: false,
    follow: false,
    iKnowThisIsProd: false,
  };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--secret" || a.startsWith("--secret=")) {
      throw new UsageError(
        "refusing a secret on argv (it leaks into shell history and ps). Use $TV_EMULATE_SECRET or --secret-file <path>.",
      );
    }
    const mode = MODE_FLAGS[a];
    if (mode) {
      modes.push(mode);
      continue;
    }
    switch (a) {
      case "--csv":
        modes.push("csv");
        o.csv = value(i++, a);
        break;
      case "--url":
        o.url = value(i++, a);
        break;
      case "--symbol":
        o.symbol = value(i++, a);
        break;
      case "--action": {
        const v = value(i++, a).trim().toUpperCase();
        if (v !== "BUY" && v !== "SELL") throw new UsageError(`--action must be BUY or SELL`);
        o.action = v;
        break;
      }
      case "--price": {
        const v = Number(value(i++, a));
        if (!Number.isFinite(v) || v <= 0) throw new UsageError(`--price must be a positive number`);
        o.price = v;
        break;
      }
      case "--bar-time": {
        const v = value(i++, a);
        if (!Number.isFinite(Date.parse(v))) throw new UsageError(`--bar-time must be an ISO date-time`);
        o.barTime = v;
        break;
      }
      case "--interval":
        o.interval = value(i++, a);
        break;
      case "--speed": {
        const raw = value(i++, a);
        const v = raw === "max" ? Number.POSITIVE_INFINITY : Number(raw);
        if (!(v > 0) || Number.isNaN(v)) throw new UsageError(`--speed must be > 0 (or "max")`);
        o.speed = v;
        break;
      }
      case "--sides": {
        const v = value(i++, a);
        if (v !== "both" && v !== "long" && v !== "short") throw new UsageError(`--sides must be both|long|short`);
        o.sides = v;
        break;
      }
      case "--dry-run":
        o.dryRun = true;
        break;
      case "--follow":
        o.follow = true;
        break;
      case "--core-url":
        o.coreUrl = value(i++, a);
        break;
      case "--secret-file":
        o.secretFile = value(i++, a);
        break;
      case "--i-know-this-is-prod":
        o.iKnowThisIsProd = true;
        break;
      default:
        throw new UsageError(`unknown argument: ${a}`);
    }
  }
  if (modes.length !== 1) {
    throw new UsageError("pick exactly one mode: --one | --duplicate | --bad-secret | --text-plain | --csv <file>");
  }
  try {
    new URL(o.url);
  } catch {
    throw new UsageError(`--url is not a URL`);
  }
  return { mode: modes[0]!, ...o };
}

// ── Safety ───────────────────────────────────────────────────────────────────────────────────

const PROD_HOSTS = new Set(["bastrade.princem.si", "20.219.30.202"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0"]);
/** The production core daemon binds 127.0.0.1:8080 on the VM (docs/deploy/Caddyfile). */
const PROD_LOOPBACK_PORT = "8080";

/** True if a URL points at production (the public host/IP, or the VM's core daemon port). */
export function isProductionUrl(raw: string): boolean {
  const u = new URL(raw);
  const host = u.hostname.toLowerCase();
  if (PROD_HOSTS.has(host)) return true;
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return LOOPBACK.has(host) && port === PROD_LOOPBACK_PORT;
}

/** GET <origin>/health and require `{ service: "bastrade" }`; throws otherwise. */
async function assertBasTrade(doFetch: typeof fetch, webhookUrl: string): Promise<void> {
  const health = `${new URL(webhookUrl).origin}/health`;
  let body: unknown;
  try {
    const res = await doFetch(health, { method: "GET", signal: AbortSignal.timeout(3000) });
    body = await res.json().catch(() => null);
  } catch (e) {
    throw new Error(`${health} is unreachable (${e instanceof Error ? e.message : String(e)}); nothing sent`);
  }
  const service = body && typeof body === "object" ? (body as Record<string, unknown>).service : undefined;
  if (service !== "bastrade") {
    throw new Error(`${health} did not answer {"service":"bastrade"}: not a BasTrade server; nothing sent`);
  }
}

// ── Running ──────────────────────────────────────────────────────────────────────────────────

export interface EmulatorDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** TradingView cancels a webhook after 3 s. */
  budgetMs?: number;
}

export interface SendResult {
  label: string;
  status: number;
  latencyMs: number;
  traceId: string | null;
  json: unknown;
  ok: boolean;
  timeline?: unknown;
}

export interface PlannedSend {
  action: Action;
  barTime: string;
  price: number;
  /** Wall-clock offset from the first send, after --speed. */
  offsetMs: number;
}

export interface EmulatorReport {
  ok: boolean;
  sends: SendResult[];
  planned: PlannedSend[];
  failures: string[];
}

/** What a mode expects back from the server. */
type Expect = (status: number, json: Record<string, unknown>) => string | null;
const expect200: Expect = (status) => (status === 200 ? null : `expected HTTP 200, got ${status}`);
const expectSkip =
  (reason: string): Expect =>
  (status, json) =>
    status === 200 && json.decision === "SKIP" && json.reason === reason
      ? null
      : `expected 200 SKIP ${reason}, got ${status} ${JSON.stringify(json)}`;
const expectInvalidJson: Expect = (status, json) =>
  status === 400 && json.error === "invalid_json" ? null : `expected 400 invalid_json, got ${status} ${JSON.stringify(json)}`;

const JSON_CT = "application/json; charset=utf-8";
const TEXT_CT = "text/plain; charset=utf-8";

function readSecret(opts: EmulatorOptions, env: Record<string, string | undefined>): string {
  if (opts.secretFile) {
    const s = readFileSync(opts.secretFile, "utf8").trim();
    if (s.length === 0) throw new Error(`--secret-file is empty`);
    return s;
  }
  const s = env.TV_EMULATE_SECRET;
  if (s && s.length > 0) return s;
  throw new Error("no webhook secret: set $TV_EMULATE_SECRET or pass --secret-file <path>");
}

export async function runEmulator(opts: EmulatorOptions, deps: EmulatorDeps = {}): Promise<EmulatorReport> {
  const doFetch = deps.fetch ?? fetch;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const budgetMs = deps.budgetMs ?? 3000;
  const rawLog = deps.log ?? ((l: string) => console.log(l));

  const willSend = !(opts.mode === "csv" && opts.dryRun);
  if (willSend && isProductionUrl(opts.url) && !opts.iKnowThisIsProd) {
    throw new Error(
      `refusing to send to ${opts.url}: this is PRODUCTION (real orders). Re-run with --i-know-this-is-prod if you mean it.`,
    );
  }

  // Pre-flight: the target must identify itself as BasTrade on /health before we POST anything,
  // so a wrong port or an unrelated local service never receives an alert body.
  if (willSend) await assertBasTrade(doFetch, opts.url);

  // The secret: not needed for --bad-secret / --text-plain / --dry-run.
  const needsSecret = opts.mode === "one" || opts.mode === "duplicate" || (opts.mode === "csv" && !opts.dryRun);
  const secret = needsSecret ? readSecret(opts, env) : "";
  const scrub = (s: string): string => (secret.length >= 4 ? s.split(secret).join("***") : s);
  const log = (l: string): void => rawLog(scrub(l));

  const report: EmulatorReport = { ok: true, sends: [], planned: [], failures: [] };
  const fail = (msg: string): void => {
    report.ok = false;
    report.failures.push(msg);
    log(`  FAIL ${msg}`);
  };

  const barDate = (): Date => (opts.barTime ? new Date(opts.barTime) : now());
  const render = (action: Action, close: number, time: Date, sec: string): string =>
    renderTvTemplate(loadTemplate(action), { ticker: opts.symbol, close, time, timenow: now(), secret: sec });

  const send = async (label: string, body: string, printable: string, contentType: string, check: Expect) => {
    log(`[tv-emulate] ${label} → POST ${opts.url} (${contentType})`);
    log(`  body: ${printable.replace(/\s*\n\s*/g, " ")}`);
    const t0 = performance.now();
    let res: Response;
    let text: string;
    try {
      res = await doFetch(opts.url, {
        method: "POST",
        headers: { "content-type": contentType },
        body,
        signal: AbortSignal.timeout(Math.max(budgetMs * 3, 10_000)),
      });
      text = await res.text();
    } catch (e) {
      fail(`${label}: request failed: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    const latencyMs = performance.now() - t0;
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    const traceId = res.headers.get("x-trace-id");
    const result: SendResult = { label, status: res.status, latencyMs, traceId, json, ok: true };
    log(`  ← ${res.status} in ${latencyMs.toFixed(1)} ms · trace ${traceId ?? "(none)"} · ${JSON.stringify(json)}`);
    const problem = check(res.status, json);
    if (problem) {
      result.ok = false;
      fail(`${label}: ${problem}`);
    }
    if (latencyMs >= budgetMs) {
      result.ok = false;
      fail(`${label}: ${latencyMs.toFixed(0)} ms exceeds TradingView's ${budgetMs} ms budget`);
    }
    report.sends.push(result);
    if (opts.follow && traceId) await follow(result, traceId);
    return result;
  };

  let cookie: string | undefined;
  const follow = async (result: SendResult, traceId: string): Promise<void> => {
    const password = env.CORE_DASHBOARD_PASSWORD ?? env.DASHBOARD_PASSWORD;
    if (!password) {
      fail("--follow needs the core dashboard password in $CORE_DASHBOARD_PASSWORD (or $DASHBOARD_PASSWORD)");
      return;
    }
    const origin = opts.coreUrl ? new URL(opts.coreUrl).origin : new URL(opts.url).origin;
    const scrubPw = (s: string): string => s.split(password).join("***");
    try {
      if (!cookie) {
        const login = await doFetch(`${origin}/api/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password }),
        });
        const set = login.headers.get("set-cookie");
        if (login.status !== 200 || !set) {
          fail(`--follow: login to ${origin} failed (HTTP ${login.status})`);
          return;
        }
        cookie = set.split(";")[0];
      }
      const res = await doFetch(`${origin}/api/traces/${encodeURIComponent(traceId)}`, {
        headers: { cookie: cookie ?? "" },
      });
      if (res.status !== 200) {
        fail(`--follow: GET /api/traces/${traceId} → HTTP ${res.status}`);
        return;
      }
      const tl = (await res.json()) as {
        traceId?: string;
        events?: { stage: string; sinceStartUs: number; durUs: number | null; attrs: unknown }[];
      };
      result.timeline = tl;
      if (tl.traceId !== traceId) fail(`--follow: trace id mismatch (${tl.traceId} ≠ ${traceId})`);
      log(`  trace ${traceId}:`);
      for (const e of tl.events ?? []) {
        const at = `+${(e.sinceStartUs / 1000).toFixed(3)} ms`.padStart(14);
        const dur = e.durUs !== null ? ` [${(e.durUs / 1000).toFixed(3)} ms]` : "";
        const attrs = e.attrs ? ` ${JSON.stringify(e.attrs)}` : "";
        log(scrubPw(`    ${at}  ${e.stage}${dur}${attrs}`));
      }
    } catch (e) {
      fail(`--follow: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  switch (opts.mode) {
    case "one": {
      const t = barDate();
      await send(`${opts.action} ${opts.symbol}`, render(opts.action, opts.price, t, secret), render(opts.action, opts.price, t, "***"), JSON_CT, expect200);
      break;
    }
    case "duplicate": {
      const t = barDate();
      const body = render(opts.action, opts.price, t, secret);
      const printable = render(opts.action, opts.price, t, "***");
      await send(`${opts.action} ${opts.symbol} (first)`, body, printable, JSON_CT, expect200);
      await send(`${opts.action} ${opts.symbol} (duplicate)`, body, printable, JSON_CT, expectSkip("duplicate"));
      break;
    }
    case "bad-secret": {
      const wrong = `wrong-${crypto.randomUUID()}`;
      const t = barDate();
      await send(`${opts.action} ${opts.symbol} (bad secret)`, render(opts.action, opts.price, t, wrong), render(opts.action, opts.price, t, "***wrong***"), JSON_CT, expectSkip("bad_secret"));
      break;
    }
    case "text-plain": {
      const msg = renderTvTemplate(pinePlainTextMessage(opts.action), {
        ticker: opts.symbol,
        close: opts.price,
        time: barDate(),
        timenow: now(),
        interval: opts.interval,
      });
      await send(`${opts.action} ${opts.symbol} (Pine plain text)`, msg, msg, TEXT_CT, expectInvalidJson);
      break;
    }
    case "csv": {
      const csvText = readFileSync(opts.csv ?? "", "utf8");
      const { signals } = parseTradeList(csvText, { secret: "", symbol: opts.symbol, sides: opts.sides });
      if (signals.length === 0) {
        fail(`--csv: no entries in ${opts.csv} (sides=${opts.sides})`);
        break;
      }
      const first = new Date(signals[0]!.barTime).getTime();
      report.planned = signals.map((s) => ({
        action: s.action,
        barTime: formatTvTime(new Date(s.barTime)),
        price: s.price,
        offsetMs: Number.isFinite(opts.speed) ? (new Date(s.barTime).getTime() - first) / opts.speed : 0,
      }));
      const last = report.planned[report.planned.length - 1]!;
      log(
        `[tv-emulate] --csv ${opts.csv}: ${signals.length} entries for ${opts.symbol}; schedule ${(last.offsetMs / 1000).toFixed(1)} s at speed ${opts.speed}${opts.dryRun ? " (DRY RUN — nothing sent)" : ""}`,
      );
      let elapsed = 0;
      for (const [i, p] of report.planned.entries()) {
        const time = new Date(p.barTime);
        const label = `#${i + 1} ${p.action} ${opts.symbol} @ ${p.barTime} (+${(p.offsetMs / 1000).toFixed(1)} s)`;
        const printable = render(p.action, p.price, time, "***");
        if (opts.dryRun) {
          log(`[tv-emulate] would send ${label}`);
          log(`  body: ${printable.replace(/\s*\n\s*/g, " ")}`);
          continue;
        }
        if (p.offsetMs > elapsed) {
          await sleep(p.offsetMs - elapsed);
          elapsed = p.offsetMs;
        }
        await send(label, render(p.action, p.price, time, secret), printable, JSON_CT, expect200);
      }
      break;
    }
  }

  log(report.ok ? "[tv-emulate] OK" : `[tv-emulate] FAILED (${report.failures.length})`);
  return report;
}

// ── Entry point ──────────────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await runEmulator(opts);
    process.exit(report.ok ? 0 : 1);
  } catch (e) {
    console.error(`tv-emulate: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
