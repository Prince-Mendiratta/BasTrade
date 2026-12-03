// The restart-drill invariants (audit 05 §6), checked against the DB and the mock broker's state.
// Returns human-readable violations; a drill passes when the list is empty.
//
//   I1  every broker net position has exactly one DB `open` row with a WORKING stop (or flat)
//   I2  every working broker order with our tag maps to a DB intent that is a live leg
//   I3  (Wave 2 R2) every inbox row is terminal, or 'received' within the staleness window, or
//       'processing' on an entry R1 has not resolved yet; ≤ 1 position per alert (checkInbox).
//       R3a review: 'failed' positions (never at the broker) are not counted, except that an alert
//       may have at most 1 + auth_requeued of them.
//   I4  today's realized P&L = Σ today's closed live P&L; deployed capital = Σ open live EQUITY cost
//       (F4: a futures row holds its MARGIN — capital_charge, derived from the rows — not a notional)
//   I5  ≤ 1 entry order per position; ≤ 1 working stop and ≤ 1 working target per position
//   I6  every stop-loss exit has its lockout row
//   I7  (R1 review 2) no working exit-side order can close more than its position still holds
//   I8  (equity order-type swap) no NSE MARKET / STOPLOSS_MARKET of ours ever reached the broker unless
//       its position recorded the legacy policy ('market_slm'): under limit_sll every equity order is
//       a LIMIT / SL-L (NSE refuses algo MARKET orders)

import type { Database } from "bun:sqlite";
import { parseOrdertag } from "../execution/ordertag.ts";
import { isDerivativeExchange } from "../market/segment.ts";
import { dayStateRepo, lockoutRepo, ordersRepo } from "../store/repositories.ts";
import type { MockSmartApi } from "./mockSmartApi.ts";

interface Row {
  id: number;
  symbol: string;
  side: string;
  qty: number;
  status: string;
  entry_price: number | null;
  entry_order_id: string | null;
  sl_order_id: string | null;
  target_order_id: string | null;
  exit_reason: string | null;
  pnl: number | null;
  closed_at: string | null;
  inst_exchange: string | null;
  inst_token: string | null;
  inst_kind: string | null;
}

/**
 * F3 — does DB row `r` hold the broker's net row `n`? Equity: by symbol (as before). NFO / MCX: by contract
 * (exchange + token) — Angel names an NFO row by its underlying ("NIFTY"), our row by the alert
 * symbol ("NIFTY1!"), and every expiry shares the underlying.
 */
function holds(r: Row, n: { symbol: string; token: string; exchange?: string }): boolean {
  // MCX M7 — an MCX contract likewise (Angel's symbolname is the commodity; ours "MCX:<ticker>").
  return isDerivativeExchange(n.exchange) ? r.inst_exchange === n.exchange && r.inst_token === n.token : r.symbol === n.symbol;
}

