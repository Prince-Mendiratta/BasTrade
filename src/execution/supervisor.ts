// PositionSupervisor (Wave 2 R1b; audit 05 §4.3) — replaces the startup reconciler.
//
// One component converges what the DB believes (positions + their order intents) with what the
// broker shows (order book, trade book, net positions, holdings). It is side-aware and lane-
// scoped (it reads ONLY the lanes it supervises — "live" by default; paper fills are in-process).
// It runs at boot, on every order-update / feed reconnect, and every 15 s in market hours
// (SupervisorLoop). Every rule is idempotent, so a pass can be repeated at any time.
//
//   DB state                         broker shows                      action
//   ───────────────────────────────  ────────────────────────────────  ───────────────────────────────
//   pending, entry intent left        tag in the book / trade book      adopt the order id, continue ↓
//     in flight by a crash            tag absent (intent > grace old)   entry failed (nothing re-sent)
//   pending                           entry complete / partly filled    the fill handler (R01)
//   pending                           entry cancelled/rejected, 0 fill  close `unfilled`
//   open                              a leg complete                    book that exit, cancel sibling (R06)
//   open                              broker HOLDS it, a leg missing    re-arm it (adopt a tagged order
//                                                                       first); a stop that cannot be
//                                                                       re-armed → flatten + P1
//   open                              broker flat                       cancel working legs, close
//                                                                       (manual / eod), P&L from the
//                                                                       trade book when it is there
//   open                              positions unreadable              NOTHING is closed or re-armed
//   protect_failed, pnl NULL          the flatten's fill                settle (trade book, then book)
//   protect_failed from an earlier    flatten not in today's book       audit once, mark stale
//     day
//   (none)                            a working order with OUR tag      cancel it (a stale leg), P1
//   (none)                            a working order, no / foreign tag alert only (manual) — BTCANARY*
//                                                                       (the live canary) is ignored
//   (none)                            net quantity nobody explains      orphan policy: alert (default) /
//                                                                       protect / flatten
//
// The supervisor never closes a row while the broker still shows the position (R05), and treats
// a DELIVERY sale as a CNC exit, never as a short.

import type { Database } from "bun:sqlite";
import type { Broker, BrokerOrder, BrokerPosition, BrokerTrade } from "../broker/types.ts";
import { exitOrderSide, realizedPnl } from "../engine/side.ts";
import type { InstrumentKey, PositionSide, Product } from "../engine/types.ts";
import {
  auditRepo,
  dayStateRepo,
  ordersRepo,
  positionsRepo,
  settingsRepo,
  symbolsRepo,
  type ExitReason,
  type OrderIntentRecord,
  type PositionMode,
  type PositionRecord,
} from "../store/repositories.ts";
import { BrokerError } from "../broker/smartApiRest.ts";
import { getLogger } from "../observability/logger.ts";
import { getTracer, type TraceAttrs, type TraceRecorder } from "../observability/trace.ts";
import { runWithTrace } from "../observability/traceContext.ts";
import type { OrderManager } from "./orderManager.ts";
import { istYYMMDD, parseOrdertag } from "./ordertag.ts";
import { config } from "../config.ts";
import { istDate, minHHMM, nseCalendar, type TradingCalendar } from "../util/calendar.ts";
import { POINT_VALUE_MISSING, pointValueMissingKey, pointValueMissingMessage, pointValueOf, pointValueSql, segmentOf, type SegmentInput } from "../market/segment.ts";
import { profileOf } from "../market/segmentProfile.ts";
import { DEFAULT_MCX_EOD_OFFSETS, brokerCutoff, inSegmentSession, segmentSessions, type McxEodOffsets } from "../util/segmentTimes.ts";

export interface SupervisorAlert {
  /** P1 = act now (money at risk); P2 = look today. */
  level: "P1" | "P2";
  code: string;
  payload: Record<string, unknown>;
}

export type OrphanPositionAction = "alert" | "protect" | "flatten";

export interface OrphanPosition {
  symbol: string;
  side: PositionSide;
  /** The quantity no row explains. */
  qty: number;
  product: Product;
  mode: PositionMode;
  /** The broker row's contract key (MCX M1: any modelled exchange, MCX included). */
  instrument?: InstrumentKey;
}

export interface SupervisorDeps {
  db: Database;
  /** Reads are lane-scoped (`listOrders(lane)` …); a RoutingBroker in production. */
  broker: Broker;
  /** The order manager whose levers re-arm, book and flatten (same locks as the live handlers). */
  orderManager: OrderManager;
  now: () => Date;
  /** Lanes to supervise. Default: live only (paper has no external broker state). */
  lanes?: readonly PositionMode[];
  /** What to do with an orphan position. Default: alert only, until the trader decides. */
  orphanPolicy?: (o: OrphanPosition) => OrphanPositionAction;
  /** Alert sink (R4 wires Telegram). Default: an audit row + a log line. */
  alert?: (a: SupervisorAlert) => void;
  /** An entry intent younger than this is still in flight (its placeEntry is running). */
  inFlightGraceMs?: number;
  /** R1a review H1 — defaults to config ORDERTAG_ECHO_VERIFIED. */
  ordertagEchoVerified?: boolean;
  /**
   * R1 review (part 1, H3) — may the supervisor PLACE / modify / cancel orders now? Outside the
   * window a pass is read-only. Default: Mon–Fri 09:15–15:30 IST (inject a holiday-aware one).
   */
  inTradingWindow?: (now: Date) => boolean;
  /**
   * MCX M7 — may the supervisor place / modify / cancel for an MCX row (or an MCX broker order / orphan)
   * now? canActFor(row) picks the row's segment's window: NSE rows `inTradingWindow` (unchanged), MCX rows
   * this one. Default: the MCX session (the process MCX calendar). Bootstrap: only while MCX is supervised.
   */
  mcxTradingWindow?: (now: Date) => boolean;
  /** MCX M7 — the trader's MCX offsets (afterClose's MCX square-off time). Default M2's. */
  mcxOffsets?: () => Readonly<McxEodOffsets>;
  /** R1 re-verify N1(b) — a held position with no working stop for longer is flattened. Default 2 min. */
  nakedMaxMs?: number;
  /** R1 re-verify N2 — flat-but-uncorroborated for longer → our legs are cancelled anyway. Default 5 min. */
  flatUncorroboratedMaxMs?: number;
  tracer?: TraceRecorder;
}

export interface SupervisorReport {
  promoted: number;
  rearmed: number;
  booked: number;
  closed: number;
  adopted: number;
  failedEntries: number;
  settled: number;
  orphanOrdersCancelled: number;
  orphanPositions: number;
  flattened: number;
  alerts: number;
}

const CANARY_TAG_PREFIX = "BTCANARY";
/** R1 review 2 (C2) — a position's HELD quantity in SQL (filled entry − executed exit legs). */
export const HELD_SQL =
  "p.qty - COALESCE((SELECT SUM(COALESCE(o.filled_qty, 0)) FROM orders o WHERE o.position_id = p.id AND o.role IN ('S','T','F','Q')), 0)";
const DEFAULT_GRACE_MS = 30_000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** R1 final (G1b) — how long after a supervisor 'manual' close the row may be re-opened. */
const REOPEN_WINDOW_MS = 30 * 60_000;

interface Snapshot {
  lane: PositionMode;
  /** R1 review 2 (C1) — taken BEFORE the reads: rows touched after (this − grace) are skipped. */
  at: Date;
  book: BrokerOrder[];
  byId: Map<string, BrokerOrder>;
  byTag: Map<string, BrokerOrder>;
  trades: BrokerTrade[];
  /** False when the trade book could not be read this pass. */
  tradesReadable: boolean;
  /** null = the net-position book could not be read: nothing may be closed or re-armed. */
  net: BrokerPosition[] | null;
  /** null = no holdings API (CNC from earlier days cannot be proven gone). */
  holdings: BrokerPosition[] | null;
}

export class PositionSupervisor {
  private readonly db: Database;
  private readonly broker: Broker;
  private readonly mgr: OrderManager;
  private readonly now: () => Date;
  private readonly lanes: readonly PositionMode[];
  private readonly orphanPolicy: (o: OrphanPosition) => OrphanPositionAction;
  private readonly alertSink: (a: SupervisorAlert) => void;
  private readonly graceMs: number;
  private readonly tracer: TraceRecorder;
  private readonly echoVerified: boolean;
  private readonly windowFn: (now: Date) => boolean;
  private readonly mcxWindowFn: (now: Date) => boolean;
  private readonly mcxOffsetsFn: () => Readonly<McxEodOffsets>;
  private readonly nakedMaxMs: number;
  private readonly flatMaxMs: number;
  private report!: SupervisorReport;
  /** Rows a rule acted on in THIS pass: later rules must not judge them from the (older) snapshot. */
  private touched = new Set<number>();

  constructor(deps: SupervisorDeps) {
    this.db = deps.db;
    this.broker = deps.broker;
    this.mgr = deps.orderManager;
    this.now = deps.now;
    this.lanes = deps.lanes ?? ["live"];
    this.orphanPolicy = deps.orphanPolicy ?? (() => "alert");
    this.alertSink = deps.alert ?? defaultAlert(deps.db);
    this.graceMs = deps.inFlightGraceMs ?? DEFAULT_GRACE_MS;
    this.tracer = deps.tracer ?? getTracer();
    this.echoVerified = deps.ordertagEchoVerified ?? config.ordertagEchoVerified;
    this.windowFn = deps.inTradingWindow ?? makeTradingWindow(config.nseHolidays);
    this.mcxWindowFn = deps.mcxTradingWindow ?? ((now) => inSegmentSession("MCX_FUT", now));
    this.mcxOffsetsFn = deps.mcxOffsets ?? (() => DEFAULT_MCX_EOD_OFFSETS);
    this.nakedMaxMs = deps.nakedMaxMs ?? config.nakedMaxMs;
    this.flatMaxMs = deps.flatUncorroboratedMaxMs ?? 5 * 60_000;
  }

