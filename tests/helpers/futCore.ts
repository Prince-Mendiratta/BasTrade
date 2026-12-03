// F3 review round — a shared futures core for the integration / e2e tests: the REAL OrderManager +
// RoutingBroker over a PaperBroker (filled by ticks on "NFO:<token>") and an AngelBroker against the
// stateful mock SmartAPI (OS-picked port). The tick source can simulate a STALE feed: getLtp throws,
// getLastLtp still returns the last price and its age (the warm feed's behaviour past maxStalenessMs).

import type { Database } from "bun:sqlite";
import { openDb } from "../../src/store/db.ts";
import { AngelBroker } from "../../src/broker/angel.ts";
import { SmartApiRest } from "../../src/broker/smartApiRest.ts";
import { PaperBroker } from "../../src/broker/paper.ts";
import { RoutingBroker } from "../../src/broker/routing.ts";
import { OrderManager, type OrderManagerOptions } from "../../src/execution/orderManager.ts";
import type { OrderTypePolicy } from "../../src/execution/orderPolicy.ts";
import { settingsRepo } from "../../src/store/repositories.ts";
import type { OrderIntent } from "../../src/engine/types.ts";
import type { TickHandler, TickSource } from "../../src/broker/types.ts";
import type { MockSmartApi } from "./mockSmartApi.ts";
import { reason, runFut } from "./futures.ts";
import { nfoResolver } from "./nfo.ts";

export const DATE = "2026-12-01";
export const ist = (hhmm: string, date = DATE): number => Date.parse(`${date}T${hhmm}:00.000+05:30`);
export const K = "NFO:58875"; // NIFTY29DEC26FUT

export class Ticks implements TickSource {
  readonly px = new Map<string, number>();
  /** Labels whose price is STALE: getLtp throws, getLastLtp still answers (with staleAgeMs). */
  readonly stale = new Set<string>();
  staleAgeMs = 45_000;
  private handlers: TickHandler[] = [];
  getLtp(label: string): number {
    const p = this.px.get(label);
    if (p === undefined) throw new Error(`no LTP for ${label}`);
    if (this.stale.has(label)) throw new Error(`stale LTP for ${label}`);
    return p;
  }
  getLastLtp(label: string): { price: number; ageMs: number } | undefined {
    const p = this.px.get(label);
    return p === undefined ? undefined : { price: p, ageMs: this.stale.has(label) ? this.staleAgeMs : 0 };
  }
  onTick(h: TickHandler): () => void {
    this.handlers.push(h);
    return () => (this.handlers = this.handlers.filter((x) => x !== h));
  }
  async emit(label: string, price: number): Promise<void> {
    this.px.set(label, price);
    this.stale.delete(label);
    for (const h of [...this.handlers]) await h(label, price);
  }
}

export interface FutCore {
  db: Database;
  ticks: Ticks;
  angel: AngelBroker;
  paper: PaperBroker;
  broker: RoutingBroker;
  mgr: OrderManager;
  clock: { t: number };
  /** Detach the current OrderManager from the order-update stream (restartMgr). */
  unsubscribe?: () => void;
  /** The order-type policy the OrderManager is built with (absent = CURRENT_ORDER_POLICY). */
  policy?: OrderTypePolicy;
}

export function buildFutCore(baseUrl: string, opts: { mgr?: OrderManagerOptions; policy?: OrderTypePolicy } = {}): FutCore {
  const clock = { t: ist("10:00") };
  const db = openDb(":memory:");
  settingsRepo.ensureDefault(db);
  const ticks = new Ticks();
  const resolver = nfoResolver();
  const angel = new AngelBroker({
    rest: new SmartApiRest({ baseUrl, apiKey: "k", getJwt: () => "jwt", orderTimeoutMs: 1000, readTimeoutMs: 2000, readMinIntervalMs: 0 }),
    resolver,
    ltpSource: ticks,
    db,
    protectiveTimeoutMs: 1000, // a mock "slow" placement (> 1 s) is an ambiguous (unknown) outcome
  });
  const paper = new PaperBroker({
    db,
    ltpSource: ticks,
    slippageTicksFor: () => 1,
    tickSizeFor: () => 0.05,
    now: () => new Date(clock.t),
    contractFacts: (k) => {
      try {
        return resolver.byKey(k);
      } catch {
        return undefined;
      }
    },
  });
  const broker = new RoutingBroker({ db, paper, live: angel });
  const core: FutCore = { db, ticks, angel, paper, broker, mgr: null as unknown as OrderManager, clock, ...(opts.policy ? { policy: opts.policy } : {}) };
  restartMgr(core, opts.mgr);
  return core;
}

/** (Re)build the core's OrderManager on the same DB + brokers — a process restart (or the first boot). */
export function restartMgr(core: FutCore, opts: OrderManagerOptions = {}): OrderManager {
  core.unsubscribe?.();
  const mgr = new OrderManager(core.broker, core.db, () => new Date(core.clock.t), core.policy, undefined, {
    instruments: nfoResolver(),
    unknownLookup: { sleep: async () => {}, ordertagEchoVerified: true },
    cancelConfirm: { sleep: async () => {}, delaysMs: [0, 0] },
    ...opts,
  });
  core.unsubscribe = core.broker.onOrderUpdate((u) => mgr.handleOrderUpdate(u));
  core.mgr = mgr;
  return mgr;
}

/** decide() for a NIFTY1! alert (2 lots by default), from the F2 fixture. */
export function futAlert(over: { action?: "BUY" | "SELL"; paper?: boolean; product?: "MIS" | "NRML"; lots?: number } = {}): OrderIntent {
  const d = runFut({
    signal: { action: over.action ?? "BUY" },
    config: { lots: over.lots ?? 2, paperMode: over.paper ?? false, product: over.product ?? "MIS" },
    settings: { maxRiskPerTrade: 60_000, maxDailyLoss: 200_000, futLeverageCap: 5, futMarginBudget: 1_000_000 },
  });
  if (d.type !== "PLACE") throw new Error(`expected PLACE, got ${reason(d)}`);
  return d.order;
}

/** Push the mock SmartAPI's current state of `orderId` to the core (the WS push). */
export async function pushLive(core: FutCore, api: MockSmartApi, orderId: string): Promise<void> {
  const o = api.get(orderId);
  await core.angel.emitOrderUpdate({
    orderId: o.orderid,
    status: o.status === "complete" ? "FILLED" : o.status === "open" ? "OPEN" : o.status === "rejected" ? "REJECTED" : "CANCELLED",
    filledQty: o.filled,
    ...(o.avg > 0 ? { avgPrice: o.avg } : {}),
    ...(o.ordertag ? { ordertag: o.ordertag } : {}),
  });
}

/** Audit reasons matching a prefix (alerts land as `alert:<level>:<code>`). */
export function audits(db: Database, like: string): string[] {
  return db.query<{ reason: string }, [string]>("SELECT reason FROM audit_log WHERE reason LIKE ? ORDER BY id").all(like).map((r) => r.reason);
}
