#!/usr/bin/env bun
// tv-emulate — a synthetic TradingView alert sender (v2 Wave 2, Batch T0).
//
// Renders the checked-in alert template (contracts/tv-alert.{buy,sell}.json) EXACTLY the way
// TradingView does and POSTs it to a BasTrade webhook, then checks what TradingView itself
// would check: HTTP 200 within 3 s. It prints the latency, the response and the `x-trace-id`,
// and with --follow fetches the alert's trace timeline from the core API.
//
// Wave 2 R2 — the core answers 200 {accepted, id} once the alert is durably in its inbox; the
// decision (PLACE / SKIP + reason) is made afterwards by the core's worker. --follow waits for the
// worker's `inbox.done` mark on the trace and reports that decision (the --csv summary needs it).
//
// Usage (see docs/specs/tradingview-alert-setup.md → "Testing without TradingView"):
//
//   read -rs TV_EMULATE_SECRET && export TV_EMULATE_SECRET     # or --secret-file <path>
//   bun scripts/tv-emulate.ts --one --symbol RELIANCE --action BUY --price 1245.25
//   … --duplicate   --symbol … --action … --price …   same body twice → 2nd is SKIP duplicate
//   … --bad-secret  --symbol … --action … --price …   wrong secret   → 401 unauthorized
//   … --text-plain  --symbol … --action … --price …   script.pine's plain-text message → 400 invalid_json
//   … --one --symbol 'CRUDEOIL1!' --exchange MCX …   MCX M5: filed under MCX:CRUDEOIL1! (the plan prints the key)
//   … --one --exchange NFO …                          an exchange the core does not trade → 400 invalid_exchange (expected)
//   … --csv <List-of-Trades.csv> --symbol KALYANKJIL [--speed 60|max] [--sides both|long|short]
//
//   Common: --url <webhook url> (default http://127.0.0.1:8799/webhook) · --bar-time <ISO>
//           --interval <tf, text-plain only> · --dry-run (every mode) · --follow [--core-url <origin>]
//           --secret-file <path> · --i-know-this-is-prod
//
// SAFETY (nothing is contacted until all of these pass; --dry-run contacts nothing at all)
//   1. Address guard. Every origin we will talk to (the webhook, and the --follow core) is
//      normalised (case, trailing dot, [::ffff:a.b.c.d]) and resolved. It is PRODUCTION if the
//      host is bastrade.princem.si, any address is 20.219.30.202, or any address is local
//      (loopback, 0.0.0.0/::, link-local, or any interface address) on :8080/:80/:443 — the core
//      listens on *:8080 and Caddy on 80/443. Production needs --i-know-this-is-prod.
//   2. Identity allowlist. GET <origin>/health must answer service "bastrade" AND instance
//      "dev" or "test" (BASTRADE_INSTANCE on the server; unset = "prod", fail-safe). service alone
//      is only a wrong-port guard. A "prod" or missing instance needs --i-know-this-is-prod.
//   3. Redirects are never followed (redirect: "manual" on every request); a 3xx is a failure,
//      so a redirect cannot carry the alert body, the secret or the password somewhere else.
//   • The webhook secret comes ONLY from $TV_EMULATE_SECRET or --secret-file; a --secret flag on
//     argv is refused (argv leaks into shell history and `ps`). It must not contain " or \.
//     Neither the secret nor the dashboard password is ever printed: bodies are printed with
//     "***", and every output line is scrubbed as a backstop.
//   • --follow reads the dashboard password from $CORE_DASHBOARD_PASSWORD (or $DASHBOARD_PASSWORD).
//
// FIDELITY LIMITS: the source IP is not one of TradingView's, and TradingView's own delivery
// delays/failures are not reproduced. In --csv mode `{{time}}` is the List-of-Trades entry time
// (TradingView's fill time), which is close to — but not exactly — the signal bar's open time.

import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { join } from "node:path";
import { parseTradeList, type SideFilter } from "../src/backtest/ingest.ts";
import { configKeyOf, parseAlertExchange } from "../src/market/alertExchange.ts";
import {
  LOCAL_PROD_PORTS,
  PROD_IP,
  effectivePort,
  isLocalAddress,
  isProdHost,
  localInterfaceAddresses,
  normaliseHost,
} from "../src/util/netTarget.ts";