  /**
   * MCX M1 — FAIL-SAFE: an open / pending row whose ₹ per point is UNKNOWN (an MCX row without its pair).
   * Nothing here does ₹ math on it (its protection is handled like any row's); P1 once per position.
   */
  private unknownPointValues(lane: PositionMode): void {
    const rows = this.db
      .query<{ id: number; symbol: string; status: string; charge: number | null }, [string]>(
        `SELECT id, symbol, status, capital_charge AS charge FROM positions WHERE status IN ('open', 'pending') AND mode = ? AND ${pointValueSql()} IS NULL ORDER BY id`,
      )
      .all(lane);
    for (const r of rows) {
      this.alertOnce(pointValueMissingKey(r.id), "P1", POINT_VALUE_MISSING, {
        positionId: r.id, symbol: r.symbol, lane, status: r.status, where: "supervisor",
        message: pointValueMissingMessage(lane, r.charge !== null),
      });
    }
  }

  /**
   * MCX M7 — placement allowed in this pass for an instrument (a row's snapshot, a broker order's or an
   * orphan's key; none = NSE equity)? Its SEGMENT's window: NSE (equity / NFO) the NSE trading window,
   * exactly as before; MCX the MCX window (its session; bootstrap: while MCX is supervised).
   */
  private canActFor(s: Snapshot, inst: SegmentInput): boolean {
    return segmentOf(inst) === "MCX_FUT" ? this.mcxWindow(s.at) : this.windowFn(s.at);
  }

  /** canActFor by position id (the row's stored snapshot). */
  private canActForId(s: Snapshot, id: number): boolean {
    return this.canActFor(s, positionsRepo.getById(this.db, id)?.instrument);
  }

  /** The MCX window now; a failing calendar = closed (read-only), never a throw out of the pass. */
  private mcxWindow(at: Date): boolean {
    try {
      return this.mcxWindowFn(at);
    } catch {
      return false;
    }
  }

  private mcxOffsets(): Readonly<McxEodOffsets> {
    try {
      return this.mcxOffsetsFn();
    } catch {
      return DEFAULT_MCX_EOD_OFFSETS;
    }
  }

  /** One convergence pass over every supervised lane. Throws only if the order book is unreadable. */
  async runOnce(): Promise<SupervisorReport> {
    this.report = {
      promoted: 0, rearmed: 0, booked: 0, closed: 0, adopted: 0, failedEntries: 0,
      settled: 0, orphanOrdersCancelled: 0, orphanPositions: 0, flattened: 0, alerts: 0,
    };
    this.touched = new Set();
    for (const lane of this.lanes) {
      const snap = await this.snapshot(lane);
      this.unknownPointValues(lane);
      this.resurrectWorking(snap); // R1 last pass (3): count late working legs from the START
      this.staleIntents(lane);
      await this.leftoverEntryIntents(snap);
      await this.pendingRows(snap);
      await this.openRows(snap);
      this.settleProtectFailed(snap);
      await this.unknownExcess(snap);
      // R1 last pass (1b) — re-open a just-closed held row BEFORE the surplus rule could cancel the
      // stop it still has working (a closed row holds 0 for lateLeg).
      await this.orphanPositions(snap);
      await this.orphanOrders(snap);
    }
    return this.report;
  }

  // ── snapshot ────────────────────────────────────────────────────────────────────

  private async snapshot(lane: PositionMode): Promise<Snapshot> {
    const at = this.now();
    // The order book is the one read the pass cannot do without — let it throw (the loop logs).
    const book = await this.broker.listOrders(lane);
    const byId = new Map<string, BrokerOrder>();
    const byTag = new Map<string, BrokerOrder>();
    for (const o of book) {
      byId.set(o.orderId, o);
      if (o.ordertag) byTag.set(o.ordertag, o);
    }
    let trades: BrokerTrade[] = [];
    let tradesReadable = !!this.broker.listTrades;
    try {
      trades = this.broker.listTrades ? await this.broker.listTrades(lane) : [];
    } catch (e) {
      tradesReadable = false;
      this.alert("P2", "tradebook_unreadable", { lane, message: errMsg(e) });
    }
    let net: BrokerPosition[] | null = null;
    // G1 / R1 last pass — `data:null` is UNREADABLE only while an open row is EXPECTED in today's
    // day position book (MIS / NRML, or a CNC opened or traded today). Angel very likely returns
    // null for "no day positions": an overnight CNC alone is read from holdings, as in v1.
    const expected = this.rowsInDayBook(lane, at);
    try {
      net = await this.broker.listOpenPositions(lane, expected.length > 0 ? { nullIsUnreadable: true } : {});
    } catch (e) {
      const isNull = e instanceof BrokerError && e.errorcode === "EMPTY_RESPONSE";
      // … and an empty day book is also accepted when today's READABLE trade book has no trade in
      // any of those rows' symbols (nothing could have opened a day position).
      if (isNull && tradesReadable && !trades.some((t) => expected.includes(t.symbol))) net = [];
      else {
        const bucket = Math.floor(at.getTime() / this.nakedMaxMs);
        this.alertOnce(`positions_unreadable:${lane}:${bucket}`, "P1", "positions_unreadable", { lane, message: errMsg(e) });
      }
    }
    let holdings: BrokerPosition[] | null = null;
    try {
      holdings = this.broker.listHoldings ? await this.broker.listHoldings(lane) : null;
    } catch (e) {
      this.alert("P2", "holdings_unreadable", { lane, message: errMsg(e) });
    }
    return { lane, at, book, byId, byTag, trades, tradesReadable, net, holdings };
  }

  /**
   * Symbols of the lane's open rows that should appear in TODAY's day position book: every
   * non-CNC row, and a CNC row opened today or with an exit leg that executed today.
   */
  private rowsInDayBook(lane: PositionMode, at: Date): string[] {
    const today = istDate(at);
    const out: string[] = [];
    for (const r of this.db
      .query<{ id: number; symbol: string; product: string; opened_at: string | null }, [string]>(
        "SELECT id, symbol, product, opened_at FROM positions WHERE status = 'open' AND mode = ?",
      )
      .all(lane)) {
      const tradedToday =
        r.product !== "CNC" ||
        (!!r.opened_at && istDate(new Date(r.opened_at)) === today) ||
        ordersRepo.listForPosition(this.db, r.id).some((i) => i.role !== "E" && i.filledQty > 0 && istDate(new Date(i.updatedAt)) === today);
      if (tradedToday) out.push(r.symbol);
    }
    return out;
  }

  // ── leftover entry intents (a crash between the intent commit and the REST response) ──

  private async leftoverEntryIntents(s: Snapshot): Promise<void> {
    const rows = this.db
      .query<{ id: number }, [string]>(
        "SELECT id FROM positions WHERE status = 'pending' AND entry_order_id IS NULL AND mode = ? ORDER BY id",
      )
      .all(s.lane);
    for (const { id } of rows) {
      try {
        const intent = ordersRepo.latestForRole(this.db, id, "E");
        if (!intent || (intent.state !== "intent" && intent.state !== "unknown")) continue;
        if (this.now().getTime() - Date.parse(intent.updatedAt) < this.graceMs) continue; // still in flight
        const inBook = s.byTag.get(intent.ordertag);
        const inTrades = s.trades.find((t) => t.ordertag === intent.ordertag);
        const orderId = inBook?.orderId ?? inTrades?.orderId;
        if (orderId !== undefined) {
          this.mgr.adoptEntryOrder(id, intent.id, orderId);
          this.touched.add(id);
          this.report.adopted += 1;
          this.traced(id, { kind: "entry_adopted", ordertag: intent.ordertag, orderId });
          // Its state is IN this snapshot (we just found it there): protect an executed entry now.
          const filled = inBook ? (inBook.status === "complete" ? (inBook.filledQty ?? intent.qty) : (inBook.filledQty ?? 0)) : (inTrades?.qty ?? 0);
          if (filled > 0 && this.canActForId(s, id)) {
            const status = inBook ? (inBook.status === "complete" ? "FILLED" : inBook.status === "open" ? "OPEN" : "CANCELLED") : "FILLED";
            await this.mgr.processEntryFill(id, inBook?.avgPrice ?? inTrades?.price, filled, status);
            if (positionsRepo.getById(this.db, id)!.status === "open") this.report.promoted += 1;
          }
          continue;
        }
        if (s.net === null) continue; // cannot rule out an executed entry
        if (!this.echoVerified && !this.bookEchoesTags(s, intent.ordertag)) {
          // R1a review H1 — "not in the book" proves nothing unless the book echoes our tags.
          this.alertOnce(`entry_unresolved_no_echo:${intent.ordertag}`, "P1", "entry_unresolved_no_echo", { positionId: id, ordertag: intent.ordertag });
          continue;
        }
        const pos = positionsRepo.getById(this.db, id)!;
        const held = heldQty(s, pos.symbol, pos.side, null, pos.product);
        const explained = this.openQty(s.lane, pos.symbol, pos.side, id, pos.product);
        if (held > explained) {
          this.alert("P1", "entry_unknown_evidence", { positionId: id, ordertag: intent.ordertag, held, explained });
          continue;
        }
        this.mgr.failEntry(id, intent.id, "absent after restart");
        this.report.failedEntries += 1;
        this.traced(id, { kind: "entry_failed", ordertag: intent.ordertag });
      } catch (e) {
        this.rowError(id, e);
      }
    }
  }

  // ── pending rows ────────────────────────────────────────────────────────────────

