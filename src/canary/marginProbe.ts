// MCX M0 — the margin probe: settles, at ZERO risk, whether Angel's MCX order `quantity` is in
// UNITS (lots × lotsize, as on NFO; the research's expectation) or in LOTS. Getting it wrong would
// send an MCX order lotsize× too big (10× on CRUDEOILM, 100× on GOLDM), so nothing MCX may rely on
// a unit until this (and then the canary) has run against the real Angel.
//
// It places NO order. It reads one FULL quote and calls margin/v1/batch (Angel's margin calculator,
// 10 req/s) for one MCX contract — default the near-month CRUDEOILM, chosen by exch_seg "MCX",
// never the NCO row of the same name — at qty = lotsize, 1 and 2 × lotsize, for INTRADAY and
// CARRYFORWARD, one position per call. Then judgeQtyUnit() (src/canary/mcx.ts):
//   units → qty = lotsize costs a normal ONE-lot margin (≈ 11% of ₹79,610 for CRUDEOILM) and
//           qty 1 is rejected / pro-rata / rounded up to one lot;
//   lots  → qty 1 costs one lot and qty = lotsize costs lotsize lots (> one lot's whole notional).
//
// Review M1: a verdict needs qty 2 × lotsize priced at twice qty lotsize (a calculator that ignores
// the quantity proves nothing), and a conclusive CARRYFORWARD verdict that INTRADAY does not
// contradict (INTRADAY may carry broker leverage, which makes LOTS look like UNITS).
//
// Safety: dry run by default (the in-process mock, loopback only — the address guard refuses any
// other host unless live); live needs --live AND --confirm-live, runs only from the registered
// static IP, and its REST wrapper is an ALLOW-list: the quote and the margin calculator, nothing
// else. The fixture is redacted, 0600.

import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScripMasterRow } from "../broker/instruments.ts";
import { BrokerError } from "../broker/smartApiRest.ts";
import { generateSession } from "../broker/session.ts";
import { parseExchangeTime } from "../broker/orderUpdates.ts";
import { roundToTickDirected } from "../broker/tick.ts";
import { redactRawText } from "../observability/rawRecorder.ts";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "../observability/ndjsonWriter.ts";
import { nowUs } from "../observability/trace.ts";
import { CANARY_PATHS, REGISTERED_STATIC_IP, type CanaryRest, type RestCapture } from "./canary.ts";
import { CanaryRefused } from "./errors.ts";
import { makeCapturingRest } from "./io.ts";
import {
  MCX_DEFAULT_UNDERLYING,
  MCX_MIN_LOT_MARGIN,
  MCX_POINT_VALUE,
  combineVerdicts,
  isBullion,
  istTimeOf,
  judgeQtyUnit,
  oneLotNotional,
  pickMcxFutures,
  type QtyUnit,
  type QtyUnitVerdict,
} from "./mcx.ts";
import { MOCK_CREDS, MOCK_NOW, startMockAngel, type MockAngel, type MockAngelOptions } from "./mockAngel.ts";

export type ProbeProduct = "INTRADAY" | "CARRYFORWARD";
export const PROBE_PRODUCTS: readonly ProbeProduct[] = ["INTRADAY", "CARRYFORWARD"];

/** Angel's margin calculator allows 10 requests/s: a live probe spaces its calls by this much. */
const LIVE_CALL_GAP_MS = 150;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** The only paths the probe may call (exact match). */
const PROBE_ALLOWED_PATHS: ReadonlySet<string> = new Set([CANARY_PATHS.quote, CANARY_PATHS.margin]);

/** Review L2 — the probe's REST: an ALLOW-list (the quote and margin/v1/batch); everything else is refused. */
export function probeRest(rest: CanaryRest): CanaryRest {
  return {
    post<T>(path: string, body: unknown): Promise<T> {
      if (!PROBE_ALLOWED_PATHS.has(path)) return Promise.reject(new Error(`the margin probe never calls ${path}`));
      return rest.post<T>(path, body);
    },
  };
}

