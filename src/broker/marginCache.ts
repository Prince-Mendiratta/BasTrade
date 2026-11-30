// Wave 2 F4 — the exchange margin per futures lot, cached and refreshed OFF the hot path (07 §3.4
// item 1). The alert worker reads it from memory (get / quoteFor) — never a REST call per alert —
// and stamps `marginAsOf`; decide() fails closed (margin_unavailable) once it is older than
// futMarginMaxAgeS.
//
// Source: Angel's Margin Calculator, verified on the SmartAPI docs page (crawl4ai, 30 Nov 2026):
//   POST /rest/secure/angelbroking/margin/v1/batch   (10 req/s, ≤ 50 positions per request)
//   { positions: [{ exchange, qty, price, productType, token, tradeType, orderType }] }
//   → data.totalMarginRequired, data.marginComponents { spanMargin, marginBenefit, netPremium, … }
// PENDING THE F0 CANARY (not verifiable without a session):
//   • qty for NFO: the docs say "denotes the no. of units in a lot" — we send ONE lot in UNITS;
//   • whether totalMarginRequired includes the exposure margin (SPAN + exposure), or SPAN only;
//   • price 0 = priced at the LTP (the docs' own sample uses 0).
//
// Fallback (THE TRADER'S DECISION, flagged): with no Angel quote, a PAPER entry may size its margin at
// a conservative DEFAULT_FUT_MARGIN_FALLBACK_PCT of the notional (NIFTY's real SPAN + exposure is
// ≈ 11.4%). LIVE never uses it: no quote → no live futures entry.

import type { ContractSnapshot, Product } from "../engine/types.ts";
import type { SmartApiRest } from "./smartApiRest.ts";
import { productType } from "./angel.ts";

const MARGIN_BATCH = "/rest/secure/angelbroking/margin/v1/batch";

/** Paper-only fallback margin, % of one lot's notional. THE TRADER'S DECISION (flagged). */
export const DEFAULT_FUT_MARGIN_FALLBACK_PCT = 15;
/** Default refresh cadence (the engine's futMarginMaxAgeS defaults to 600 s). */
export const DEFAULT_MARGIN_REFRESH_MS = 5 * 60_000;

export interface MarginQuote {
  /** ₹ margin for ONE lot. */
  perLot: number;
  /** When it was fetched (epoch ms) — becomes InstrumentContext.marginAsOf. */
  asOf: number;
  source: "angel" | "fallback";
}

export interface MarginSource {
  marginForOneLot(contract: ContractSnapshot, product: Product): Promise<number>;
}

/** Angel's Margin Calculator for one lot of a contract (see the header for what is pending F0). */
export class AngelMarginSource implements MarginSource {
  constructor(private readonly rest: SmartApiRest) {}

  async marginForOneLot(contract: ContractSnapshot, product: Product): Promise<number> {
    const data = await this.rest.post<{ totalMarginRequired?: unknown } | null>(MARGIN_BATCH, {
      positions: [
        { exchange: contract.exchange, qty: contract.lotSize, price: 0, productType: productType(product), token: contract.token, tradeType: "BUY", orderType: "LIMIT" },
      ],
    });
    const total = Number(data?.totalMarginRequired);
    if (!Number.isFinite(total) || total <= 0) throw new Error(`margin/v1/batch: no usable totalMarginRequired for NFO:${contract.token} (got ${String(data?.totalMarginRequired)})`);
    return total;
  }
}

export interface MarginCacheDeps {
  source: MarginSource;
  /** Epoch ms. */
  now: () => number;
  /** The contracts to keep priced (bootstrap: every enabled FUT symbol's active contract). */
  contracts: () => readonly ContractSnapshot[];
  /** P1 sink (code, payload). */
  alert: (code: string, payload: Record<string, unknown>) => void;
  /** Timer cadence; 0 = no timer (refresh() is driven by the caller). Default 5 min. */
  refreshMs?: number;
  /** The paper fallback %; null disables it. Default DEFAULT_FUT_MARGIN_FALLBACK_PCT. */
  fallbackPct?: number | null;
  /** false → a refresh is skipped (bootstrap: no usable Angel session — no dead-token calls, no P1). */
  ready?: () => boolean;
}

export class MarginCache {
  private readonly quotes = new Map<string, MarginQuote>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private failing = false;
  private inFlight: Promise<void> | null = null;

  constructor(private readonly deps: MarginCacheDeps) {}

  /** The paper fallback % in force (null = disabled) — reports and audit rows name it. */
  get fallbackPct(): number | null {
    return this.deps.fallbackPct === undefined ? DEFAULT_FUT_MARGIN_FALLBACK_PCT : this.deps.fallbackPct;
  }

  /** The cached Angel quote for a contract (memory only). */
  get(c: ContractSnapshot): MarginQuote | undefined {
    return this.quotes.get(`${c.exchange}:${c.token}`);
  }

  /**
   * The quote a decision uses for `lane`: the Angel quote (whatever its age — decide() judges it), or
   * for PAPER only, the flagged fallback at `ltp` (fresh by construction); live with no quote → none.
   */
  quoteFor(c: ContractSnapshot, lane: "paper" | "live", ltp: number): MarginQuote | undefined {
    const q = this.get(c);
    if (q) return q;
    const pct = this.deps.fallbackPct === undefined ? DEFAULT_FUT_MARGIN_FALLBACK_PCT : this.deps.fallbackPct;
    if (lane !== "paper" || pct === null || !Number.isFinite(ltp) || ltp <= 0) return undefined;
    return { perLot: c.lotSize * ltp * (pct / 100), asOf: this.deps.now(), source: "fallback" };
  }

  /** Fetch every configured contract (MIS). Never throws; coalesced. A failure keeps the old quote. */
  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<void> {
    try {
      if (this.deps.ready && !this.deps.ready()) return;
    } catch {
      return;
    }
    let contracts: readonly ContractSnapshot[];
    try {
      contracts = this.deps.contracts();
    } catch {
      contracts = [];
    }
    const failures: string[] = [];
    for (const c of contracts) {
      try {
        const perLot = await this.deps.source.marginForOneLot(c, "MIS");
        this.quotes.set(`${c.exchange}:${c.token}`, { perLot, asOf: this.deps.now(), source: "angel" });
      } catch (e) {
        failures.push(`${c.tradingsymbol}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (failures.length > 0) {
      if (!this.failing) {
        this.failing = true;
        try {
          this.deps.alert("margin_refresh_failed", { failures });
        } catch {
          /* an alert sink must not break the refresh */
        }
      }
    } else if (contracts.length > 0) {
      this.failing = false;
    }
  }

  start(): void {
    const ms = this.deps.refreshMs ?? DEFAULT_MARGIN_REFRESH_MS;
    if (ms <= 0 || this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