// ── The contract ─────────────────────────────────────────────────────────────────────────────

/** The literal the trader replaces with the real webhook secret in the alert dialog. */
export const SECRET_PLACEHOLDER = "PASTE-YOUR-WEBHOOK-SECRET-HERE";

const REPO_ROOT = join(import.meta.dir, "..");
const CONTRACT_DIR = join(REPO_ROOT, "contracts");
const PINE_PATH = join(REPO_ROOT, "script.pine");

/** BUY = GO LONG, SELL = GO SHORT, EXIT = close (trading rules v3; v2 symbols skip it). */
export type Action = "BUY" | "SELL" | "EXIT";

/** Path of the checked-in alert template for an action (BUY / SELL / v3 EXIT). */
export function templatePath(action: Action): string {
  return join(CONTRACT_DIR, action === "BUY" ? "tv-alert.buy.json" : action === "SELL" ? "tv-alert.sell.json" : "tv-alert.exit.json");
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
  if (action === "EXIT") throw new Error("script.pine has no EXIT alertcondition");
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
  /** v3 — `{{exchange}}` (default "NSE"; "NSE_DLY" is a delayed chart, refused by the core). */
  exchange?: string;
  /** v3 — override the template's strategyId (an EXIT from "another indicator"). */
  strategyId?: string;
  interval: string;
  csv?: string;
  /** Wall-clock speed-up for --csv (1 = real time). Infinity = back to back ("max"). */
  speed: number;
  sides: SideFilter;
  /** Print what would be sent and contact nothing (every mode). */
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
  const csvOnly: string[] = [];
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
        if (v !== "BUY" && v !== "SELL" && v !== "EXIT") throw new UsageError(`--action must be BUY, SELL or EXIT`);
        o.action = v;
        break;
      }
      case "--exchange": {
        const v = value(i++, a).trim();
        if (!/^[A-Za-z0-9_]{1,32}$/.test(v)) throw new UsageError(`--exchange must be like NSE or NSE_DLY`);
        o.exchange = v;
        break;
      }
      case "--strategy-id": {
        const v = value(i++, a).trim();
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(v)) throw new UsageError(`--strategy-id must be 1–32 of [A-Za-z0-9_-]`);
        o.strategyId = v;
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
        csvOnly.push(a);
        break;
      }
      case "--sides": {
        const v = value(i++, a);
        if (v !== "both" && v !== "long" && v !== "short") throw new UsageError(`--sides must be both|long|short`);
        o.sides = v;
        csvOnly.push(a);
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
  const chosen = modes[0]!;
  if (chosen !== "csv" && csvOnly.length > 0) {
    throw new UsageError(`${csvOnly.join(", ")} can only be used with --csv (it would be silently ignored)`);
  }
  for (const [flag, u] of [["--url", o.url], ["--core-url", o.coreUrl]] as const) {
    if (u === undefined) continue;
    try {
      new URL(u);
    } catch {
      throw new UsageError(`${flag} is not a URL`);
    }
  }
  return { mode: chosen, ...o };
}

// ── Safety layer 1: the address guard ────────────────────────────────────────────────────────
//
// Production on the VM is reachable far beyond "localhost:8080": the core listened on *:8080 (it now
// binds 127.0.0.1 via BIND_HOST, but the guard stays address-based), so every loopback address, every
// interface address (eth0, docker bridges, tailscale…) and the
// machine's own hostname reach it; Caddy fronts it on :80/:443. We normalise the hostname,
// resolve it, and treat the target as production if ANY address is local on a production port,
// or is the static IP, or the host is the public name.

// (Normalisation + local-address logic is shared with the test-suite network guard:
// src/util/netTarget.ts.)

export type Lookup = (host: string) => Promise<string[]>;
const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address);

/** True if `raw` reaches production. Throws if the host cannot be resolved (we refuse to guess). */
export async function isProductionTarget(raw: string, lookup: Lookup = defaultLookup): Promise<boolean> {
  const u = new URL(raw);
  const host = normaliseHost(u.hostname);
  if (isProdHost(host)) return true;
  const port = effectivePort(u);
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else {
    try {
      addrs = await lookup(host);
    } catch (e) {
      throw new Error(`cannot resolve ${host} (${e instanceof Error ? e.message : String(e)}); nothing sent`);
    }
  }
  const locals = localInterfaceAddresses();
  return addrs.map(normaliseHost).some((a) => a === PROD_IP || (LOCAL_PROD_PORTS.has(port) && isLocalAddress(a, locals)));
}