  private async pendingRows(s: Snapshot): Promise<void> {
    const rows = this.db
      .query<{ id: number }, [string]>(
        "SELECT id FROM positions WHERE status = 'pending' AND entry_order_id IS NOT NULL AND mode = ? ORDER BY id",
      )
      .all(s.lane);
    for (const { id } of rows) {
      try {
        const pos = positionsRepo.getById(this.db, id);
        if (!pos || pos.status !== "pending") continue;
        if (this.isFresh(pos, s)) continue; // C1 — its ack / fill may postdate the snapshot
        const entryId = this.entryOrderId(id)!;
        const o = s.byId.get(entryId);
        const filled = o ? (o.status === "complete" ? (o.filledQty ?? pos.entryQty) : (o.filledQty ?? 0)) : 0;
        if (o && filled > 0) {
          if (!this.canActFor(s, pos.instrument)) {
            // H3 — read-only outside the trading window; a held, unprotected fill still re-pages.
            if (s.net !== null && heldQty(s, pos.symbol, pos.side, null, pos.product) - this.openQty(s.lane, pos.symbol, pos.side, id, pos.product) >= filled) {
              await this.nakedDeadline(id, s, false, filled);
            }
            continue;
          }
          // R01 — filled while nobody was listening: the same idempotent fill handler.
          const status = o.status === "complete" ? "FILLED" : o.status === "open" ? "OPEN" : "CANCELLED";
          this.touched.add(id);
          await this.mgr.processEntryFill(id, o.avgPrice, filled, status);
          if (positionsRepo.getById(this.db, id)!.status === "open") {
            this.report.promoted += 1;
            positionsRepo.setNakedSince(this.db, id, null);
            this.traced(id, { kind: "missed_entry_fill_protected", orderId: entryId, filled });
          } else if (positionsRepo.getById(this.db, id)!.status === "pending" && s.net !== null) {
            // Filled, the broker holds it, and still no stop (held / unresolvable): the deadline.
            const held = heldQty(s, pos.symbol, pos.side, null, pos.product) - this.openQty(s.lane, pos.symbol, pos.side, id, pos.product);
            if (held >= filled) await this.nakedDeadline(id, s, false, filled);
          }
          continue;
        }
        if (o && o.status === "open") continue; // still working: the fill may yet arrive
        // Cancelled/rejected with nothing filled → unfilled. Vanished → manual (as before), unless
        // the broker shows quantity nobody explains (then it is not ours to close).
        if (!o && s.net !== null && heldQty(s, pos.symbol, pos.side, null, pos.product) > this.openQty(s.lane, pos.symbol, pos.side, id, pos.product)) {
          this.alert("P1", "pending_entry_missing_but_held", { positionId: id, entryOrderId: entryId });
          continue;
        }
        const exitReason: ExitReason = o ? "unfilled" : "manual";
        this.db
          .query("UPDATE positions SET status='closed', exit_reason=?, pnl=NULL, closed_at=? WHERE id=? AND status='pending'")
          .run(exitReason, this.now().toISOString(), id);
        this.report.closed += 1;
        this.traced(id, { kind: "pending_gone_from_broker", exitReason }, () =>
          auditRepo.append(
            this.db,
            "order",
            JSON.stringify({ positionId: id, symbol: pos.symbol, qty: pos.qty, exitReason }),
            "RECONCILE",
            `pending_gone_from_broker:${exitReason}`,
          ),
        );
      } catch (e) {
        this.rowError(id, e);
      }
    }
  }

  // ── open rows ───────────────────────────────────────────────────────────────────

  private async openRows(s: Snapshot): Promise<void> {
    const settings = settingsRepo.get(this.db);
    const hhmm = istHHMM(this.now());
    // R3b — a flat MIS row after OUR square-off time (or tradingEnd, if earlier) was squared off
    // (by us or Angel's RMS): 'eod'. Anything else keeps the old rule (after tradingEnd). MCX M1 — the
    // row's segment's square-off (NSE: exactly today's FUT / EQ).
    // MCX M7a — the end is PER SEGMENT: an MCX row uses the MCX session's close for today (never the
    // NSE tradingEnd), so a flat MCX row after 15:30 is not 'eod' and its window is not clamped to the
    // NSE close. On a day MCX does not trade there is no MCX end: never 'eod' by the clock (the
    // overnight rule below still applies).
    const afterClose = (p: PositionRecord): boolean => {
      const profile = profileOf(p.instrument);
      const end = profile.calendar === "MCX" ? segmentSessions(profile.segment, this.today())?.at(-1)?.close ?? null : settings.tradingEnd;
      if (end === null) return false;
      // MCX M7 — an MCX row's square-off time is the TRADER'S offset before Angel's cut-off.
      const w = p.product === "MIS" ? profile.squareOffWindow(this.today(), { settings, ...(profile.calendar === "MCX" ? { mcx: this.mcxOffsets() } : {}) }) : null;
      return hhmm >= (w ? minHHMM(w.at, end) : end);
    };
    const ids = this.db
      .query<{ id: number }, [string]>("SELECT id FROM positions WHERE status = 'open' AND mode = ? ORDER BY id")
      .all(s.lane)
      .map((r) => r.id);
    for (const id of ids) {
      try {
        const pos = positionsRepo.getById(this.db, id);
        if (!pos || pos.status !== "open") continue;
        // R1 review 2 (C1) — a row opened / changed during (or just before) the snapshot is
        // judged on the next pass: the snapshot may predate its fill or legs.
        if (this.isFresh(pos, s)) continue;
        const sl = pos.slOrderId ? s.byId.get(pos.slOrderId) : undefined;
        const tg = pos.targetOrderId ? s.byId.get(pos.targetOrderId) : undefined;

        // R06 — a leg executed while we were not listening: book it like the live fill would.
        for (const leg of [sl, tg]) {
          if (leg && leg.status === "complete" && leg.avgPrice !== undefined) {
            if (await this.mgr.bookProtectiveFill(id, leg.orderId, leg.avgPrice)) {
              this.report.booked += 1;
              this.traced(id, { kind: "missed_exit_booked", orderId: leg.orderId });
            }
            break;
          }
        }
        if (positionsRepo.getById(this.db, id)!.status !== "open") continue;

        // R3b — our end-of-day square-off executed while nobody listened: record it (books 'eod').
        for (const q of ordersRepo.listForPosition(this.db, id)) {
          if (q.role !== "Q" || !q.brokerOrderId) continue;
          const o = s.byId.get(q.brokerOrderId);
          if (!o) continue;
          const filled = o.status === "complete" ? (o.filledQty ?? q.qty) : (o.filledQty ?? 0);
          if (filled > q.filledQty || (o.status !== "open" && q.state === "placed")) {
            await this.mgr.recordSquareOffFill(id, q.id, filled, o.avgPrice ?? null, o.status !== "open");
            this.touched.add(id);
          }
        }
        if (positionsRepo.getById(this.db, id)!.status !== "open") {
          this.report.booked += 1;
          this.traced(id, { kind: "missed_squareoff_booked" });
          continue;
        }

        if (s.net === null) {
          this.alertOnce(`positions_unreadable_skip:${s.lane}:${this.today()}`, "P1", "positions_unreadable_skip", { lane: s.lane });
          continue; // never close or re-arm blind (a re-armed stop on a flat account opens a position)
        }
        // R1 — a leg that partly executed while we were away: record it (the other leg shrinks).
        for (const leg of [sl, tg]) {
          if (leg && leg.status === "open" && (leg.filledQty ?? 0) > 0) {
            await this.mgr.recordPartialExit(id, leg.orderId, leg.filledQty!, leg.avgPrice ?? null);
          }
        }
        const now = positionsRepo.getById(this.db, id)!;
        const expected = this.mgr.heldQty(now); // C2 — from the DB leg fills
        const brokerHeld = heldQty(s, pos.symbol, pos.side, pos);
        const attributable = brokerHeld - this.openQty(s.lane, pos.symbol, pos.side, id, pos.product);

        if (attributable >= expected) {
          // R05 — the broker holds it: never close; fit / re-arm whatever protection needs it.
          if (positionsRepo.getFlatSeen(this.db, id)) positionsRepo.setFlatSeen(this.db, id, null);
          // R3b — being squared off (its legs cancelled on purpose, its exit working or about to be
          // sent): the watchdog owns it. No re-arm, no naked deadline — it pages its own P1s.
          // R3b review M1 — only while it is protected (a stop, or an exit in flight); a squaring
          // row with neither is naked and is handled below like any other held row.
          // F3 review nit 3 — a gap flatten the book shows dead is settled (locked) BEFORE the pure check.
          await this.mgr.settleGapFlattenFromBook(id, s.byId);
          if (this.mgr.squareOffOwnsProtection(id, s.byId)) continue;
          if (!this.canActFor(s, pos.instrument)) {
            // H3 — read-only outside the trading window; a naked hold still re-pages.
            const stopUp = !!pos.slOrderId && (sl === undefined || sl.status === "open");
            await this.nakedDeadline(id, s, stopUp, expected);
            continue;
          }
          // M2 / N3 — the trader has manual EXPOSURE in this symbol today (untracked trades netting
          // to non-zero): never place legs against their shares. A round trip (net 0) is no reason.
          const manualNet = this.untrackedNet(s, pos.symbol, pos.product);
          if (manualNet !== 0) {
            this.alertOnce(`mixed_account_hold:${id}:${this.today()}`, "P1", "mixed_account_hold", { positionId: id, symbol: pos.symbol, manualNet });
            continue;
          }
          await this.mgr.fitLegs(id, s.book);
          // R1 review (part 1, H1) — a leg is re-armed on a TERMINAL status, a missing pointer, or
          // when it is missing from the book on TWO consecutive passes — never on one missed read.
          const terminal = (o: BrokerOrder | undefined) => !!o && o.status !== "open";
          const missing = (ptr: string | null, o: BrokerOrder | undefined) => !!ptr && !o;
          const anyMissing = missing(pos.slOrderId, sl) || missing(pos.targetOrderId, tg);
          const firstMissing = positionsRepo.getLegMissing(this.db, id);
          // A leg placed on an EARLIER IST day was a DAY order: absent from today's book = expired.
          const expired = this.legFromEarlierDay(pos);
          const confirmed = anyMissing && (expired || (!!firstMissing && Date.parse(firstMissing) < s.at.getTime()));
          if (anyMissing && !firstMissing) positionsRepo.setLegMissing(this.db, id, s.at);
          if (!anyMissing && firstMissing) positionsRepo.setLegMissing(this.db, id, null);
          const needStop = !pos.slOrderId || terminal(sl) || (missing(pos.slOrderId, sl) && confirmed);
          // v3 — a no-target row has its stop only, by design: never a target to re-arm.
          const needTarget = pos.noTarget !== true && (!pos.targetOrderId || terminal(tg) || (missing(pos.targetOrderId, tg) && confirmed));
          // R3 follow-up — a FUTURES re-arm inside SmartAPI's 15:15–15:20 order-entry block would be
          // rejected (and cascade into a flatten that is rejected too): one P1, Angel's 15:20 F&O RMS
          // owns the row; the next pass after 15:20 re-arms as usual.
          // MCX M1 — the row's segment's re-arm hold (NSE_FUT: that block; NSE_EQ never, as before).
          const holdProfile = profileOf(pos.instrument);
          if ((needStop || needTarget) && holdProfile.inRearmHold(s.at)) {
            // MCX M7 — from Angel's MCX cut-off its RMS owns the row (no fresh intraday order is accepted).
            if (holdProfile.segment === "MCX_FUT") {
              this.alertOnce(`mcx_cutoff_hold:${id}:${this.today()}`, "P1", "mcx_cutoff_hold", { positionId: id, symbol: pos.symbol, needStop, needTarget, cutoff: brokerCutoff("MCX_FUT", this.today()) });
            } else {
              this.alertOnce(`fut_entry_block_hold:${id}:${this.today()}`, "P1", "fut_entry_block_hold", { positionId: id, symbol: pos.symbol, needStop, needTarget });
            }
            continue;
          }
          if (needStop || needTarget) {
            const r = await this.mgr.rearm(id, { stop: needStop, target: needTarget }, { book: s.book, snapshotAt: s.at });
            this.report.rearmed += r.rearmed;
            if (r.flattened) {
              this.report.flattened += 1;
              this.alertOnce(`rearm_failed:${id}:${this.today()}`, "P1", "rearm_failed", { positionId: id, symbol: pos.symbol });
            } else if (r.held) this.alertOnce(`rearm_held:${id}:${this.today()}`, "P1", "rearm_held", { positionId: id, reason: r.held });
            if (r.rearmed > 0) this.traced(id, { kind: "protection_rearmed", legs: r.rearmed });
          }
          // N1(b) — a held position must have a working stop; past the deadline it is flattened.
          const after = positionsRepo.getById(this.db, id)!;
          const stopWorking =
            after.status !== "open" ||
            (!!after.slOrderId &&
              (after.slOrderId !== pos.slOrderId || (sl !== undefined && sl.status === "open") || (sl === undefined && !confirmed)));
          if (after.status === "open") await this.nakedDeadline(id, s, stopWorking, this.mgr.heldQty(after));
          continue;
        }
        if (attributable > 0) {
          this.alertOnce(`partially_exited:${id}:${this.today()}`, "P1", "position_partially_exited_externally", {
            positionId: id, held: attributable, expected,
          });
          continue;
        }
        // Flat at the broker. C1 — closed only when seen flat on TWO consecutive passes AND
        // corroborated (an untracked exit-side execution, or none of our legs still working).
        const firstSeen = positionsRepo.getFlatSeen(this.db, id);
        if (!firstSeen || Date.parse(firstSeen) >= s.at.getTime()) {
          if (!firstSeen) positionsRepo.setFlatSeen(this.db, id, s.at);
          continue;
        }
        // R1 final (G1) — a READABLE trade book whose net in the symbol today still accounts for
        // this row's held qty contradicts the flat position book: the position book is wrong (a
        // glitch / data:null). Never cancel the legs nor close the row; P1, re-paged every
        // NAKED_MAX_MS. (The blind ~5-min cancel below is only for an unreadable / ambiguous book.)
        if (s.tradesReadable && expected > 0) {
          const sign = pos.side === "SHORT" ? -1 : 1;
          const tradeHeld = sign * this.tradeNet(s, pos.symbol, pos.product) - this.openQty(s.lane, pos.symbol, pos.side, id, pos.product);
          if (tradeHeld >= expected) {
            const forMs = s.at.getTime() - Date.parse(firstSeen);
            const bucket = Math.floor(forMs / this.nakedMaxMs);
            this.alertOnce(`position_book_contradicted:${id}:${firstSeen}:${bucket}`, "P1", "position_book_contradicted", {
              positionId: id, symbol: pos.symbol, expected, tradeHeld, positionNet: this.positionNet(s, pos.symbol, pos.product), forMs,
            });
            continue;
          }
        }
        const legsWorking = [sl, tg].some((o) => !!o && o.status === "open");
        const exitTrade = this.exitPriceFromTrades(s, now);
        // N2 — the trade book's NET (ours + untracked, today) agreeing with the net position book
        // also proves the flat.
        // R3b review L4 — a trade of UNKNOWN product never proves our exit (strict here).
        const netAgrees = s.tradesReadable && this.tradeNet(s, pos.symbol, pos.product, true) === this.positionNet(s, pos.symbol, pos.product);
        if (legsWorking && exitTrade === null && !netAgrees) {
          if (s.at.getTime() - Date.parse(firstSeen) >= this.flatMaxMs && this.canActFor(s, pos.instrument)) {
            // Still uncorroborated after ~5 min: cancel our legs anyway (a SELL stop on a flat
            // account is the worse risk). Self-correcting: if the broker does hold it, the next
            // pass sees "held" and re-arms.
            this.alertOnce(`flat_uncorroborated_cancel:${id}:${this.today()}`, "P1", "flat_uncorroborated_cancel", { positionId: id, symbol: pos.symbol });
            await this.mgr.cancelLegs(id);
            continue;
          }
          this.alertOnce(`flat_uncorroborated:${id}:${this.today()}`, "P1", "flat_uncorroborated", { positionId: id, symbol: pos.symbol });
          continue;
        }
        const exitPrice = exitTrade ?? this.untrackedExitVwap(s, now);
        // R3b review L1 — an MIS row opened on an EARLIER IST day and flat now was squared off by
        // Angel's RMS while we were down: 'eod' (its price is in yesterday's trade book — P1).
        const overnight = pos.product === "MIS" && !!pos.openedAt && istDate(new Date(pos.openedAt)) < this.today();
        const reason = afterClose(pos) || overnight ? "eod" : "manual";
        // Outside the trading window nothing is sent: a row whose legs are all gone may still be
        // closed (a book entry only); one with working legs waits for the window.
        const canAct = this.canActFor(s, pos.instrument);
        if (!canAct && legsWorking) continue;
        if (await this.mgr.bookExternalExit(id, { price: exitPrice, reason, cancelLegs: canAct })) {
          this.report.closed += 1;
          if (overnight) {
            this.alertOnce(`mis_overnight_eod:${id}`, "P1", "mis_overnight_eod_unpriced", {
              positionId: id, symbol: pos.symbol, openedAt: pos.openedAt, exitPrice,
              check: "Angel squared this MIS position off on an earlier day (we were down): check its price in that day's contract note",
            });
          }
          this.traced(id, { kind: "open_gone_from_broker", exitReason: reason }, () =>
            auditRepo.append(
              this.db,
              "order",
              JSON.stringify({ positionId: id, symbol: pos.symbol, qty: pos.qty, exitReason: reason, exitPrice }),
              "RECONCILE",
              `open_gone_from_broker:${reason}`,
            ),
          );
        }
      } catch (e) {
        this.rowError(id, e);
      }
    }
  }