export function checkInvariants(db: Database, api: MockSmartApi, today: string): string[] {
  const v: string[] = [];
  const rows = db.query<Row, []>("SELECT * FROM positions WHERE mode = 'live'").all();
  const open = rows.filter((r) => r.status === "open");
  const working = api.working();

  // I1
  const net = [...api.net().values()].filter((n) => n.qty !== 0);
  for (const n of net) {
    const side = n.qty > 0 ? "LONG" : "SHORT";
    const mine = open.filter((r) => holds(r, n) && r.side === side);
    if (mine.length !== 1) {
      v.push(`I1: broker holds ${n.qty} ${n.symbol}, DB has ${mine.length} open row(s)`);
      continue;
    }
    const r = mine[0]!;
    // A legitimate partial exit: compare against what the row still HOLDS.
    const held = r.qty - ordersRepo.exitedQty(db, r.id);
    if (held !== Math.abs(n.qty)) v.push(`I1: ${n.symbol} broker ${Math.abs(n.qty)} vs row held ${held}`);
    if (!working.some((o) => o.orderid === r.sl_order_id)) v.push(`I1: position ${r.id} (${n.symbol}) has no working stop`);
  }
  for (const r of open) {
    if (!net.some((n) => holds(r, n))) v.push(`I1: open row ${r.id} but the broker is flat on ${r.symbol}`);
  }

  // I2
  for (const o of working) {
    if (!o.ordertag || !parseOrdertag(o.ordertag)) continue;
    const intent = ordersRepo.getByOrdertag(db, o.ordertag);
    if (!intent) {
      v.push(`I2: working ${o.orderid} (${o.ordertag}) has no intent`);
      continue;
    }
    const r = rows.find((x) => x.id === intent.positionId);
    const live = r && (r.status === "open" || r.status === "pending") && [r.entry_order_id, r.sl_order_id, r.target_order_id].includes(o.orderid);
    if (!live) v.push(`I2: working ${o.orderid} (${o.ordertag}) is not a live leg`);
  }

  // I4
  const day = dayStateRepo.get(db, today);
  const realized = rows
    .filter((r) => r.status === "closed" && r.pnl !== null && (r.closed_at ?? "").startsWith(today))
    .reduce((s, r) => s + r.pnl!, 0);
  if (Math.abs((day?.realizedPnl ?? 0) - realized) > 1e-6) v.push(`I4: realized ${day?.realizedPnl} vs Σ closed ${realized}`);
  const deployed = open.filter((r) => r.inst_kind !== "FUT").reduce((s, r) => s + r.qty * (r.entry_price ?? 0), 0); // entry × filled
  if (Math.abs((day?.deployedCapital ?? 0) - deployed) > 1e-6) v.push(`I4: deployed ${day?.deployedCapital} vs Σ open ${deployed}`);

  // I5
  const perPos = new Map<number, { E: number; S: number; T: number }>();
  for (const o of api.orders) {
    const t = o.ordertag ? parseOrdertag(o.ordertag) : null;
    if (!t) continue;
    const c = perPos.get(t.seq) ?? { E: 0, S: 0, T: 0 };
    if (t.role === "E") c.E += 1;
    if (t.role === "S" && o.status === "open") c.S += 1;
    if (t.role === "T" && o.status === "open") c.T += 1;
    perPos.set(t.seq, c);
  }
  for (const [id, c] of perPos) {
    if (c.E > 1) v.push(`I5: position ${id} has ${c.E} entry orders`);
    if (c.S > 1) v.push(`I5: position ${id} has ${c.S} working stops`);
    if (c.T > 1) v.push(`I5: position ${id} has ${c.T} working targets`);
  }

  // I7 — working exit-side remaining qty ≤ the position's held qty
  for (const o of working) {
    const t = o.ordertag ? parseOrdertag(o.ordertag) : null;
    if (!t || t.role === "E") continue;
    const r = rows.find((x) => x.id === t.seq);
    if (!r) continue;
    if (t.role === "X") {
      // An excess flatten: bounded by the entry's executed qty − the row's qty − other X.
      const e = api.orders.find((x) => x.orderid === r.entry_order_id);
      const otherX = api.orders
        .filter((x) => x.orderid !== o.orderid && x.ordertag && parseOrdertag(x.ordertag)?.role === "X" && parseOrdertag(x.ordertag)?.seq === r.id)
        .reduce((n, x) => n + (x.status === "open" ? x.quantity : x.filled), 0);
      const room = (e?.filled ?? 0) - r.qty - otherX;
      if (o.quantity - o.filled > room) v.push(`I7: excess ${o.orderid} can close ${o.quantity - o.filled}, position ${r.id} excess ${room}`);
      continue;
    }
    const held = r.status === "open" ? r.qty - ordersRepo.exitedQty(db, r.id) : 0;
    const left = o.quantity - o.filled;
    if (left > held) v.push(`I7: ${o.orderid} (${o.ordertype}) can close ${left}, position ${r.id} holds ${held}`);
  }

  // I8 — every tagged NSE MARKET / SL-M the broker ever saw belongs to a 'market_slm' row
  const policy = new Map(db.query<{ id: number; p: string | null }, []>("SELECT id, order_policy AS p FROM positions").all().map((r) => [r.id, r.p]));
  for (const o of api.orders) {
    if (isDerivativeExchange(o.exchange) || (o.ordertype !== "MARKET" && o.ordertype !== "STOPLOSS_MARKET")) continue;
    const t = o.ordertag ? parseOrdertag(o.ordertag) : null;
    if (!t) continue; // not ours (a manual order, a canary)
    const p = policy.get(t.seq) ?? null;
    if (p !== "market_slm") v.push(`I8: ${o.ordertype} ${o.orderid} (${o.symbolname}) reached the broker for position ${t.seq}, whose order policy is ${p ?? "NULL"}`);
  }

  // I6
  const locked = new Set(lockoutRepo.listSymbols(db, today));
  for (const r of rows) {
    if (r.exit_reason === "stop_loss" && (r.closed_at ?? "").startsWith(today) && !locked.has(r.symbol)) {
      v.push(`I6: stop-loss exit of ${r.symbol} without a lockout`);
    }
  }
  return v;
}

