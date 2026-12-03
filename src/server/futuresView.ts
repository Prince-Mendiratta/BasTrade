// Wave 2 F6 — read-only views the dashboard needs for index futures. Nothing here writes, places or
// decides anything: it shapes what the store / the warm feed / the margin cache already hold.
//
//   • protectionOf      — the protection badge of an active position (pure, by priority);
//   • dashboardPositions — GET /api/positions rows: the legacy keys plus id, lane, contract, lots,
//                          margin held, LTP-based points / ₹ P&L and the protection state;
//   • futuresQuote      — GET /api/futures-quote: the contract a NEW entry would trade, its lot size,
//                          LTP and cached margin per lot (the symbol editor's ₹ hints);
//   • futMarginUsed     — Σ capital_charge of active FUT rows per lane (GET /api/status);
//   • futuresBreakdown  — GET /api/reports/futures: closed FUT trades by underlying and contract;
//   • marginHealth      — the margin cache's freshness (/api/metrics health.margins).

import type { Database } from "bun:sqlite";
import type { ContractSnapshot, Product } from "../engine/types.ts";
import type { InstrumentResolver } from "../broker/instruments.ts";
import { snapshotOf } from "../broker/instruments.ts";
import { feedLabel, SPOT_INDEX_TOKENS } from "../broker/feedPlan.ts";
import type { MarginCache, MarginQuote } from "../broker/marginCache.ts";
import { DEFAULT_FUT_MARGIN_FALLBACK_PCT } from "../broker/marginCache.ts";
import { DEFAULT_EXIT_WATCHDOG_SETTINGS } from "../execution/exitWatchdog.ts";
import { futuresSettingsRepo } from "../store/repositories.ts";
import { exitWatchdogSettingsOf } from "./futuresSettings.ts";
import { istDate } from "../util/calendar.ts";
import { pointValueOf, qtyPerLot, storedPointValue, storedValuePair } from "../market/segment.ts";
import { isMcxUnderlying, parseMcxTvTicker } from "../market/mcx/index.ts";

// ── protection ─────────────────────────────────────────────────────────────────

/**
 * What the badge says. `act_by_hand` = the system has stopped trying (runbooks: exit-watchdog.md
 * stop_gap_flatten_exhausted / exit_reprice_exhausted; square-off.md squareoff_gave_up).
 */
export type ProtectionState = "entry_working" | "stop_working" | "gap_repricing" | "exit_in_flight" | "unprotected" | "act_by_hand";

export interface ProtectionInput {
  status: string;
  slOrderId: string | null;
  nakedSince: string | null;
  stopGapSeenAt: string | null;
  stopReprices: number;
  stopGapState: string | null;
  stopGapFlattens: number;
  eodState: string | null;
  /** This row's WORKING exit orders (role F / Q / X, not yet resolved). */
  exits: readonly { role: string; reprices: number }[];
  /** When the position opened (the `since` fallback when no naked_since is recorded). */
  openedAt: string | null;
}

export interface ProtectionView {
  state: ProtectionState;
  /** A machine code for the detail line (the dashboard words it). */
  reason: string;
  stopReprices: number;
  gapFlattens: number;
  /**
   * Since when (ISO): `unprotected` → when the broker was first seen holding it with no working
   * stop (naked_since), else the open time; null only when neither is known; `gap_repricing` → when the LTP first sat past the stop.
   * null otherwise. The dashboard waits ~30 s before calling a re-arm urgent.
   */
  since: string | null;
}