  /** Were the position's current legs placed on an earlier IST day (DAY orders, now expired)? */
  private legFromEarlierDay(pos: PositionRecord): boolean {
    const today = istDate(this.now());
    const ids = [pos.slOrderId, pos.targetOrderId].filter((x): x is string => !!x);
    const intents = ids.map((id) => ordersRepo.getByBrokerOrderId(this.db, id)).filter((i) => !!i);
    if (intents.length > 0) return intents.every((i) => `20${i!.ordertag.slice(1, 3)}-${i!.ordertag.slice(3, 5)}-${i!.ordertag.slice(5, 7)}` < today);
    return !!pos.openedAt && istDate(new Date(pos.openedAt)) < today; // legacy row without intents
  }

  /** C1 — was this row opened or any of its legs changed at/after (snapshot − grace)? */
  private isFresh(pos: PositionRecord, s: Snapshot): boolean {
    if (this.touched.has(pos.id)) return true;
    const cutoff = s.at.getTime() - this.graceMs;
    // A pending row is fresh only through its ENTRY (an ack / fill after the snapshot); our own
    // protective attempts on it must not keep deferring it.
    const legsChange =
      pos.status === "pending"
        ? (ordersRepo.latestForRole(this.db, pos.id, "E")?.updatedAt ?? null)
        : ordersRepo.lastChangeAt(this.db, pos.id);
    const touched = [pos.openedAt, legsChange].filter((t): t is string => !!t);
    return touched.some((t) => Date.parse(t) > cutoff);
  }

  /** N3 — the signed net (BUY − SELL) of today's untracked executions in `symbol` (+ product, R3b). */
  private untrackedNet(s: Snapshot, symbol: string, product?: Product): number {
    return this.untrackedTrades(s, symbol, product).reduce((n, t) => n + (t.side === "BUY" ? t.qty : -t.qty), 0);
  }

  /** N2 — the signed net of ALL of today's executions in `symbol` (ours + untracked; + product, R3b). */
  private tradeNet(s: Snapshot, symbol: string, product?: Product, strict = false): number {
    return s.trades.filter((t) => t.symbol === symbol && sameProduct(t.product, product, strict)).reduce((n, t) => n + (t.side === "BUY" ? t.qty : -t.qty), 0);
  }

  /** N2 — the signed net the position book shows for `symbol` today (longs − shorts; + product, R3b). */
  private positionNet(s: Snapshot, symbol: string, product?: Product): number {
    return (s.net ?? [])
      .filter((p) => p.symbol === symbol && !p.holdingSale && (product === undefined || p.product === product))
      .reduce((n, p) => n + (p.side === "SHORT" ? -p.qty : p.qty), 0);
  }

  /** The VWAP of today's untracked exit-side executions (any qty), for the P&L of a manual exit. */
  private untrackedExitVwap(s: Snapshot, pos: PositionRecord): number | null {
    const side = exitOrderSide(pos.side);
    const c = this.untrackedTrades(s, pos.symbol, pos.product, true).filter((t) => t.side === side && t.price !== undefined);
    const q = c.reduce((n, t) => n + t.qty, 0);
    return q > 0 ? c.reduce((v, t) => v + t.qty * t.price!, 0) / q : null;
  }