/**
 * I7 for MockBroker-based tests (the OCO-slot model of the central exit-capacity guard): for every
 * open / pending position, Σ unfilled working STOP qty + Σ flatten ≤ held, and the same for TARGETs
 * (one stop + one target may coexist as an OCO pair; a flatten consumes both slots).
 */
export function checkMockExitQty(db: Database, broker: import("../broker/mock.ts").MockBroker): string[] {
  const v: string[] = [];
  const rows = db.query<{ id: number; qty: number; status: string }, []>("SELECT id, qty, status FROM positions WHERE status IN ('open','pending')").all();
  for (const p of rows) {
    const exited = ordersRepo.listForPosition(db, p.id).reduce((n, i) => n + (i.role === "E" ? 0 : i.filledQty), 0);
    // A pending row holds what its entry already filled (e.g. a stop held while unresolved).
    const entryId = db.query<{ e: string | null }, [number]>("SELECT entry_order_id AS e FROM positions WHERE id = ?").get(p.id)?.e;
    const entryFilled = entryId && broker.getOrders().some((o) => o.id === entryId) ? broker.filledOf(entryId) : 0;
    const held = (p.status === "open" ? p.qty : entryFilled) - exited;
    const slot = { S: 0, T: 0, F: 0 };
    for (const o of broker.getOrders()) {
      if (o.status !== "OPEN" || !o.ordertag) continue;
      const t = parseOrdertag(o.ordertag);
      if (!t || t.seq !== p.id || t.role === "E" || t.role === "X") continue;
      // Executed part: what the broker reports, or what our books recorded from the updates.
      const recorded = ordersRepo.getByOrdertag(db, o.ordertag)?.filledQty ?? 0;
      const left = o.qty - Math.max(broker.filledOf(o.id), recorded);
      if (t.role === "S") slot.S += left;
      else if (t.role === "T") slot.T += left;
      else slot.F += left;
    }
    if (slot.S + slot.F > Math.max(held, 0)) v.push(`I7: position ${p.id} stop slot ${slot.S} + flatten ${slot.F} > held ${held}`);
    if (slot.T + slot.F > Math.max(held, 0)) v.push(`I7: position ${p.id} target slot ${slot.T} + flatten ${slot.F} > held ${held}`);
  }
  // I7 for role X (R1 re-verify addendum): Σ excess flattens (working or executed) ≤ the entry's
  // executed qty − the position's own qty; and no position's exits may execute more than its entry
  // did (a reverse position). Needs the mock's executed entry qty (skipped when the test drove
  // the entry by synthetic updates only, i.e. the mock shows 0 executed).
  const all = db.query<{ id: number; qty: number; status: string; e: string | null }, []>("SELECT id, qty, status, entry_order_id AS e FROM positions").all();
  for (const p of all) {
    if (!p.e || !broker.getOrders().some((o) => o.id === p.e)) continue;
    const entryFilled = broker.filledOf(p.e);
    if (entryFilled === 0) continue;
    let x = 0;
    let executed = 0;
    for (const o of broker.getOrders()) {
      const t = o.ordertag ? parseOrdertag(o.ordertag) : null;
      if (!t || t.seq !== p.id || t.role === "E") continue;
      executed += broker.filledOf(o.id);
      if (t.role === "X") x += o.status === "OPEN" || o.status === "FILLED" ? o.qty : broker.filledOf(o.id);
    }
    const excess = entryFilled - (p.status === "pending" ? 0 : p.qty);
    if (x > excess) v.push(`I7: position ${p.id} excess flattens ${x} > entry ${entryFilled} − qty ${p.qty}`);
    if (executed > entryFilled) v.push(`I7: position ${p.id} exits executed ${executed} > entry ${entryFilled} (reverse)`);
  }
  return v;
}