export function protectionOf(p: ProtectionInput, limits: { stopFlattenAttempts: number; exitRepriceAttempts: number }): ProtectionView {
  const out = (state: ProtectionState, reason: string): ProtectionView => ({
    state,
    reason,
    stopReprices: p.stopReprices,
    gapFlattens: p.stopGapFlattens,
    // unprotected with no naked_since recorded → the open time: the start is never unknown when it
    // can be bounded (the dashboard treats a null since as urgent at once).
    since: state === "unprotected" ? (p.nakedSince ?? p.openedAt) : state === "gap_repricing" ? p.stopGapSeenAt : null,
  });
  if (p.status === "pending") return out("entry_working", "entry_pending");
  if (p.stopGapFlattens >= limits.stopFlattenAttempts) return out("act_by_hand", "stop_gap_flatten_exhausted");
  if (p.exits.some((e) => e.reprices >= limits.exitRepriceAttempts)) return out("act_by_hand", "exit_reprice_exhausted");
  if (p.eodState === "gave_up") return out("act_by_hand", "squareoff_gave_up");
  if (p.stopGapState === "flattening") return out("exit_in_flight", "gap_flatten");
  if (p.eodState === "squaring" || p.exits.some((e) => e.role === "Q")) return out("exit_in_flight", "square_off");
  if (p.exits.length > 0) return out("exit_in_flight", "flatten");
  if (p.nakedSince !== null || p.slOrderId === null) return out("unprotected", "no_working_stop");
  if (p.stopGapSeenAt !== null || p.stopReprices > 0) return out("gap_repricing", "stop_gap_watch");
  return out("stop_working", "stop_working");
}

/** The watchdog limits in force (the stored trader values, else the code defaults). */
function protectionLimits(db: Database): { stopFlattenAttempts: number; exitRepriceAttempts: number } {
  const s = { ...DEFAULT_EXIT_WATCHDOG_SETTINGS, ...exitWatchdogSettingsOf(futuresSettingsRepo.get(db)) };
  return { stopFlattenAttempts: s.stopFlattenAttempts, exitRepriceAttempts: s.exitRepriceAttempts };
}

// ── positions ──────────────────────────────────────────────────────────────────

interface Row {
  id: number;
  symbol: string;
  qty: number;
  entry_price: number | null;
  sl_price: number | null;
  target_price: number | null;
  product: string;
  status: string;
  opened_at: string | null;
  closed_at: string | null;
  exit_reason: string | null;
  pnl: number | null;
  mode: string;
  side: string;
  strategy_id: string | null;
  sl_order_id: string | null;
  inst_kind: string | null;
  inst_underlying: string | null;
  inst_tradingsymbol: string | null;
  inst_expiry: string | null;
  inst_lot_size: number | null;
  capital_charge: number | null;
  risk_at_stop: number | null;
  entry_estimate: number | null;
  inst_exchange: string | null;
  inst_token: string | null;
  inst_qty_unit?: string | null;
  inst_point_value?: number | null;
  naked_since: string | null;
  stop_gap_seen_at: string | null;
  stop_reprices: number | null;
  stop_gap_state: string | null;
  stop_gap_flattens: number | null;
  eod_state: string | null;
}

const finite = (v: number | null | undefined): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** MCX M1 — a stored row's value columns (the point value and quantity unit decide its ₹ views). */
function valueCols(r: { inst_kind: string | null; inst_exchange: string | null; inst_point_value?: number | null; inst_qty_unit?: string | null }) {
  return { kind: r.inst_kind, exchange: r.inst_exchange, pointValue: r.inst_point_value ?? null, qtyUnit: r.inst_qty_unit ?? null };
}

/** ₹ per point per unit of qty: 1 for EQ / NFO (unchanged); null = UNKNOWN (no ₹ figure is shown). */
function pointValueOfRow(r: Parameters<typeof valueCols>[0]): number | null {
  return storedPointValue(valueCols(r));
}

/** One lot in qty units (lotSize, or 1 when the quantity counts lots); null = unknown unit or lot size. */
function perLotOfRow(r: Parameters<typeof valueCols>[0], lotSize: number | null): number | null {
  if (!lotSize) return null;
  const c = valueCols(r);
  return qtyPerLot({ exchange: c.exchange, lotSize, ...storedValuePair(c) });
}

function contractFields(r: Row): Record<string, unknown> {
  const fut = r.inst_kind === "FUT";
  const lotSize = finite(r.inst_lot_size);
  const perLot = fut ? perLotOfRow(r, lotSize) : null; // MCX M1 — a quantity in lots is its own lot count
  return {
    id: r.id,
    mode: r.mode === "live" ? "live" : "paper",
    strategyId: r.strategy_id,
    kind: fut ? "FUT" : "EQ",
    underlying: r.inst_underlying ?? r.symbol,
    contract: r.inst_tradingsymbol,
    expiry: r.inst_expiry,
    lotSize,
    lots: fut && perLot ? r.qty / perLot : null,
    capitalCharge: finite(r.capital_charge),
    riskAtStop: finite(r.risk_at_stop),
  };
}