  /**
   * N1(b) — the naked deadline. `stopWorking` false while the broker holds the position starts
   * (or continues) the clock; past nakedMaxMs the position is flattened (through the guard,
   * unknown legs swept first) with a P1. A working stop clears it.
   */
  private async nakedDeadline(id: number, s: Snapshot, stopWorking: boolean, filled: number): Promise<void> {
    if (stopWorking) {
      if (positionsRepo.getNakedSince(this.db, id)) positionsRepo.setNakedSince(this.db, id, null);
      return;
    }
    const since = positionsRepo.getNakedSince(this.db, id);
    if (!since) {
      positionsRepo.setNakedSince(this.db, id, s.at);
      return;
    }
    const nakedForMs = s.at.getTime() - Date.parse(since);
    if (nakedForMs <= this.nakedMaxMs) return;
    // R1 re-verify addendum — an unresolved naked hold RE-PAGES once per NAKED_MAX_MS it lasts
    // (the per-day alertOnce of the hold itself is not enough), inside the window or not.
    const bucket = Math.floor(nakedForMs / this.nakedMaxMs);
    const canAct = this.canActForId(s, id);
    this.alertOnce(`naked_hold:${id}:${since}:${bucket}`, "P1", "naked_hold_escalation", { positionId: id, since, nakedForMs, flattening: canAct });
    if (!canAct) return;
    this.alertOnce(`naked_deadline:${id}:${this.today()}`, "P1", "naked_deadline_flatten", { positionId: id, since });
    await this.mgr.deadlineFlatten(id, filled, s.book);
    this.report.flattened += 1;
  }

  /**
   * M2 — today's executions in `symbol` that are not ours (no tracked id, no tag of ours). R3b —
   * with `product`, only that product's (a trade of unknown product still counts: conservative).
   */
  private untrackedTrades(s: Snapshot, symbol: string, product?: Product, strict = false): BrokerTrade[] {
    const tracked = this.trackedOrderIds();
    return s.trades.filter((t) => t.symbol === symbol && sameProduct(t.product, product, strict) && !tracked.has(t.orderId) && !isOurTag(t.ordertag));
  }

  /** The VWAP of untracked exit-side trades that add up to the position's quantity, else null. */
  private exitPriceFromTrades(s: Snapshot, pos: PositionRecord): number | null {
    const side = exitOrderSide(pos.side);
    const tracked = this.trackedOrderIds();
    const cands = s.trades.filter(
      (t) => t.symbol === pos.symbol && sameProduct(t.product, pos.product, true) && t.side === side && !tracked.has(t.orderId) && t.price !== undefined && !isOurTag(t.ordertag),
    );
    const qty = cands.reduce((n, t) => n + t.qty, 0);
    if (qty !== this.mgr.heldQty(pos) || qty === 0) return null;
    return cands.reduce((v, t) => v + t.qty * t.price!, 0) / qty;
  }

  // ── protect_failed settlement ───────────────────────────────────────────────────