/**
 * Wave 2 R2 — I3 (+ the per-alert half of I5): every alert_inbox row is terminal (done / failed /
 * stale), or 'received' and still inside the staleness window, or 'processing' on a position whose
 * entry is still unresolved (pending, no entry order id: R1's supervisor owns it). A PLACE-done row
 * points at its position's acknowledged entry, and no alert opened more than one position.
 */
export function checkInbox(db: Database, now: Date, maxAlertAgeS: number): string[] {
  const v: string[] = [];
  type R = { id: number; state: string; decision: string | null; received_at: string; position_id: number | null; entry_order_id: string | null; auth_requeued: number };
  for (const r of db.query<R, []>("SELECT id, state, decision, received_at, position_id, entry_order_id, auth_requeued FROM alert_inbox").all()) {
    const all = db
      .query<{ id: number; status: string; entry_order_id: string | null }, [number]>("SELECT id, status, entry_order_id FROM positions WHERE inbox_id = ? ORDER BY id")
      .all(r.id);
    // R3a review N1 — strict: an alert has ONE position, except that one the auth re-queue put back
    // (auth_requeued=1) may have TWO, the EARLIER of which is 'failed' with no broker entry id (the
    // gateway refused its token). Any other shape is a double decide.
    const positions = all.filter((p) => p.status !== "failed");
    if (all.length > 1 + r.auth_requeued) v.push(`I5: alert ${r.id} has ${all.length} positions (re-queued ${r.auth_requeued})`);
    if (positions.length > 1) v.push(`I5: alert ${r.id} opened ${positions.length} positions`);
    if (all.length === 2 && r.auth_requeued === 1) {
      const first = all[0]!;
      if (first.status !== "failed" || first.entry_order_id !== null) {
        v.push(`I5: alert ${r.id} re-queued, but its earlier attempt is ${first.status}${first.entry_order_id !== null ? " with a broker entry id" : ""}`);
      }
    }
    if (r.state === "received") {
      const age = (now.getTime() - Date.parse(r.received_at)) / 1000;
      if (age > maxAlertAgeS) v.push(`I3: alert ${r.id} is still 'received' at ${age.toFixed(0)} s (> ${maxAlertAgeS} s)`);
      if (positions.length > 0) v.push(`I3: alert ${r.id} is 'received' but already has a position`);
    } else if (r.state === "processing") {
      const p = positions[0];
      if (!p || p.status !== "pending" || p.entry_order_id !== null) v.push(`I3: alert ${r.id} is 'processing' but its entry is settled (${p?.status ?? "no position"})`);
    } else if (r.state === "done" && r.decision === "PLACE") {
      const p = positions[0];
      if (!p || p.entry_order_id === null || p.entry_order_id !== r.entry_order_id) v.push(`I3: alert ${r.id} PLACE-done without its acknowledged entry`);
    } else if (!["done", "failed", "stale"].includes(r.state)) {
      v.push(`I3: alert ${r.id} in unknown state ${r.state}`);
    }
  }
  return v;
}