// ── Safety layer 2: the identity allowlist ───────────────────────────────────────────────────
//
// `service: "bastrade"` only proves the target is A BasTrade (a wrong-port guard). Whether it is
// safe to fire test alerts at comes from `instance` (BASTRADE_INSTANCE on the server, fail-safe
// "prod" when unset): only "dev" / "test" are accepted without --i-know-this-is-prod.

const NON_PROD = new Set(["dev", "test"]);

const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/** GET <origin>/health (never following redirects) and check service + instance. */
async function checkIdentity(doFetch: typeof fetch, origin: string, allowProd: boolean): Promise<string> {
  const health = `${origin}/health`;
  let res: Response;
  let body: unknown = null;
  try {
    res = await doFetch(health, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(3000) });
    if (!isRedirect(res.status)) body = await res.json().catch(() => null);
  } catch (e) {
    throw new Error(`${health} is unreachable (${e instanceof Error ? e.message : String(e)}); nothing sent`);
  }
  if (isRedirect(res.status)) {
    throw new Error(`target redirected; nothing sent (${health} → HTTP ${res.status} ${res.headers.get("location") ?? ""})`);
  }
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (b.service !== "bastrade") {
    throw new Error(`${health} did not answer {"service":"bastrade"}: not a BasTrade server; nothing sent`);
  }
  const instance = typeof b.instance === "string" ? b.instance : "(missing)";
  if (!NON_PROD.has(instance) && !allowProd) {
    throw new Error(
      `${health} reports instance ${JSON.stringify(instance)}, which is treated as PRODUCTION (only "dev"/"test" are safe). Set BASTRADE_INSTANCE on that server, or pass --i-know-this-is-prod if you mean it; nothing sent.`,
    );
  }
  return instance;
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
  /** Hostname → addresses (default: dns.lookup all). */
  lookup?: Lookup;
}

export interface SendResult {
  label: string;
  status: number;
  latencyMs: number;
  traceId: string | null;
  json: unknown;
  ok: boolean;
  timeline?: unknown;
  /** R2 — the worker's decision, read from the trace's inbox.done mark (--follow only). */
  outcome?: { decision: string | null; reason: string | null; state: string | null };
}

export interface PlannedSend {
  action: Action;
  barTime: string;
  price: number;
  /** Wall-clock offset from the first send, after --speed. */
  offsetMs: number;
}

export interface CsvSummary {
  placed: number;
  skipped: Record<string, number>;
  errors: number;
  /** R2 — accepted, but the decision is unknown (no --follow, or the worker had not decided yet). */
  undecided?: number;
}

export interface EmulatorReport {
  ok: boolean;
  sends: SendResult[];
  planned: PlannedSend[];
  failures: string[];
  /** Not failures, but a run that should not look clean (e.g. a replay that placed nothing). */
  warnings: string[];
  /** --csv only. */
  summary?: CsvSummary;
}

/** What a mode expects back from the server. */
type Expect = (status: number, json: Record<string, unknown>) => string | null;
/** R2 — 200 "accepted" (or a pre-R2 core's 200 with a decision). */
const expect200: Expect = (status) => (status === 200 ? null : `expected HTTP 200, got ${status}`);
const expectUnauthorized: Expect = (status, json) =>
  status === 401 && json.error === "unauthorized" ? null : `expected 401 unauthorized, got ${status} ${JSON.stringify(json)}`;
const expectSkip =
  (reason: string): Expect =>
  (status, json) =>
    status === 200 && json.decision === "SKIP" && json.reason === reason
      ? null
      : `expected 200 SKIP ${reason}, got ${status} ${JSON.stringify(json)}`;
const expectInvalidJson: Expect = (status, json) =>
  status === 400 && json.error === "invalid_json" ? null : `expected 400 invalid_json, got ${status} ${JSON.stringify(json)}`;
/** MCX M5 — an `--exchange` the core does not accept (src/market/alertExchange.ts) is refused before storing. */
const expectInvalidExchange: Expect = (status, json) =>
  status === 400 && json.error === "invalid_exchange" ? null : `expected 400 invalid_exchange, got ${status} ${JSON.stringify(json)}`;