  private settleProtectFailed(s: Snapshot): void {
    const rows = this.db
      .query<{ id: number }, [string]>(
        `SELECT id FROM positions WHERE status='closed' AND exit_reason='protect_failed' AND pnl IS NULL
           AND (settle_state IS NULL OR settle_state != 'stale') AND mode = ? ORDER BY id`,
      )
      .all(s.lane);
    if (rows.length === 0) return;
    const settings = settingsRepo.get(this.db);
    const today = this.today();
    const tracked = this.trackedOrderIds();
    for (const { id } of rows) {
      const pos = positionsRepo.getById(this.db, id)!;
      if (pos.entryPrice === null) {
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: id, symbol: pos.symbol }), null, "protect_failed_unsettled:no_entry_price");
        continue;
      }
      const exitSide = exitOrderSide(pos.side);
      let price: number | undefined;
      if (pos.flattenOrderId) {
        const own = s.byId.get(pos.flattenOrderId);
        if (own && own.status === "complete" && own.avgPrice) price = own.avgPrice;
        const trade = s.trades.filter((t) => t.orderId === pos.flattenOrderId && t.price !== undefined);
        if (price === undefined && trade.length > 0) price = vwap(trade);
      } else {
        // The flatten failed to place. Trade book first: our own tagged flatten (adopted late),
        // then an untracked exit-side execution of the same quantity — usually the operator's
        // manual square-off (it could be an unrelated manual trade: see the runbook).
        const f = ordersRepo.latestForRole(this.db, id, "F");
        const tagged = f ? s.trades.filter((t) => t.ordertag === f.ordertag && t.price !== undefined) : [];
        const manual = s.trades.filter(
          (t) => t.symbol === pos.symbol && sameProduct(t.product, pos.product, true) && t.side === exitSide && t.qty === this.mgr.heldQty(pos) && !tracked.has(t.orderId) && !isOurTag(t.ordertag) && t.price !== undefined,
        );
        const legacy = s.book.find(
          (o) => o.side === exitSide && !tracked.has(o.orderId) && o.symbol === pos.symbol && o.qty === this.mgr.heldQty(pos) && o.status === "complete" && !!o.avgPrice,
        );
        price = tagged.length > 0 ? vwap(tagged) : manual.length > 0 ? manual[0]!.price : legacy?.avgPrice;
      }
      if (price === undefined) {
        const closedDay = pos.closedAt ? istDate(new Date(pos.closedAt)) : today;
        if (closedDay < istDate(this.now())) {
          // R1b — its flatten is in an earlier day's book: we will never see it. Say so ONCE.
          this.db.query("UPDATE positions SET settle_state = 'stale' WHERE id = ?").run(id);
          auditRepo.append(
            this.db,
            "error",
            JSON.stringify({ positionId: id, symbol: pos.symbol, qty: pos.qty, flattenOrderId: pos.flattenOrderId, closedAt: pos.closedAt }),
            null,
            "protect_failed_unsettled:stale_previous_day",
          );
          this.alert("P2", "protect_failed_unsettled_stale", { positionId: id });
          continue;
        }
        auditRepo.append(
          this.db,
          "error",
          JSON.stringify({ positionId: id, symbol: pos.symbol, qty: pos.qty, flattenOrderId: pos.flattenOrderId }),
          null,
          pos.flattenOrderId ? "protect_failed_unsettled:flatten_not_filled" : "protect_failed_unsettled:no_matching_sell",
        );
        continue;
      }
      // M3 — the remainder at the flatten / manual price, plus any executed partial exits. MCX M1 —
      // FAIL-SAFE: an unknown point value settles nothing (no ₹ is computed; P1, once per position).
      const pv = pointValueOf(pos.instrument);
      if (pv === null) {
        this.alertOnce(pointValueMissingKey(id), "P1", POINT_VALUE_MISSING, { positionId: id, symbol: pos.symbol, lane: s.lane, status: pos.status, where: "protect_failed settlement" });
        continue;
      }
      const pnl = this.mgr.exitPnl(pos, price) ?? realizedPnl(pos.side, pos.entryPrice, price, this.mgr.heldQty(pos), pv);
      const exitFill = price;
      this.db.transaction(() => {
        this.db.query("UPDATE positions SET pnl = ? WHERE id = ? AND pnl IS NULL").run(pnl, id);
        const day = dayStateRepo.ensureToday(this.db, today);
        const newRealizedPnl = day.realizedPnl + pnl;
        const halted = day.halted || (settings.maxDailyLoss > 0 && newRealizedPnl <= -settings.maxDailyLoss);
        dayStateRepo.update(this.db, today, { realizedPnl: newRealizedPnl, halted });
      })();
      this.report.settled += 1;
      this.traced(id, { kind: "protect_failed_settled", pnl }, () =>
        auditRepo.append(
          this.db,
          "order",
          JSON.stringify({ positionId: id, symbol: pos.symbol, pnl, exitFill }),
          "RECONCILE",
          "protect_failed_settled",
        ),
      );
    }
  }

  // ── late working legs (R1 last pass 3) ────────────────────────────────────────

  /**
   * Before anything in the pass acts: every order WORKING in the snapshot that belongs to an
   * intent we marked failed / done (by tag, or — without an echo — uniquely by shape to one of
   * today's absent-judged stops / targets) is resurrected to 'placed', so the exit-capacity guard
   * counts it for every re-arm, deadline flatten and resize in this pass. lateLeg (orphanOrders)
   * then keeps, adopts or cancels it.
   */
  private resurrectWorking(s: Snapshot): void {
    const cutoff = s.at.getTime() - this.graceMs;
    for (const o of s.book) {
      if (o.status !== "open") continue;
      try {
        const tag = o.ordertag ?? "";
        let intent: OrderIntentRecord | null | undefined = null;
        if (tag && !tag.startsWith(CANARY_TAG_PREFIX) && parseOrdertag(tag)) intent = ordersRepo.getByOrdertag(this.db, tag);
        else if (!tag) {
          const m = this.watchListMatch(s, o);
          intent = m && m.state === "failed" ? m : null;
        }
        if (!intent || intent.role === "E" || intent.positionId === null) continue;
        if (intent.state !== "failed" && intent.state !== "done") continue;
        if (Date.parse(intent.updatedAt) > cutoff) continue; // C1 — our own just-finished action
        ordersRepo.resurrect(this.db, intent.id, o.orderId, this.now());
        auditRepo.append(this.db, "error", JSON.stringify({ positionId: intent.positionId, ordertag: intent.ordertag, orderId: o.orderId, was: intent.state }), "P1", "alert:P1:order_resurrected");
        this.alert("P1", "order_resurrected", { positionId: intent.positionId, ordertag: intent.ordertag, orderId: o.orderId, was: intent.state, via: tag ? "tag" : "shape" });
      } catch (e) {
        this.alert("P1", "resurrect_failed", { orderId: o.orderId, message: errMsg(e) });
      }
    }
  }

  // ── unknown excess flattens (R1 final L4) ─────────────────────────────────────

  /**
   * An X stuck `unknown` counts in FULL against the excess (and a non-current unknown S/T of an open
   * row against its slot): settle it by tag / trade book / net. One that is proven absent stays on
   * the day's watch list, so a late arrival is still matched (lateLeg).
   */
  private async unknownExcess(s: Snapshot): Promise<void> {
    const cutoff = s.at.getTime() - this.graceMs;
    for (const i of ordersRepo.listByState(this.db, ["unknown"])) {
      if (i.mode !== s.lane || Date.parse(i.updatedAt) > cutoff) continue;
      // X always; also an unknown stop / target of an OPEN row that is not its current leg (e.g. a
      // re-place that never reached Angel after a late leg was adopted): it would count forever.
      if (i.role !== "X") {
        if ((i.role !== "S" && i.role !== "T") || i.positionId === null) continue;
        const pos = positionsRepo.getById(this.db, i.positionId);
        if (!pos || pos.status !== "open" || (i.brokerOrderId !== null && [pos.slOrderId, pos.targetOrderId].includes(i.brokerOrderId))) continue;
      }
      try {
        const kind = await this.mgr.resolveUnknownIntent(i.id, s.book);
        if (kind !== "unresolved") this.traced(i.positionId ?? 0, { kind: "excess_unknown_resolved", ordertag: i.ordertag, outcome: kind });
        // Found working in THIS snapshot and not the current leg: the surplus rule right away.
        const now = ordersRepo.getById(this.db, i.id);
        const o = now?.brokerOrderId ? s.byId.get(now.brokerOrderId) : undefined;
        if (now && o && o.status === "open" && (now.role === "S" || now.role === "T") && !this.isPointer(now, o)) await this.lateLeg(s, now, o, "shape");
      } catch (e) {
        this.alert("P1", "excess_unknown_resolve_failed", { ordertag: i.ordertag, message: errMsg(e) });
      }
    }
  }

  // ── orphan orders ───────────────────────────────────────────────────────────────

  private async orphanOrders(s: Snapshot): Promise<void> {
    // H3 — no cancels outside the trading window. MCX M7 — per order: its segment's window (NSE orders
    // exactly as before; an MCX order of ours in the MCX session).
    if (!this.windowFn(s.at) && !this.mcxWindow(s.at)) return;
    const cutoff = s.at.getTime() - this.graceMs;
    for (const o of s.book) {
      if (o.status !== "open") continue;
      if (!this.canActFor(s, o.instrument)) continue;
      const tag = o.ordertag ?? "";
      if (tag.startsWith(CANARY_TAG_PREFIX)) continue; // the live canary's own orders
      const parsed = parseOrdertag(tag);
      if (parsed && !tag.startsWith(CANARY_TAG_PREFIX)) {
        const intent = ordersRepo.getByOrdertag(this.db, tag);
        if (intent && Date.parse(intent.updatedAt) > cutoff) continue; // C1 — too fresh to judge
        // R1 final (H) — a stop / target of ours that is NOT the position's current leg: count it
        // again (resurrect) and cancel it if its slot would exceed what the position holds.
        if (intent && (intent.role === "S" || intent.role === "T") && !this.isPointer(intent, o)) {
          if (await this.lateLeg(s, intent, o, "tag")) continue;
        }
        if (intent && this.isLive(intent, o)) continue;
        // H2 — our own exit order (a flatten: protect_failed, growth extra, orphan rows) is never
        // cancelled while working, nor is any order that would REDUCE a position the broker holds.
        if (parsed.role === "F") {
          this.alertOnce(`flatten_working:${o.orderId}`, "P1", "flatten_working", { orderId: o.orderId, ordertag: tag, symbol: o.symbol });
          continue;
        }
        if (this.reducesHeldPosition(s, o)) {
          this.alertOnce(`orphan_reducing:${o.orderId}`, "P1", "orphan_order_reducing", { orderId: o.orderId, ordertag: tag, symbol: o.symbol, side: o.side });
          continue;
        }
        // Ours and stale (a superseded leg, a closed position's sibling, a lost DB row): cancel.
        const variety = intent?.kind.startsWith("STOPLOSS") || o.triggerPrice !== undefined ? "STOPLOSS" : "NORMAL";
        try {
          await this.broker.cancelOrder(o.orderId, { variety });
          this.report.orphanOrdersCancelled += 1;
          auditRepo.append(
            this.db,
            "order",
            JSON.stringify({ orderId: o.orderId, ordertag: tag, symbol: o.symbol, positionId: intent?.positionId ?? null }),
            "CANCEL",
            "orphan_order_cancelled",
          );
          this.alert("P1", "orphan_order_cancelled", { orderId: o.orderId, ordertag: tag, symbol: o.symbol });
        } catch (e) {
          this.alert("P1", "orphan_order_cancel_failed", { orderId: o.orderId, ordertag: tag, message: errMsg(e) });
        }
        continue;
      }
      // R1 review (part 1, M1) — a watch-listed (unknown) leg of ours, untagged in the book
      // (the book does not echo tags): matched by SHAPE only — then cancelled, loudly.
      const stray = this.watchListMatch(s, o);
      if (stray) {
        // Surplus (the usual case: an unowned leg) → cancelled; otherwise kept, counted again.
        await this.lateLeg(s, stray, o, "shape");
        continue;
      }
      // R1 final nit — one of OUR orders, untagged only because the book does not echo tags. A
      // stop / target that is not its position's current leg still gets the surplus rule.
      if (this.trackedOrderIds().has(o.orderId)) {
        const mine = ordersRepo.getByBrokerOrderId(this.db, o.orderId);
        if (mine && (mine.role === "S" || mine.role === "T") && mine.positionId !== null && !this.isPointer(mine, o) && Date.parse(mine.updatedAt) <= cutoff) {
          await this.lateLeg(s, mine, o, "shape");
        }
        continue;
      }
      // Not ours: a manual order. Alert once per order, never touch it.
      this.alertOnce(`manual_order:${o.orderId}`, "P2", "manual_order", { orderId: o.orderId, symbol: o.symbol, side: o.side, qty: o.qty });
    }
  }

  /**
   * M1 — the unknown (watch-listed) stop/target intent an untagged working order IS, by shape:
   * same symbol/token, side, unfilled qty, kind (stop ↔ trigger, target ↔ limit, within one tick),
   * placed after the intent, not referenced by any row, and no longer owned by its position
   * (closed, or the intent superseded). Null when nothing — or more than one — fits.
   */
  private watchListMatch(s: Snapshot, o: BrokerOrder): OrderIntentRecord | null {
    const tracked = this.trackedOrderIds();
    if (tracked.has(o.orderId)) return null;
    // R1 final (H) — the watch list also keeps today's stop / target intents judged ABSENT (by tag
    // or shape) for the rest of the IST day: a late arrival is matched (and cancelled as surplus).
    const today = istYYMMDD(s.at);
    const cands = ordersRepo.listByState(this.db, ["unknown", "failed"]).filter((i) => {
      if (i.mode !== s.lane || (i.role !== "S" && i.role !== "T") || i.positionId === null) return false;
      if (i.state === "failed" && (i.resolvedVia !== "absent" || i.ordertag.slice(1, 7) !== today)) return false;
      const pos = positionsRepo.getById(this.db, i.positionId);
      if (!pos) return false;
      // A null broker id is never "the current leg" (a null pointer would otherwise match it).
      const owned = i.brokerOrderId !== null && (pos.status === "open" || pos.status === "pending") && [pos.slOrderId, pos.targetOrderId].includes(i.brokerOrderId);
      if (owned) return false;
      return this.shapeFit(i, pos, o);
    });
    if (cands.length !== 1) return null;
    // Unique both ways: the intent must fit exactly ONE untracked, untagged working order —
    // with two identical candidates we cannot know which is ours (one may be the trader's).
    const intent = cands[0]!;
    const pos = positionsRepo.getById(this.db, intent.positionId!)!;
    const fits = s.book.filter((b) => b.status === "open" && !b.ordertag && !tracked.has(b.orderId) && this.shapeFit(intent, pos, b));
    return fits.length === 1 && fits[0]!.orderId === o.orderId ? intent : null;
  }

  /** Does working order `o` have the shape of stop/target intent `i` (of position `pos`)? */
  private shapeFit(i: OrderIntentRecord, pos: PositionRecord, o: BrokerOrder): boolean {
    // MCX M1 — the same contract is exchange + token (MCX shares 117 tokens with NSE / NFO).
    const sameInstrument = o.instrument && i.instToken ? o.instrument.token === i.instToken && (i.instExchange === null || o.instrument.exchange === i.instExchange) : o.symbol.replace(/-EQ$/, "") === i.symbol;
    if (!sameInstrument || o.side !== i.side || o.qty - (o.filledQty ?? 0) !== i.qty - i.filledQty) return false;
    const tick = Math.max(pos.instrument?.tickSize ?? 0.05, this.mgr.tickOf(pos.symbol) ?? 0); // L2
    if (i.role === "S") {
      if (o.triggerPrice === undefined || i.triggerPrice === null || Math.abs(o.triggerPrice - i.triggerPrice) > tick + 1e-9) return false;
    } else if (o.limitPrice === undefined || i.limitPrice === null || Math.abs(o.limitPrice - i.limitPrice) > tick + 1e-9) return false;
    if (o.placedAtMs !== undefined && o.placedAtMs < Date.parse(i.createdAt) - 2000) return false;
    return true;
  }

  /** Is `o` the CURRENT stop / target pointer of the intent's position? */
  private isPointer(intent: OrderIntentRecord, o: BrokerOrder): boolean {
    const pos = intent.positionId !== null ? positionsRepo.getById(this.db, intent.positionId) : undefined;
    return !!pos && (pos.status === "open" || pos.status === "pending") && (pos.slOrderId === o.orderId || pos.targetOrderId === o.orderId);
  }

  /**
   * R1 final (H) — a WORKING stop / target of ours that is not its position's current leg (a late
   * arrival after "absent", a superseded attempt, an unowned shape match). Resurrect its intent
   * (failed / done / unknown → placed, P1) so the guard counts it; then, if the slot including it
   * exceeds what the position holds (0 for a closed row), CANCEL it — whether or not it would
   * reduce a held position. A leg that fits is kept (and adopted as the pointer of an open row
   * with no visibly working one). Always returns true: the order is handled here.
   */
  private async lateLeg(s: Snapshot, intent: OrderIntentRecord, o: BrokerOrder, via: "tag" | "shape"): Promise<boolean> {
    const pos = positionsRepo.getById(this.db, intent.positionId!);
    if (!pos) return false;
    if (intent.state === "failed" || intent.state === "done" || (intent.state === "unknown" && via === "shape") || (intent.state === "unknown" && pos.status === "open")) {
      ordersRepo.resurrect(this.db, intent.id, o.orderId, this.now());
      auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, ordertag: intent.ordertag, orderId: o.orderId, was: intent.state, via }), "P1", "alert:P1:order_resurrected");
      this.alert("P1", "order_resurrected", { positionId: pos.id, ordertag: intent.ordertag, orderId: o.orderId, was: intent.state, via });
    }
    let held = 0;
    if (pos.status === "open") held = this.mgr.heldQty(pos);
    else if (pos.status === "pending") {
      const e = s.byId.get(this.entryOrderId(pos.id) ?? "");
      // R1 last pass (LOW) — the entry missing from this snapshot (a book omission): we cannot know
      // what is held, so do nothing to the leg this pass (it is counted again, never cancelled).
      if (!e) return true;
      held = e.status === "complete" ? (e.filledQty ?? pos.entryQty) : (e.filledQty ?? 0);
    }
    // R1 last pass (MED) — count only the OTHER legs of this slot that are VISIBLE as working in the
    // snapshot (an unknown one that never reached Angel must not push the only real stop out),
    // plus the unfilled working flatten / square-off intents.
    let slot = 0;
    let flat = 0;
    for (const i of ordersRepo.listForPosition(this.db, pos.id)) {
      if (i.id === intent.id) continue;
      if (i.role === intent.role && i.brokerOrderId) {
        const b = s.byId.get(i.brokerOrderId);
        if (b && b.status === "open" && b.orderId !== o.orderId) slot += b.qty - (b.filledQty ?? 0);
      } else if ((i.role === "F" || i.role === "Q") && (i.state === "intent" || i.state === "unknown" || i.state === "placed")) {
        flat += Math.max(0, i.qty - i.filledQty);
      }
    }
    const cap = held - flat - slot;
    const left = o.qty - (o.filledQty ?? 0);
    if (left <= cap) {
      // Fits: kept (and counted). An OPEN row with no visibly working pointer for this role ADOPTS it.
      if (pos.status === "open") {
        const ptr = intent.role === "S" ? pos.slOrderId : pos.targetOrderId;
        const ptrWorking = !!ptr && s.byId.get(ptr)?.status === "open";
        if (!ptrWorking && ptr !== o.orderId) {
          if (intent.role === "S") positionsRepo.setLegs(this.db, pos.id, { slOrderId: o.orderId, ...(o.triggerPrice !== undefined ? { slPrice: o.triggerPrice } : {}) });
          else positionsRepo.setLegs(this.db, pos.id, { targetOrderId: o.orderId, ...(o.limitPrice !== undefined ? { targetPrice: o.limitPrice } : {}) });
          this.touched.add(pos.id);
          auditRepo.append(this.db, "error", JSON.stringify({ positionId: pos.id, ordertag: intent.ordertag, orderId: o.orderId, replaced: ptr }), "P1", "alert:P1:late_leg_adopted");
          this.alert("P1", "late_leg_adopted", { positionId: pos.id, ordertag: intent.ordertag, orderId: o.orderId, replaced: ptr });
        }
      }
      return true;
    }
    try {
      await this.broker.cancelOrder(o.orderId, { variety: intent.kind.startsWith("STOPLOSS") || o.triggerPrice !== undefined ? "STOPLOSS" : "NORMAL" });
      ordersRepo.markDone(this.db, intent.id, this.now(), `cancelled as surplus (${o.orderId})`);
      this.report.orphanOrdersCancelled += 1;
      const code = via === "shape" ? "stray_shape_cancelled" : "surplus_exit_cancelled";
      auditRepo.append(this.db, "order", JSON.stringify({ positionId: pos.id, orderId: o.orderId, ordertag: intent.ordertag, left, capacity: cap }), "CANCEL", code);
      this.alert("P1", code, { positionId: pos.id, orderId: o.orderId, ordertag: intent.ordertag, symbol: o.symbol, left, capacity: cap });
    } catch (e) {
      this.alert("P1", "orphan_order_cancel_failed", { orderId: o.orderId, ordertag: intent.ordertag, message: errMsg(e) });
    }
    return true;
  }

  /** H2 — would `o` reduce a net position the broker currently holds in its symbol? */
  private reducesHeldPosition(s: Snapshot, o: BrokerOrder): boolean {
    if (s.net === null) return true; // unknown → assume it does (never cancel blind)
    const longs = s.net.filter((p) => p.symbol === o.symbol && !p.holdingSale && (p.side ?? "LONG") === "LONG").reduce((n, p) => n + p.qty, 0);
    const shorts = s.net.filter((p) => p.symbol === o.symbol && p.side === "SHORT").reduce((n, p) => n + p.qty, 0);
    const holdings = (s.holdings ?? []).filter((h) => h.symbol === o.symbol).reduce((n, h) => n + h.qty, 0);
    return o.side === "SELL" ? longs + holdings > 0 : shorts > 0;
  }

  /** Is this working, tagged order a leg we still own? */
  private isLive(intent: OrderIntentRecord, o: BrokerOrder): boolean {
    if (intent.positionId === null) return false;
    const pos = positionsRepo.getById(this.db, intent.positionId);
    if (!pos || (pos.status !== "pending" && pos.status !== "open")) return false;
    if (intent.state === "intent" || intent.state === "unknown") return true; // being resolved
    if (intent.role === "F" || intent.role === "Q") return true; // H2 — our working exit (R3b: the square-off too)
    return [this.entryOrderId(pos.id), pos.slOrderId, pos.targetOrderId].includes(o.orderId);
  }

  // ── orphan positions ────────────────────────────────────────────────────────────

  private async orphanPositions(s: Snapshot): Promise<void> {
    if (s.net === null) return;
    const groups = new Map<string, OrphanPosition>();
    for (const p of s.net) {
      if (p.holdingSale) continue; // a CNC exit, never an orphan
      const side: PositionSide = p.side ?? "LONG";
      const key = `${p.symbol}|${side}`;
      const g = groups.get(key);
      if (g) g.qty += p.qty;
      else {
        const o: OrphanPosition = { symbol: p.symbol, side, qty: p.qty, product: p.product, mode: s.lane };
        if (p.instrument) o.instrument = p.instrument;
        groups.set(key, o);
      }
    }
    for (const g of groups.values()) {
      const explained = this.explainedQty(s.lane, g.symbol, g.side);
      const excess = g.qty - explained;
      if (excess <= 0) continue;
      const orphan: OrphanPosition = { ...g, qty: excess };
      // R1 final (G1b) — our own just-closed row first: never leave it to the alert-only policy.
      if (this.canActFor(s, g.instrument) && (await this.reopenJustClosed(s, g, excess))) continue;
      this.report.orphanPositions += 1;
      this.alertOnce(`orphan_position:${g.symbol}:${g.side}:${this.today()}`, "P1", "orphan_position", { ...orphan });
      const action = this.orphanPolicy(orphan);
      if (action === "alert") continue;
      if (this.orphanHandledToday(g.symbol, g.side)) continue; // never act twice on the same one
      if (action === "flatten") {
        await this.mgr.flattenOrphan(orphan);
        this.report.flattened += 1;
        continue;
      }
      let ltp: number;
      try {
        ltp = this.broker.getLtp(g.symbol);
      } catch {
        this.alert("P1", "orphan_protect_no_ltp", { ...orphan });
        continue;
      }
      const cfg = symbolsRepo.get(this.db, g.symbol);
      await this.mgr.protectOrphan(orphan, ltp, { slPct: cfg?.slPct ?? 1, targetPct: cfg?.targetPct ?? 2 });
    }
  }

  /**
   * R1 final (G1b) — a row WE closed 'manual' (flat at the broker) within the last 30 min whose
   * held qty the broker now shows again (same symbol / side / product / lane, exactly that qty,
   * exactly one such row) and no untracked execution in the symbol today (so it is not the
   * trader's own re-buy): re-open it and re-arm through the guard. P1 row_reopened_held.
   */
  private async reopenJustClosed(s: Snapshot, g: OrphanPosition, excess: number): Promise<boolean> {
    if (s.tradesReadable && this.untrackedTrades(s, g.symbol, g.product).length > 0) return false;
    const since = new Date(s.at.getTime() - REOPEN_WINDOW_MS).toISOString();
    const rows = this.db
      .query<{ id: number }, [string, string, string, string, string]>(
        `SELECT id FROM positions WHERE status = 'closed' AND exit_reason = 'manual' AND symbol = ? AND side = ? AND mode = ?
            AND product = ? AND closed_at >= ? ORDER BY id`,
      )
      .all(g.symbol, g.side, s.lane, g.product, since)
      .filter(({ id }) => {
        const p = positionsRepo.getById(this.db, id)!;
        return this.mgr.heldQty(p) === excess;
      });
    if (rows.length !== 1) return false;
    const id = rows[0]!.id;
    const r = await this.mgr.reopenHeld(id, s.book, s.at);
    if (!r.reopened) return false;
    this.touched.add(id);
    auditRepo.append(this.db, "error", JSON.stringify({ positionId: id, symbol: g.symbol, qty: excess, rearmed: r.rearmed, held: r.held }), "P1", "alert:P1:row_reopened_held");
    this.alert("P1", "row_reopened_held", { positionId: id, symbol: g.symbol, qty: excess, rearmed: r.rearmed, held: r.held, flattened: r.flattened });
    this.traced(id, { kind: "row_reopened_held", qty: excess });
    return true;
  }

  /** A flatten for this orphan was already sent today (its 'orphan' row exists). */
  private orphanHandledToday(symbol: string, side: PositionSide): boolean {
    const startUtc = new Date(Date.parse(`${istDate(this.now())}T00:00:00Z`) - IST_OFFSET_MS).toISOString();
    return (
      this.db
        .query<{ id: number }, [string, string, string]>(
          "SELECT id FROM positions WHERE status = 'orphan' AND symbol = ? AND side = ? AND opened_at >= ? LIMIT 1",
        )
        .get(symbol, side, startUtc) !== null
    );
  }

  // ── helpers ─────────────────────────────────────────────────────────────────────

  /** H1 — does this snapshot show one of the day's known tagged orders WITH its tag? */
  private bookEchoesTags(s: Snapshot, sampleTag: string): boolean {
    const rows = this.db
      .query<{ b: string; t: string }, [string, string]>(
        "SELECT broker_order_id AS b, ordertag AS t FROM orders WHERE broker_order_id IS NOT NULL AND mode = ? AND ordertag LIKE ?",
      )
      .all(s.lane, `B${sampleTag.slice(1, 7)}%`);
    return rows.some((r) => s.byId.get(r.b)?.ordertag === r.t);
  }

  /** R1a review M5 — an intent still in flight / unresolved after the grace is audited (once). */
  private staleIntents(lane: PositionMode): void {
    const cutoff = new Date(this.now().getTime() - this.graceMs).toISOString();
    const rows = this.db
      .query<{ id: number; ordertag: string; role: string; state: string; position_id: number | null; updated_at: string }, [string, string]>(
        "SELECT id, ordertag, role, state, position_id, created_at AS updated_at FROM orders WHERE state IN ('intent','unknown') AND mode = ? AND created_at < ?",
      )
      .all(lane, cutoff);
    for (const r of rows) {
      this.alertOnce(`intent_stale:${r.ordertag}`, "P1", "intent_stale_in_flight", {
        ordertag: r.ordertag, role: r.role, state: r.state, positionId: r.position_id, since: r.updated_at,
      });
    }
  }

  /** One row's repair must never abort the pass for every other position: P1 and move on. */
  private rowError(positionId: number, e: unknown): void {
    if (e instanceof Error && e.name === "SimulatedCrash") throw e; // drills: a kill is a kill
    this.alert("P1", "supervisor_row_error", { positionId, message: errMsg(e) });
  }

  /** Quantity our OPEN rows hold on symbol + side (+ product, R3b) in the lane, excluding one row. */
  private openQty(lane: PositionMode, symbol: string, side: PositionSide, excludeId: number, product?: Product): number {
    const byProduct = product !== undefined ? " AND p.product = ?" : "";
    const args: (string | number)[] = [symbol, side, lane, excludeId, ...(product !== undefined ? [product] : [])];
    return (
      this.db
        .query<{ n: number | null }, (string | number)[]>(
          `SELECT SUM(${HELD_SQL}) AS n FROM positions p WHERE p.status = 'open' AND p.symbol = ? AND p.side = ? AND p.mode = ? AND p.id != ?${byProduct}`,
        )
        .get(...args)?.n ?? 0
    );
  }

  /** Quantity our books can explain (open + pending entries, which may be filling). */
  private explainedQty(lane: PositionMode, symbol: string, side: PositionSide): number {
    return (
      this.db
        .query<{ n: number | null }, [string, string, string]>(
          `SELECT SUM(${HELD_SQL}) AS n FROM positions p WHERE p.status IN ('open', 'pending') AND p.symbol = ? AND p.side = ? AND p.mode = ?`,
        )
        .get(symbol, side, lane)?.n ?? 0
    );
  }

  private entryOrderId(positionId: number): string | null {
    return (
      this.db.query<{ e: string | null }, [number]>("SELECT entry_order_id AS e FROM positions WHERE id = ?").get(positionId)?.e ??
      null
    );
  }

  /** Every broker order id our books know (positions legs + intents). */
  private trackedOrderIds(): Set<string> {
    const ids = new Set<string>();
    const rows = this.db
      .query<{ e: string | null; s: string | null; t: string | null; f: string | null }, []>(
        "SELECT entry_order_id AS e, sl_order_id AS s, target_order_id AS t, flatten_order_id AS f FROM positions",
      )
      .all();
    for (const r of rows) for (const id of [r.e, r.s, r.t, r.f]) if (id) ids.add(id);
    for (const r of this.db.query<{ b: string }, []>("SELECT broker_order_id AS b FROM orders WHERE broker_order_id IS NOT NULL").all()) {
      ids.add(r.b);
    }
    return ids;
  }

  private alert(level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    this.report.alerts += 1;
    try {
      this.alertSink({ level, code, payload });
    } catch {
      /* an alert sink must not stop convergence */
    }
  }

  /** Alert once ever for `key` (persisted as an audit row, so it survives restarts). */
  private alertOnce(key: string, level: SupervisorAlert["level"], code: string, payload: Record<string, unknown>): void {
    const seen = this.db.query<{ id: number }, [string]>("SELECT id FROM audit_log WHERE reason = ? LIMIT 1").get(`seen:${key}`);
    if (seen) return;
    auditRepo.append(this.db, "decision", JSON.stringify(payload), "SEEN", `seen:${key}`);
    this.alert(level, code, payload);
  }

  /**
   * Mark the repair on the position's trace (if any) and run `audit` inside it. Tracing can never
   * change a repair: a broken tracer only loses the mark (the audit row is still written, once).
   */
  private traced(positionId: number, attrs: TraceAttrs, audit?: () => void): void {
    let t: ReturnType<TraceRecorder["resume"]> | null = null;
    try {
      const traceId = positionsRepo.getById(this.db, positionId)?.traceId ?? null;
      if (traceId) {
        t = this.tracer.resume(traceId);
        t.mark("reconcile.repair", { positionId, ...attrs });
      }
    } catch {
      /* observability failure — swallowed by design */
    }
    if (!audit) return;
    if (t) runWithTrace(t, audit);
    else audit();
  }

  /** R24 — the IST trading date (never the UTC one: 00:00–05:30 IST is already today). */
  private today(): string {
    return istDate(this.now());
  }
}