/** The LTP label a row's contract is fed under (FUT "NFO:<token>"; equity: its symbol). */
function ltpLabel(r: Row): string {
  if (r.inst_kind === "FUT" && r.inst_exchange && r.inst_token) return feedLabel({ exchange: r.inst_exchange as ContractSnapshot["exchange"], token: r.inst_token });
  return r.symbol;
}

export interface PositionsViewDeps {
  /** The warm feed's LTP for a label; throws / non-finite when there is none (→ null). */
  getLtp?: (label: string) => number;
}

/** GET /api/positions — `active` (open + pending) and the 50 most recent `closed`. */
export function dashboardPositions(db: Database, deps: PositionsViewDeps = {}): { active: Record<string, unknown>[]; closed: Record<string, unknown>[] } {
  const limits = protectionLimits(db);
  const activeRows = db.query<Row, []>("SELECT * FROM positions WHERE status IN ('open', 'pending') ORDER BY id").all();
  const exits = new Map<number, { role: string; reprices: number }[]>();
  for (const e of db
    .query<{ pid: number; role: string; reprices: number | null }, []>(
      `SELECT o.position_id AS pid, o.role AS role, o.reprices AS reprices FROM orders o JOIN positions p ON p.id = o.position_id
        WHERE p.status IN ('open', 'pending') AND o.role IN ('F', 'Q', 'X') AND o.state IN ('intent', 'placed', 'unknown')
          AND COALESCE(o.filled_qty, 0) < o.qty`,
    )
    .all()) {
    const list = exits.get(e.pid) ?? [];
    list.push({ role: e.role, reprices: e.reprices ?? 0 });
    exits.set(e.pid, list);
  }
  const ltpOf = (label: string): number | null => {
    if (!deps.getLtp) return null;
    try {
      const v = deps.getLtp(label);
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  };
  const active = activeRows.map((r) => {
    const open = r.status === "open";
    const entry = open ? r.entry_price : (r.entry_price ?? r.entry_estimate);
    const ltp = ltpOf(ltpLabel(r));
    const dir = r.side === "SHORT" ? -1 : 1;
    const pnlPoints = open && ltp !== null && entry !== null ? round2((ltp - entry) * dir) : null;
    return {
      // The legacy keys (OpenPosition) — the old dashboard and earlier clients read them.
      symbol: r.symbol,
      qty: r.qty,
      entryPrice: entry ?? 0,
      slPrice: open ? r.sl_price : 0,
      targetPrice: open ? r.target_price : 0,
      product: r.product as Product,
      openedAt: r.opened_at ?? new Date(0).toISOString(),
      side: r.side === "SHORT" ? "SHORT" : "LONG",
      // F6
      status: open ? "open" : "pending",
      ...contractFields(r),
      ltp,
      pnlPoints,
      // MCX M1 — × the point value (1 for EQ / NFO); unknown (MCX without its pair) → no ₹ figure.
      pnlRupees: pnlPoints !== null && pointValueOfRow(r) !== null ? round2(pnlPoints * r.qty * pointValueOfRow(r)!) : null,
      protection: protectionOf(
        {
          status: r.status,
          slOrderId: r.sl_order_id,
          nakedSince: r.naked_since,
          stopGapSeenAt: r.stop_gap_seen_at,
          stopReprices: r.stop_reprices ?? 0,
          stopGapState: r.stop_gap_state,
          stopGapFlattens: r.stop_gap_flattens ?? 0,
          eodState: r.eod_state,
          exits: exits.get(r.id) ?? [],
          openedAt: r.opened_at,
        },
        limits,
      ),
    };
  });
  const closed = db
    .query<Row, [number]>("SELECT * FROM positions WHERE status = 'closed' ORDER BY id DESC LIMIT ?")
    .all(50)
    .map((r) => ({
      id: r.id,
      symbol: r.symbol,
      qty: r.qty,
      product: r.product as Product,
      entryPrice: r.entry_price,
      exitReason: r.exit_reason,
      pnl: r.pnl,
      openedAt: r.opened_at,
      closedAt: r.closed_at,
      side: r.side === "SHORT" ? "SHORT" : "LONG",
      ...contractFields(r),
      // MCX M1 — the ₹ figure includes the point value: points = pnl ÷ (qty × pv); unknown pv → null.
      pnlPoints: r.pnl !== null && r.qty > 0 && pointValueOfRow(r) !== null ? round2(r.pnl / (r.qty * pointValueOfRow(r)!)) : null,
    }));
  return { active, closed };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ── futures quote (the symbol editor's ₹ hints) ──────────────────────────────────

export interface FuturesQuoteDeps {
  resolver?: InstrumentResolver;
  margins?: MarginCache;
  getLtp?: (label: string) => number;
  isTradingDay?: (isoDate: string) => boolean;
  now: () => Date;
}

const UNDERLYING_RE = /^[A-Z0-9&-]{1,32}$/;

/**
 * GET /api/futures-quote?underlying=NIFTY&rollDays=0 — and, MCX M8, `&exchange=MCX` (with an optional
 * `&ticker=CRUDEOIL2!` for the 2nd contract / an explicit contract): the contract a new MCX entry trades
 * (M3a's resolver: roll window, Angel's pre-tender block), with its ₹ per point. MCX not loaded (production
 * until M7) → 503 mcx_not_loaded. Every quote carries pointValue / qtyPerLot / pointValuePerLot.
 */
export function futuresQuote(url: URL, deps: FuturesQuoteDeps): Response {
  const underlying = (url.searchParams.get("underlying") ?? "").trim().toUpperCase();
  if (!UNDERLYING_RE.test(underlying)) return Response.json({ ok: false, error: "underlying required (e.g. NIFTY)" }, { status: 400 });
  const rollRaw = url.searchParams.get("rollDays");
  const rollDays = rollRaw === null || rollRaw === "" ? 0 : Number(rollRaw);
  if (!Number.isInteger(rollDays) || rollDays < 0 || rollDays > 20) return Response.json({ ok: false, error: "rollDays must be an integer 0–20" }, { status: 400 });
  const exchange = (url.searchParams.get("exchange") ?? "NFO").trim().toUpperCase() || "NFO";
  if (exchange !== "NFO" && exchange !== "MCX") return Response.json({ ok: false, error: "exchange must be NFO or MCX" }, { status: 400 });
  let contract: ContractSnapshot;
  if (exchange === "MCX") {
    if (!isMcxUnderlying(underlying)) return Response.json({ ok: false, error: `${underlying} is not an MCX commodity we trade` }, { status: 400 });
    const rule: { nth?: 1 | 2; contract?: string; rollDays?: number } = rollDays > 0 ? { rollDays } : {};
    const tickerRaw = url.searchParams.get("ticker");
    if (tickerRaw) {
      let t;
      try {
        t = parseMcxTvTicker(tickerRaw.trim());
      } catch {
        return Response.json({ ok: false, error: "ticker is not a TradingView MCX ticker" }, { status: 400 });
      }
      if (t.underlying !== underlying) return Response.json({ ok: false, error: `ticker ${t.ticker} is not ${underlying}` }, { status: 400 });
      if (t.form === "continuous") rule.nth = t.nth;
      else rule.contract = t.ticker;
    }
    if (!deps.resolver?.resolveMcxFuture || !deps.resolver.mcxMaster?.()) return Response.json({ ok: false, error: "mcx_not_loaded" }, { status: 503 });
    try {
      contract = snapshotOf(deps.resolver.resolveMcxFuture(underlying, istDate(deps.now()), rule));
    } catch {
      return Response.json({ ok: false, error: "contract_unresolved" }, { status: 404 });
    }
  } else {
    if (!deps.resolver?.resolveFuture) return Response.json({ ok: false, error: "futures_resolver_unavailable" }, { status: 503 });
    try {
      contract = snapshotOf(deps.resolver.resolveFuture(underlying, istDate(deps.now()), rollDays, deps.isTradingDay ? { isTradingDay: deps.isTradingDay } : {}));
    } catch {
      return Response.json({ ok: false, error: "contract_unresolved" }, { status: 404 });
    }
  }
  const read = (label: string): number | null => {
    try {
      const v = deps.getLtp?.(label);
      return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  };
  const spotToken = exchange === "MCX" ? undefined : SPOT_INDEX_TOKENS[underlying];
  const q = deps.margins?.get(contract);
  // MCX M8 — ₹ per point per unit of order quantity, one lot in order quantity, and ₹ per point per lot
  // (null = unknown: the dashboard then shows no ₹ figure, never one at × 1).
  const pointValue = pointValueOf(contract);
  const perLot = qtyPerLot(contract);
  return Response.json({
    ok: true,
    exchange,
    underlying,
    pointValue,
    qtyUnit: contract.qtyUnit ?? "units",
    qtyPerLot: perLot,
    pointValuePerLot: pointValue !== null && perLot !== null ? round2(pointValue * perLot) : null,
    contract: { tradingsymbol: contract.tradingsymbol, expiry: contract.expiry ?? null, lotSize: contract.lotSize, tickSize: contract.tickSize, label: feedLabel(contract) },
    ltp: read(feedLabel(contract)),
    spotLtp: spotToken ? read(feedLabel({ exchange: "NSE", token: spotToken })) : null,
    spotSupported: spotToken !== undefined,
    margin: q ? { perLot: q.perLot, asOf: new Date(q.asOf).toISOString(), source: q.source } : null,
    fallbackPct: deps.margins ? deps.margins.fallbackPct : DEFAULT_FUT_MARGIN_FALLBACK_PCT,
  });
}

// ── status / reports ─────────────────────────────────────────────────────────────

/** Σ capital_charge (the reserved margin) of the active FUT rows, per lane. */
export function futMarginUsed(db: Database): { paper: number; live: number } {
  const out = { paper: 0, live: 0 };
  for (const r of db
    .query<{ mode: string; c: number | null }, []>(
      "SELECT mode, SUM(COALESCE(capital_charge, 0)) AS c FROM positions WHERE status IN ('open', 'pending') AND inst_kind = 'FUT' GROUP BY mode",
    )
    .all()) {
    if (r.mode === "paper" || r.mode === "live") out[r.mode] = r.c ?? 0;
  }
  return out;
}

export interface FuturesBreakdownRow {
  underlying: string;
  /** MCX M8 — NFO (index futures) or MCX (commodity futures). */
  exchange: "NFO" | "MCX";
  contract: string;
  expiry: string | null;
  mode: "paper" | "live";
  trades: number;
  wins: number;
  losses: number;
  /** Σ lots traded (qty ÷ lot size per trade). */
  lots: number;
  grossPnl: number;
  /** Σ per-unit points (pnl ÷ qty per trade). */
  pointsPnl: number;
}

/** Closed FUT trades by underlying + contract (+ lane) over closed_at [from, to] (IST-agnostic, as the strategy report). */
export function futuresBreakdown(db: Database, f: { from: string; to: string; mode?: "paper" | "live"; exchange?: string }): { rows: FuturesBreakdownRow[]; byUnderlying: Omit<FuturesBreakdownRow, "contract" | "expiry" | "mode">[] } {
  const params: (string | number)[] = [`${f.from}T00:00:00.000Z`, `${f.to}T23:59:59.999Z`];
  let where = "status = 'closed' AND inst_kind = 'FUT' AND closed_at >= ? AND closed_at <= ?";
  if (f.mode) {
    where += " AND mode = ?";
    params.push(f.mode);
  }
  // MCX M8 — one market (NFO / MCX); any other value keeps every futures row.
  if (f.exchange === "MCX") where += " AND inst_exchange = 'MCX'";
  else if (f.exchange === "NFO") where += " AND (inst_exchange IS NULL OR inst_exchange <> 'MCX')";
  const trades = db
    .query<
      { u: string | null; c: string | null; e: string | null; mode: string; qty: number; lot: number | null; pnl: number | null; inst_kind: string | null; inst_exchange: string | null; inst_point_value: number | null; inst_qty_unit: string | null },
      (string | number)[]
    >(
      `SELECT inst_underlying AS u, inst_tradingsymbol AS c, inst_expiry AS e, mode, qty, inst_lot_size AS lot, pnl,
              inst_kind, inst_exchange, inst_point_value, inst_qty_unit FROM positions WHERE ${where} ORDER BY id`,
    )
    .all(...params);
  const groups = new Map<string, FuturesBreakdownRow>();
  for (const t of trades) {
    const underlying = t.u ?? "?";
    const contract = t.c ?? "?";
    const mode = t.mode === "live" ? "live" : "paper";
    const exchange = t.inst_exchange === "MCX" ? "MCX" : "NFO";
    const key = `${exchange}|${underlying}|${contract}|${mode}`;
    const g = groups.get(key) ?? { underlying, exchange, contract, expiry: t.e, mode, trades: 0, wins: 0, losses: 0, lots: 0, grossPnl: 0, pointsPnl: 0 };
    g.trades += 1;
    const pnl = t.pnl ?? 0;
    if (pnl > 0) g.wins += 1;
    else if (pnl < 0) g.losses += 1;
    // MCX M1 — lots by the quantity unit; points = pnl ÷ (qty × pv). An unknown unit / pv adds neither.
    const perLot = t.lot && t.lot > 0 ? perLotOfRow(t, t.lot) : null;
    if (perLot) g.lots += t.qty / perLot;
    g.grossPnl = round2(g.grossPnl + pnl);
    const pv = pointValueOfRow(t);
    if (t.qty > 0 && pv !== null) g.pointsPnl = round2(g.pointsPnl + pnl / (t.qty * pv));
    groups.set(key, g);
  }
  const rows = [...groups.values()].sort((a, b) => a.underlying.localeCompare(b.underlying) || a.contract.localeCompare(b.contract) || a.mode.localeCompare(b.mode));
  const byU = new Map<string, Omit<FuturesBreakdownRow, "contract" | "expiry" | "mode">>();
  for (const r of rows) {
    const uKey = `${r.exchange}|${r.underlying}`;
    const u = byU.get(uKey) ?? { underlying: r.underlying, exchange: r.exchange, trades: 0, wins: 0, losses: 0, lots: 0, grossPnl: 0, pointsPnl: 0 };
    u.trades += r.trades;
    u.wins += r.wins;
    u.losses += r.losses;
    u.lots += r.lots;
    u.grossPnl = round2(u.grossPnl + r.grossPnl);
    u.pointsPnl = round2(u.pointsPnl + r.pointsPnl);
    byU.set(uKey, u);
  }
  return { rows, byUnderlying: [...byU.values()] };
}

// ── margin cache health ──────────────────────────────────────────────────────────

export interface MarginHealth {
  maxAgeS: number;
  fallbackPct: number | null;
  contracts: {
    contract: string;
    /** MCX M6 — the contract's exchange: NFO, or MCX (MCX margin health on /api/metrics). */
    exchange: string;
    underlying: string;
    expiry: string | null;
    lotSize: number;
    perLot: number | null;
    asOf: string | null;
    ageS: number | null;
    source: "angel" | "fallback" | null;
    /** A quote no older than maxAgeS (what decide() would accept). */
    fresh: boolean;
  }[];
}

export function marginHealth(p: {
  contracts: readonly ContractSnapshot[];
  quote: (c: ContractSnapshot) => MarginQuote | undefined;
  nowMs: number;
  maxAgeS: number;
  fallbackPct: number | null;
}): MarginHealth {
  return {
    maxAgeS: p.maxAgeS,
    fallbackPct: p.fallbackPct,
    contracts: p.contracts.map((c) => {
      const q = p.quote(c);
      const ageS = q ? Math.max(0, Math.round((p.nowMs - q.asOf) / 1000)) : null;
      return {
        contract: c.tradingsymbol,
        // MCX M6 — the contract's exchange (NFO / MCX), so MCX margin health reads apart.
        exchange: c.exchange,
        underlying: c.underlying,
        expiry: c.expiry ?? null,
        lotSize: c.lotSize,
        perLot: q ? q.perLot : null,
        asOf: q ? new Date(q.asOf).toISOString() : null,
        ageS,
        source: q ? q.source : null,
        fresh: ageS !== null && ageS <= p.maxAgeS,
      };
    }),
  };
}