const JSON_CT = "application/json; charset=utf-8";
/** --follow: how often / how many times to re-read a trace until the worker has decided. */
const FOLLOW_POLL_MS = 100;
const FOLLOW_POLLS = 50;
const TEXT_CT = "text/plain; charset=utf-8";

function readSecret(opts: EmulatorOptions, env: Record<string, string | undefined>): string {
  let s: string | undefined;
  if (opts.secretFile) {
    s = readFileSync(opts.secretFile, "utf8").trim();
    if (s.length === 0) throw new Error(`--secret-file is empty`);
  } else {
    s = env.TV_EMULATE_SECRET;
    if (!s) throw new Error("no webhook secret: set $TV_EMULATE_SECRET or pass --secret-file <path>");
  }
  // The secret is spliced into a JSON string verbatim (exactly as the trader pastes it), so a
  // quote, backslash or control character would corrupt the alert body.
  if (/["\\\u0000-\u001f]/.test(s)) throw new Error(`the webhook secret must not contain " or \\ or control characters`);
  return s;
}

/** One alert to send. `body()` is called at send time (so {{timenow}} is the real fire time). */
interface Step {
  label: string;
  plan: PlannedSend;
  contentType: string;
  body: () => string;
  printable: () => string;
  check: Expect;
}

const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, " ");

export async function runEmulator(opts: EmulatorOptions, deps: EmulatorDeps = {}): Promise<EmulatorReport> {
  const doFetch = deps.fetch ?? fetch;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const budgetMs = deps.budgetMs ?? 3000;
  const lookup = deps.lookup ?? defaultLookup;
  const rawLog = deps.log ?? ((l: string) => console.log(l));

  // Every non-empty secret is scrubbed from every output line (backstop to the "***" rendering).
  const secrets: string[] = [];
  const scrub = (s: string): string => secrets.reduce((acc, x) => (x ? acc.split(x).join("***") : acc), s);
  const log = (l: string): void => rawLog(scrub(l));

  const report: EmulatorReport = { ok: true, sends: [], planned: [], failures: [], warnings: [] };
  const fail = (msg: string): void => {
    report.ok = false;
    report.failures.push(msg);
    log(`  FAIL ${msg}`);
  };

  // ── 1. Secret (nothing is contacted before this) ──
  const needsSecret = !opts.dryRun && (opts.mode === "one" || opts.mode === "duplicate" || opts.mode === "csv");
  const secret = needsSecret ? readSecret(opts, env) : "";
  if (secret) secrets.push(secret);

  // ── 2. The plan ──
  const barDate = (): Date => (opts.barTime ? new Date(opts.barTime) : now());
  const render = (action: Action, close: number, time: Date, sec: string): string => {
    const out = renderTvTemplate(loadTemplate(action), { ticker: opts.symbol, close, time, timenow: now(), secret: sec, ...(opts.exchange ? { exchange: opts.exchange } : {}) });
    // v3 — another indicator's alert: the template's strategyId swapped (validated [A-Za-z0-9_-]).
    return opts.strategyId ? out.replace(/"strategyId": "[^"]*"/, `"strategyId": "${opts.strategyId}"`) : out;
  };
  const memo = (f: () => string): (() => string) => {
    let v: string | undefined;
    return () => (v ??= f());
  };
  const steps: Step[] = [];
  const plan = (action: Action, time: Date, price: number, offsetMs = 0): PlannedSend => ({
    action,
    barTime: formatTvTime(time),
    price,
    offsetMs,
  });
  // MCX M5 — the row the core files the alert under (MCX:<ticker> for an MCX chart, else the ticker), and
  // whether the core accepts the exchange at all (an unknown one is a 400 invalid_exchange by design).
  const exParse = parseAlertExchange(opts.exchange ?? "NSE");
  const keyNote = exParse.kind === "invalid" ? " (exchange not traded → 400 invalid_exchange)" : ` → config key ${configKeyOf(opts.symbol, exParse.kind === "ok" ? exParse.value : null)}`;
  switch (opts.mode) {
    case "one": {
      const t = barDate();
      steps.push({
        label: `${opts.action} ${opts.symbol}${keyNote}`,
        plan: plan(opts.action, t, opts.price),
        contentType: JSON_CT,
        body: () => render(opts.action, opts.price, t, secret),
        printable: () => render(opts.action, opts.price, t, "***"),
        check: exParse.kind === "invalid" ? expectInvalidExchange : expect200,
      });
      break;
    }
    case "duplicate": {
      const t = barDate();
      const body = memo(() => render(opts.action, opts.price, t, secret));
      const printable = memo(() => render(opts.action, opts.price, t, "***"));
      for (const [suffix, check] of [["first", expect200], ["duplicate", expectSkip("duplicate")]] as const) {
        steps.push({ label: `${opts.action} ${opts.symbol}${keyNote} (${suffix})`, plan: plan(opts.action, t, opts.price), contentType: JSON_CT, body, printable, check });
      }
      break;
    }
    case "bad-secret": {
      const t = barDate();
      const wrong = `wrong-${crypto.randomUUID()}`;
      steps.push({
        label: `${opts.action} ${opts.symbol} (bad secret)`,
        plan: plan(opts.action, t, opts.price),
        contentType: JSON_CT,
        body: () => render(opts.action, opts.price, t, wrong),
        printable: () => render(opts.action, opts.price, t, "***wrong***"),
        check: expectUnauthorized,
      });
      break;
    }
    case "text-plain": {
      const t = barDate();
      const msg = memo(() =>
        renderTvTemplate(pinePlainTextMessage(opts.action), { ticker: opts.symbol, close: opts.price, time: t, timenow: now(), interval: opts.interval }),
      );
      steps.push({
        label: `${opts.action} ${opts.symbol} (Pine plain text)`,
        plan: plan(opts.action, t, opts.price),
        contentType: TEXT_CT,
        body: msg,
        printable: msg,
        check: expectInvalidJson,
      });
      break;
    }
    case "csv": {
      const { signals } = parseTradeList(readFileSync(opts.csv ?? "", "utf8"), { secret: "", symbol: opts.symbol, sides: opts.sides });
      if (signals.length === 0) {
        fail(`--csv: no entries in ${opts.csv} (sides=${opts.sides})`);
        return report;
      }
      const first = new Date(signals[0]!.barTime).getTime();
      signals.forEach((sig, i) => {
        const t = new Date(sig.barTime);
        const offsetMs = Number.isFinite(opts.speed) ? (t.getTime() - first) / opts.speed : 0;
        const p = plan(sig.action, t, sig.price, offsetMs);
        steps.push({
          label: `#${i + 1} ${sig.action} ${opts.symbol} @ ${p.barTime} (+${(offsetMs / 1000).toFixed(1)} s)`,
          plan: p,
          contentType: JSON_CT,
          body: () => render(sig.action, sig.price, t, secret),
          printable: () => render(sig.action, sig.price, t, "***"),
          check: expect200,
        });
      });
      const last = steps[steps.length - 1]!.plan;
      log(
        `[tv-emulate] --csv ${opts.csv}: ${signals.length} entries for ${opts.symbol}; schedule ${(last.offsetMs / 1000).toFixed(1)} s at speed ${opts.speed}`,
      );
      break;
    }
  }
  report.planned = steps.map((s) => s.plan);

  // ── 3. Dry run: print the plan, contact nothing ──
  if (opts.dryRun) {
    log(`[tv-emulate] DRY RUN — nothing is sent; ${steps.length} alert(s) planned for ${opts.url}`);
    for (const s of steps) {
      log(`[tv-emulate] would send ${s.label} (${s.contentType})`);
      log(`  body: ${oneLine(s.printable())}`);
    }
    log("[tv-emulate] OK (dry run)");
    return report;
  }

  // ── 4. Safety: address guard on every origin we will talk to, then identity ──
  const webhookOrigin = new URL(opts.url).origin;
  const coreOrigin = opts.follow ? (opts.coreUrl ? new URL(opts.coreUrl).origin : webhookOrigin) : undefined;
  for (const target of [opts.url, ...(coreOrigin ? [coreOrigin] : [])]) {
    if ((await isProductionTarget(target, lookup)) && !opts.iKnowThisIsProd) {
      throw new Error(
        `refusing to contact ${target}: it reaches PRODUCTION (real orders). Re-run with --i-know-this-is-prod if you mean it.`,
      );
    }
  }
  let password: string | undefined;
  if (opts.follow) {
    password = env.CORE_DASHBOARD_PASSWORD ?? env.DASHBOARD_PASSWORD;
    if (password) secrets.push(password);
  }
  const instance = await checkIdentity(doFetch, webhookOrigin, opts.iKnowThisIsProd);
  log(`[tv-emulate] target ${webhookOrigin} is BasTrade instance "${instance}"`);
  if (coreOrigin && coreOrigin !== webhookOrigin) {
    const coreInstance = await checkIdentity(doFetch, coreOrigin, opts.iKnowThisIsProd);
    log(`[tv-emulate] core ${coreOrigin} is BasTrade instance "${coreInstance}"`);
  }

  // ── 5. Send ──
  let cookie: string | undefined;
  const follow = async (result: SendResult, traceId: string): Promise<void> => {
    if (!password) {
      fail("--follow needs the core dashboard password in $CORE_DASHBOARD_PASSWORD (or $DASHBOARD_PASSWORD)");
      return;
    }
    const origin = coreOrigin ?? webhookOrigin;
    try {
      if (!cookie) {
        const login = await doFetch(`${origin}/api/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password }),
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (isRedirect(login.status)) {
          fail(`--follow: ${origin}/api/login redirected (HTTP ${login.status}); redirect NOT followed`);
          return;
        }
        const set = login.headers.get("set-cookie");
        if (login.status !== 200 || !set) {
          fail(`--follow: login to ${origin} failed (HTTP ${login.status})`);
          return;
        }
        cookie = set.split(";")[0];
      }
      type Timeline = {
        traceId?: string;
        events?: { stage: string; sinceStartUs: number; durUs: number | null; attrs: unknown }[];
      };
      // R2 — an accepted alert is decided by the core's worker shortly after the 200: poll the
      // trace (bounded) until its inbox.done mark is there.
      const accepted = (result.json as Record<string, unknown> | null)?.accepted === true;
      let tl: Timeline = {};
      for (let attempt = 0; ; attempt += 1) {
        const res = await doFetch(`${origin}/api/traces/${encodeURIComponent(traceId)}`, {
          headers: { cookie: cookie ?? "" },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (isRedirect(res.status)) {
          fail(`--follow: GET /api/traces/${traceId} redirected (HTTP ${res.status}); redirect NOT followed`);
          return;
        }
        if (res.status !== 200) {
          fail(`--follow: GET /api/traces/${traceId} → HTTP ${res.status}`);
          return;
        }
        tl = (await res.json()) as Timeline;
        if (!accepted || (tl.events ?? []).some((e) => e.stage === "inbox.done") || attempt >= FOLLOW_POLLS) break;
        await sleep(FOLLOW_POLL_MS);
      }
      const done = (tl.events ?? []).find((e) => e.stage === "inbox.done");
      if (done) {
        const a = (done.attrs ?? {}) as Record<string, unknown>;
        result.outcome = {
          decision: typeof a.decision === "string" ? a.decision : null,
          reason: typeof a.reason === "string" ? a.reason : null,
          state: typeof a.state === "string" ? a.state : null,
        };
        log(`  decided: ${result.outcome.state ?? "?"} ${result.outcome.decision ?? ""} ${result.outcome.reason ?? ""}`.trimEnd());
      } else if (accepted) {
        log("  decided: not yet (still in the core's inbox)");
      }
      result.timeline = tl;
      if (tl.traceId !== traceId) fail(`--follow: trace id mismatch (${tl.traceId} ≠ ${traceId})`);
      log(`  trace ${traceId}:`);
      for (const e of tl.events ?? []) {
        const at = `+${(e.sinceStartUs / 1000).toFixed(3)} ms`.padStart(14);
        const dur = e.durUs !== null ? ` [${(e.durUs / 1000).toFixed(3)} ms]` : "";
        const attrs = e.attrs ? ` ${JSON.stringify(e.attrs)}` : "";
        log(`    ${at}  ${e.stage}${dur}${attrs}`);
      }
    } catch (e) {
      fail(`--follow: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const send = async (step: Step): Promise<void> => {
    log(`[tv-emulate] ${step.label} → POST ${opts.url} (${step.contentType})`);
    log(`  body: ${oneLine(step.printable())}`);
    const t0 = performance.now();
    let res: Response;
    let text = "";
    try {
      res = await doFetch(opts.url, {
        method: "POST",
        headers: { "content-type": step.contentType },
        body: step.body(),
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(budgetMs * 3, 10_000)),
      });
      if (!isRedirect(res.status)) text = await res.text();
    } catch (e) {
      fail(`${step.label}: request failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const latencyMs = performance.now() - t0;
    const traceId = res.headers.get("x-trace-id");
    if (isRedirect(res.status)) {
      report.sends.push({ label: step.label, status: res.status, latencyMs, traceId, json: null, ok: false });
      fail(`${step.label}: target redirected (HTTP ${res.status} → ${res.headers.get("location") ?? "?"}); redirect NOT followed`);
      return;
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    const result: SendResult = { label: step.label, status: res.status, latencyMs, traceId, json, ok: true };
    log(`  ← ${res.status} in ${latencyMs.toFixed(1)} ms · trace ${traceId ?? "(none)"} · ${JSON.stringify(json)}`);
    const problem = step.check(res.status, json);
    if (problem) {
      result.ok = false;
      fail(`${step.label}: ${problem}`);
    }
    if (latencyMs >= budgetMs) {
      result.ok = false;
      fail(`${step.label}: ${latencyMs.toFixed(0)} ms exceeds TradingView's ${budgetMs} ms budget`);
    }
    report.sends.push(result);
    if (opts.follow && traceId) await follow(result, traceId);
  };

  let elapsed = 0;
  for (const step of steps) {
    if (step.plan.offsetMs > elapsed) {
      await sleep(step.plan.offsetMs - elapsed);
      elapsed = step.plan.offsetMs;
    }
    await send(step);
  }

  // ── 6. CSV summary (M3): a replay that placed nothing must not look clean ──
  if (opts.mode === "csv") {
    const summary: CsvSummary = { placed: 0, skipped: {}, errors: 0 };
    let undecided = 0;
    for (const s of report.sends) {
      const j = (s.json ?? {}) as Record<string, unknown>;
      // R2 — the decision comes from the trace (--follow); a pre-R2 core put it in the body.
      const d = s.outcome ?? (typeof j.decision === "string" ? { decision: j.decision, reason: typeof j.reason === "string" ? j.reason : null, state: null } : null);
      if (s.status !== 200) summary.errors += 1;
      else if (d?.decision === "PLACE" && d.state !== "failed") summary.placed += 1;
      else if (d?.decision === "SKIP") {
        const reason = d.reason ?? "unknown";
        summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
      } else if (d === null && j.accepted === true) undecided += 1;
      else summary.errors += 1;
    }
    if (undecided > 0) summary.undecided = undecided;
    summary.errors += steps.length - report.sends.length; // requests that never got a response
    report.summary = summary;
    const skips = Object.entries(summary.skipped);
    const skipTotal = skips.reduce((a, [, n]) => a + n, 0);
    log(
      `[tv-emulate] summary: PLACE ${summary.placed} · SKIP ${skipTotal}${skips.length ? ` (${skips.map(([r, n]) => `${r} ${n}`).join(", ")})` : ""} · errors ${summary.errors} · of ${steps.length}`,
    );
    if (undecided > 0) {
      const w = `${undecided} alert(s) were accepted but their decision is unknown — re-run with --follow to read it from the trace`;
      report.warnings.push(w);
      log(`[tv-emulate] ${w}`);
    }
    if (summary.placed === 0 && undecided === 0) {
      const w = `WARNING: none of the ${steps.length} alerts was placed — check the symbol config, trading hours, capital and kill switch`;
      report.warnings.push(w);
      log(`[tv-emulate] ${w}`);
    }
  }

  log(
    !report.ok
      ? `[tv-emulate] FAILED (${report.failures.length})`
      : report.warnings.length
        ? `[tv-emulate] DONE WITH WARNINGS (${report.warnings.length})`
        : "[tv-emulate] OK",
  );
  return report;
}

// ── Entry point ──────────────────────────────────────────────────────────────────────────────
// Exit codes: 0 OK · 1 a send failed (or a safety refusal) · 2 usage error · 3 done with warnings.

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await runEmulator(opts);
    process.exit(!report.ok ? 1 : report.warnings.length ? 3 : 0);
  } catch (e) {
    console.error(`tv-emulate: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