/**
 * Quantity the broker holds for symbol + side: the day's net positions, plus — for a CNC long —
 * delivery holdings minus today's holdings sales. `pos` (a CNC row from an earlier day with no
 * holdings API) → Infinity: it cannot be proven gone, so it is never closed.
 */
function heldQty(s: Snapshot, symbol: string, side: PositionSide, pos: PositionRecord | null, product?: Product): number {
  // R3b — only the row's PRODUCT counts: the trader's own CNC shares are not our MIS position.
  const prod = pos?.product ?? product;
  const net = (s.net ?? [])
    .filter((p) => p.symbol === symbol && !p.holdingSale && (p.side ?? "LONG") === side && (prod === undefined || p.product === prod))
    .reduce((n, p) => n + p.qty, 0);
  if (side !== "LONG" || pos === null || pos.product !== "CNC") return net;
  if (s.holdings === null) return Number.POSITIVE_INFINITY;
  const held = s.holdings.filter((h) => h.symbol === symbol).reduce((n, h) => n + h.qty, 0);
  const sold = (s.net ?? []).filter((p) => p.symbol === symbol && p.holdingSale).reduce((n, p) => n + p.qty, 0);
  return net + held - sold;
}

/**
 * R3b — a trade of product `t` may belong to a row of product `want`. Lenient (default): an
 * unknown trade product matches — right for BLOCKING (N3) and for holding on a contradiction (G1).
 * Strict (R3b review L4): an unknown trade product does NOT match — for CORROBORATING a flat and
 * for PRICING an exit, where an unknown trade must never count as ours.
 */