export interface MarginProbeOptions {
  /** true = the real Angel (needs confirmLive too). false = a dry run (loopback targets only). */
  live: boolean;
  confirmLive: boolean;
  /** The REST base `deps.rest` talks to — checked by the address guard. */
  baseUrl: string;
  /** Default CRUDEOILM (lotsize 10: units ≠ lots; cash-settled; liquid). */
  underlying?: string;
  /** Default [lotsize, 1, 2 × lotsize]. */
  qtys?: readonly number[];
  /** Default INTRADAY and CARRYFORWARD. */
  products?: readonly ProbeProduct[];
  /** ₹ per ₹1 move per lot when the underlying is not in MCX_POINT_VALUE. */
  pointValue?: number;
  /** Skip contracts expiring within this many days. Default 1. */
  minDaysToExpiry?: number;
  /** Fixture root: <outDir>/<IST day>/mcx-margin-probe-<HHMMSS>.json. */
  outDir: string;
  expectedIp?: string;
  /** Gap between margin calls (ms). Default 150 live, 0 dry. */
  callGapMs?: number;
}

export interface MarginProbeDeps {
  rest: CanaryRest;
  captures: RestCapture[];
  futuresRows: () => readonly ScripMasterRow[];
  now: () => Date;
  publicIp: () => Promise<string>;
  secrets: readonly string[];
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface MarginProbeResult {
  product: ProbeProduct;
  qty: number;
  /** ₹ totalMarginRequired, or null (rejected / nothing usable). */
  margin: number | null;
  marginComponents?: unknown;
  error?: string;
  errorcode?: string;
}

export interface MarginProbeReport {
  kind: "bastrade-mcx-margin-probe";
  version: 1;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  istTime: string;
  underlying: string;
  contract: Record<string, unknown> | null;
  quote: { ltp: number; lowerCircuit: number | null; upperCircuit: number | null; exchFeedTime: unknown; ageSec: number | null } | null;
  /** ₹ per ₹1 move per lot, and one lot's notional (LTP × point value). */
  pointValue: number | null;
  notionalPerLot: number | null;
  /** The LIMIT price every margin call used (the LTP on the tick). */
  price: number | null;
  results: MarginProbeResult[];
  verdict: { qtyUnit: QtyUnit | "inconclusive"; reasons: string[]; perProduct: Record<string, QtyUnitVerdict> };
  steps: RestCapture[];
  outcome: { status: "ok" | "refused" | "error"; errors: string[]; warnings: string[] };
  fixturePath: string;
}

/** 0 a verdict (units or lots) · 1 error · 2 refused · 5 inconclusive. */
export function probeExitCode(r: MarginProbeReport): number {
  if (r.outcome.status === "refused") return 2;
  if (r.outcome.status === "error") return 1;
  return r.verdict.qtyUnit === "inconclusive" ? 5 : 0;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** The address guard: anything but a live run may only talk to a loopback mock. */
export function assertProbeTarget(a: { live: boolean; baseUrl: string }): void {
  let host: string;
  try {
    host = new URL(a.baseUrl).hostname;
  } catch {
    throw new CanaryRefused("address_guard", `refused: the REST base "${a.baseUrl}" is not a URL`);
  }
  if (!a.live && !LOOPBACK.has(host)) {
    throw new CanaryRefused("address_guard", `refused: a dry run may only talk to a loopback mock, not ${host}; to call Angel One pass --live --confirm-live`);
  }
}

/**
 * The probe's guards, in order, all before any Angel call: --confirm-live (no network), the
 * address guard (no network), then — live only — the host's public IP must be the registered one.
 */
export async function checkProbeGuards(a: { live: boolean; confirmLive: boolean; baseUrl: string; publicIp: () => Promise<string>; expectedIp?: string }): Promise<void> {
  if (a.live && !a.confirmLive) {
    throw new CanaryRefused("confirm_live_missing", "refused: --live calls Angel One (read-only: a quote and the margin calculator); add --confirm-live too, or drop --live for a dry run");
  }
  assertProbeTarget(a);
  if (!a.live) return;
  const expected = a.expectedIp ?? REGISTERED_STATIC_IP;
  let ip: string;
  try {
    ip = (await a.publicIp()).trim();
  } catch (e) {
    throw new CanaryRefused("ip_unknown", `refused: could not determine this host's public IP (${e instanceof Error ? e.message : String(e)}); run it on the VM`);
  }
  if (ip !== expected) throw new CanaryRefused("ip_mismatch", `refused: public IP ${ip} is not the registered static IP ${expected}; run it on the VM`);
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const rupees = (v: number): string => `₹${Math.round(v).toLocaleString("en-IN")}`;

/** Run the probe. Never throws: refusals and errors are in the report. */
export async function runMarginProbe(opts: MarginProbeOptions, deps: MarginProbeDeps): Promise<MarginProbeReport> {
  const startedAt = deps.now();
  const log = (line: string): void => deps.log(redactRawText(line, deps.secrets));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const underlying = (opts.underlying ?? MCX_DEFAULT_UNDERLYING).toUpperCase();
  const report: MarginProbeReport = {
    kind: "bastrade-mcx-margin-probe",
    version: 1,
    dryRun: !opts.live,
    startedAt: startedAt.toISOString(),
    finishedAt: "",
    istTime: istTimeOf(startedAt),
    underlying,
    contract: null,
    quote: null,
    pointValue: null,
    notionalPerLot: null,
    price: null,
    results: [],
    verdict: { qtyUnit: "inconclusive", reasons: [], perProduct: {} },
    steps: [],
    outcome: { status: "ok", errors: [], warnings: [] },
    fixturePath: "",
  };

  // Read-only by construction: only the quote and the margin calculator, whatever the caller passed.
  const readOnly = probeRest(deps.rest);

  async function step<T>(name: string, path: string, body: unknown): Promise<T> {
    const from = deps.captures.length;
    try {
      return await readOnly.post<T>(path, body);
    } catch (e) {
      if (deps.captures.length === from) deps.captures.push({ path, request: body, httpStatus: null, response: null, atUs: nowUs(), error: msg(e) });
      else deps.captures[deps.captures.length - 1]!.error = msg(e);
      throw e;
    } finally {
      for (let i = from; i < deps.captures.length; i += 1) {
        deps.captures[i]!.name = name;
        report.steps.push(deps.captures[i]!);
      }
    }
  }

  try {
    await checkProbeGuards({
      live: opts.live,
      confirmLive: opts.confirmLive,
      baseUrl: opts.baseUrl,
      publicIp: deps.publicIp,
      ...(opts.expectedIp !== undefined ? { expectedIp: opts.expectedIp } : {}),
    });

    const today = new Date(startedAt.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
    const c = pickMcxFutures(deps.futuresRows(), { underlying, today, minDaysToExpiry: opts.minDaysToExpiry ?? 1 })[0];
    if (!c) throw new CanaryRefused("no_contract", `refused: no unexpired MCX ${underlying} future (exch_seg MCX, FUTCOM/FUTIDX) in the scrip master`);
    const pointValue = opts.pointValue ?? MCX_POINT_VALUE[underlying];
    if (!(pointValue !== undefined && Number.isFinite(pointValue) && pointValue > 0)) {
      throw new CanaryRefused("point_value_unknown", `refused: the point value (₹ per ₹1 move per lot) of ${underlying} is not known; pass --point-value from the MCX contract specification`);
    }
    report.pointValue = pointValue;
    report.contract = {
      exchange: c.exchange,
      token: c.token,
      tradingsymbol: c.tradingsymbol,
      expiry: c.expiry,
      lotSize: c.lotSize,
      tickSize: c.tickSize,
      freezeQty: c.freezeQty,
      instrumentType: c.instrumentType,
    };
    if (isBullion(underlying)) {
      report.outcome.warnings.push(`${underlying} is bullion (physically settled): fine for a margin read, but the canary itself should use CRUDEOILM`);
    }

    // The LTP prices the calls (LIMIT at the LTP) and sizes one lot's notional.
    const q = await step<{ fetched?: Record<string, unknown>[] }>("quote", CANARY_PATHS.quote, { mode: "FULL", exchangeTokens: { MCX: [c.token] } });
    const row = q?.fetched?.find((r) => String(r.symbolToken ?? r.symboltoken ?? "") === c.token);
    if (!row) throw new CanaryRefused("quote_missing", `refused: the quote did not include MCX:${c.token}`);
    const ltp = num(row.ltp);
    if (ltp === null || ltp <= 0) throw new CanaryRefused("no_ltp", "refused: the quote carried no LTP");
    const feedMs = parseExchangeTime(row.exchFeedTime);
    const ageSec = feedMs === undefined ? null : Math.round((deps.now().getTime() - feedMs) / 100) / 10;
    report.quote = { ltp, lowerCircuit: num(row.lowerCircuit), upperCircuit: num(row.upperCircuit), exchFeedTime: row.exchFeedTime ?? null, ageSec };
    if (ageSec === null || Math.abs(ageSec) > 60) {
      report.outcome.warnings.push(`the quote is ${ageSec === null ? "of unknown age" : `${ageSec}s old`} (market closed?): one lot's notional uses the last price`);
    }
    const price = roundToTickDirected(ltp, c.tickSize, "nearest");
    const N = oneLotNotional(ltp, pointValue);
    report.price = price;
    report.notionalPerLot = N;

    const qtys = [...new Set(opts.qtys ?? [c.lotSize, 1, 2 * c.lotSize])].filter((x) => Number.isInteger(x) && x > 0);
    const products = opts.products ?? PROBE_PRODUCTS;
    const gap = opts.callGapMs ?? (opts.live ? LIVE_CALL_GAP_MS : 0);
    log(
      `[probe] MCX margin probe — ${c.tradingsymbol} (MCX:${c.token}, expiry ${c.expiry}), lotsize ${c.lotSize}, tick ₹${c.tickSize}, ` +
        `point value ₹${pointValue} per ₹1 move per lot`,
    );
    log(`[probe] LTP ${ltp}${ageSec !== null ? ` (quote ${ageSec}s old)` : ""} → one lot's notional ${rupees(N)}; every call is a LIMIT BUY at ${price}`);
    let first = true;
    for (const product of products) {
      for (const qty of qtys) {
        if (!first && gap > 0) await sleep(gap);
        first = false;
        const r: MarginProbeResult = { product, qty, margin: null };
        try {
          const data = await step<{ totalMarginRequired?: unknown; marginComponents?: unknown } | null>(`margin_${product.toLowerCase()}_${qty}`, CANARY_PATHS.margin, {
            positions: [{ exchange: "MCX", qty, price, productType: product, token: c.token, tradeType: "BUY", orderType: "LIMIT" }],
          });
          const t = num(data?.totalMarginRequired);
          if (t !== null && t > 0) {
            r.margin = t;
            r.marginComponents = data?.marginComponents ?? null;
          } else {
            r.error = `no usable totalMarginRequired (${String(data?.totalMarginRequired)})`;
          }
        } catch (e) {
          r.error = msg(e);
          if (e instanceof BrokerError) r.errorcode = e.errorcode;
        }
        report.results.push(r);
        log(
          `  ${product.padEnd(12)} qty ${String(qty).padStart(4)} : ` +
            (r.margin !== null ? `${rupees(r.margin)} (${((r.margin / N) * 100).toFixed(1)}% of one lot's notional)` : `NO MARGIN — ${r.error}${r.errorcode ? ` [${r.errorcode}]` : ""}`),
        );
      }
    }

    const minFraction = MCX_MIN_LOT_MARGIN[underlying];
    for (const product of products) {
      report.verdict.perProduct[product] = judgeQtyUnit({
        lotSize: c.lotSize,
        notionalPerLot: N,
        points: report.results.filter((x) => x.product === product),
        ...(minFraction !== undefined ? { minFraction } : {}),
      });
    }
    const perVerdict: Partial<Record<string, QtyUnitVerdict["qtyUnit"]>> = {};
    for (const product of products) perVerdict[product] = report.verdict.perProduct[product]!.qtyUnit;
    report.verdict.qtyUnit = combineVerdicts(perVerdict);
    for (const product of products) {
      const v = report.verdict.perProduct[product]!;
      report.verdict.reasons.push(`${product}: ${v.qtyUnit}`, ...v.reasons.map((x) => `  ${x}`));
    }
    const cf = perVerdict.CARRYFORWARD;
    if (cf === undefined) {
      report.verdict.reasons.push("overall: inconclusive — CARRYFORWARD was not probed; it decides (INTRADAY may carry broker leverage)");
    } else if (report.verdict.qtyUnit === "inconclusive") {
      report.verdict.reasons.push(
        cf === "inconclusive"
          ? "overall: inconclusive — CARRYFORWARD (no broker leverage) is not conclusive"
          : `overall: inconclusive — CARRYFORWARD says ${cf}, but another product disagrees (INTRADAY leverage can make lots look like units)`,
      );
    } else {
      report.verdict.reasons.push(`overall: ${report.verdict.qtyUnit} — CARRYFORWARD (no broker leverage) is conclusive and nothing disagrees`);
    }
  } catch (e) {
    report.outcome.status = e instanceof CanaryRefused ? "refused" : "error";
    report.outcome.errors.push(redactRawText(msg(e), deps.secrets));
    log(`[probe] ${report.outcome.status.toUpperCase()}: ${msg(e)}`);
  } finally {
    report.finishedAt = deps.now().toISOString();
    writeFixture();
    printSummary();
  }
  return report;

  function writeFixture(): void {
    if (report.steps.length === 0) return;
    try {
      const d = new Date(startedAt.getTime() + IST_OFFSET_MS).toISOString();
      const dir = join(opts.outDir, d.slice(0, 10));
      ensurePrivateDir(opts.outDir);
      ensurePrivateDir(dir);
      const path = join(dir, `mcx-margin-probe-${d.slice(11, 19).replace(/:/g, "")}.json`);
      report.fixturePath = path;
      writeFileSync(path, redactRawText(JSON.stringify(report, null, 2), deps.secrets) + "\n", { mode: PRIVATE_FILE_MODE });
      chmodSync(path, PRIVATE_FILE_MODE);
    } catch (e) {
      report.fixturePath = "";
      report.outcome.errors.push(`could not write the fixture: ${msg(e)}`);
    }
  }

  function printSummary(): void {
    for (const w of report.outcome.warnings) log(`  warning: ${w}`);
    if (report.outcome.status === "ok") {
      for (const r of report.verdict.reasons) log(`[probe] ${r}`);
      const lot = Number(report.contract?.lotSize ?? 0);
      const canary = (unit: QtyUnit): string =>
        `bun run scripts/live-canary.ts --mode mcx --underlying ${underlying} --qty-unit ${unit} --confirm-live`;
      if (report.verdict.qtyUnit === "units") {
        log(`[probe] VERDICT: UNITS — MCX order quantity = lots × lotsize (${underlying}: 1 lot = quantity ${lot}), as on NFO.`);
        log(`[probe] next: ${canary("units")}`);
      } else if (report.verdict.qtyUnit === "lots") {
        log(`[probe] VERDICT: LOTS — MCX order quantity is a number of LOTS (1 lot = quantity 1), NOT lots × lotsize.`);
        log(`[probe] !!! quantity ${lot} would be ${lot} lots of ${underlying}. No MCX order code may send lotsize units — tell the lead before anything relies on it.`);
        log(`[probe] next: ${canary("lots")}`);
      } else {
        log(`[probe] VERDICT: INCONCLUSIVE — do NOT run the canary with --qty-unit units.`);
        log(`[probe] A canary with --qty-unit lots sends quantity 1, which can never be oversized: Angel rejecting it ("not a multiple of lot size") means units; it resting means lots.`);
        log(`[probe] next (safe either way): ${canary("lots")}`);
      }
    }
    if (report.fixturePath) log(`[probe] fixture: ${report.fixturePath}`);
  }
}

export interface ProbeDryRunOptions {
  /** How the mock reads an MCX quantity. Default units. */
  simulate?: QtyUnit;
  /** Units: what the mock's margin calculator does with qty 1. Default reject. */
  nonMultiple?: "reject" | "prorata" | "roundup";
  outDir: string;
  log: (line: string) => void;
  keepMock?: boolean;
  mockOptions?: MockAngelOptions;
  probe?: Partial<MarginProbeOptions>;
}

/** The probe's --dry-run (the default): the whole flow against the in-process mock. No network. */
export async function runProbeDryRun(o: ProbeDryRunOptions): Promise<{ report: MarginProbeReport; mock: MockAngel }> {
  const simulate = o.simulate ?? "units";
  const mock = await startMockAngel({
    ...(o.mockOptions ?? {}),
    mcx: { qtyUnit: simulate, nonMultiple: o.nonMultiple ?? "reject", ...(o.mockOptions?.mcx ?? {}) },
  });
  try {
    const { rest: loginRest } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => "", readMinIntervalMs: 0 });
    const session = await generateSession(loginRest, MOCK_CREDS.clientCode, MOCK_CREDS.mpin, "000000");
    const { rest, captures } = makeCapturingRest({ baseUrl: mock.restUrl, apiKey: MOCK_CREDS.apiKey, getJwt: () => session.jwtToken, readMinIntervalMs: 0 });
    o.log(
      `[probe] DRY RUN against the in-process mock SmartAPI (${mock.restUrl}), simulating Angel reading MCX quantity as ${simulate.toUpperCase()}` +
        (simulate === "units" ? ` (qty 1: ${o.nonMultiple ?? "reject"})` : ""),
    );
    const report = await runMarginProbe(
      { live: false, confirmLive: false, baseUrl: mock.restUrl, outDir: o.outDir, callGapMs: 0, ...(o.probe ?? {}) },
      {
        rest,
        captures,
        futuresRows: () => mock.scripRows,
        now: () => MOCK_NOW,
        publicIp: async () => REGISTERED_STATIC_IP,
        secrets: [session.jwtToken, session.feedToken, MOCK_CREDS.apiKey, MOCK_CREDS.clientCode, MOCK_CREDS.mpin],
        log: o.log,
        sleep: async () => {},
      },
    );
    return { report, mock };
  } finally {
    if (!o.keepMock) mock.close();
  }
}