function sameProduct(t: Product | undefined, want: Product | undefined, strict = false): boolean {
  if (want === undefined) return true;
  if (t === undefined) return !strict;
  return t === want;
}

function isOurTag(tag: string | undefined): boolean {
  return !!tag && !tag.startsWith(CANARY_TAG_PREFIX) && parseOrdertag(tag) !== null;
}

function vwap(trades: readonly BrokerTrade[]): number {
  const q = trades.reduce((n, t) => n + t.qty, 0);
  return trades.reduce((v, t) => v + t.qty * (t.price ?? 0), 0) / q;
}


/**
 * R3b — the trading window from THE NSE calendar (src/util/calendar.ts: the built-in NSE list +
 * NSE_HOLIDAYS), plus any `extraHolidays`. On a holiday (and on a read-only special session) the
 * supervisor is read-only.
 */
export function makeTradingWindow(extraHolidays: readonly string[] = [], calendar: TradingCalendar = nseCalendar()): (now: Date) => boolean {
  const off = new Set(extraHolidays);
  return (now) => calendar.inMarketHours(now) && !off.has(istDate(now));
}

/**
 * R1 review (part 1, H2) — after a same-day DB restore `sqlite_sequence` is restored too, so new
 * positions would re-use ids (and ordertags) the broker already saw today. Read today's order
 * book and trade book for OUR tags and move the positions sequence past the highest id seen.
 * Must run before any alert is accepted. Returns the highest seq seen (0 if none).
 */
export async function bumpTagSequence(db: Database, broker: Broker, now: () => Date, lane: PositionMode = "live"): Promise<number> {
  const today = new Date(now().getTime() + IST_OFFSET_MS).toISOString().slice(2, 10).replace(/-/g, "");
  let max = 0;
  const seen = (tag: string | undefined) => {
    const t = tag ? parseOrdertag(tag) : null;
    if (t && t.yymmdd === today && t.seq > max) max = t.seq;
  };
  for (const o of await broker.listOrders(lane)) seen(o.ordertag);
  for (const t of (await broker.listTrades?.(lane)) ?? []) seen(t.ordertag);
  if (max > 0) {
    const cur = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'positions'").get();
    if (!cur) db.query("INSERT INTO sqlite_sequence (name, seq) VALUES ('positions', ?)").run(max);
    else if (cur.seq < max) db.query("UPDATE sqlite_sequence SET seq = ? WHERE name = 'positions'").run(max);
  }
  return max;
}

/** Current wall-clock time in IST as "HH:MM" — IST is UTC+5:30, no DST. */
export function istHHMM(now: Date): string {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
}

function defaultAlert(db: Database): (a: SupervisorAlert) => void {
  return (a) => {
    getLogger().warn("supervisor_alert", { level: a.level, code: a.code, ...a.payload });
    auditRepo.append(db, "error", JSON.stringify(a.payload), a.level, `alert:${a.level}:${a.code}`);
  };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
