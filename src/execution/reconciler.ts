// Startup reconciler — since Wave 2 R1b a thin compatibility wrapper around the PositionSupervisor
// (src/execution/supervisor.ts), which replaces it. The old read-only reconciler could only close
// rows; the supervisor converges DB and broker: it promotes missed fills (R01), never closes a row
// the broker still holds and re-arms missing protection (R05), books missed exits (R06), resolves
// leftover intents, settles protect_failed rows (from the trade book too) and detects orphans.
//
// `reconcile(deps)` keeps the old call shape. Without an order manager it builds one around the
// given broker, so its re-arms / exits route exactly as the live handlers' would. Production
// (bootstrap) passes the app's own OrderManager so the per-position locks are shared.

import type { Database } from "bun:sqlite";
import type { Broker } from "../broker/types.ts";
import type { TraceRecorder } from "../observability/trace.ts";
import { OrderManager } from "./orderManager.ts";
import { PositionSupervisor, type SupervisorDeps, type SupervisorReport } from "./supervisor.ts";

export interface ReconcileDeps {
  broker: Broker;
  db: Database;
  /** Injected clock so the EOD-vs-manual reason is deterministic in tests. */
  now: () => Date;
  /** v2 Batch A — repairs are marked on the repaired position's trace. Defaults to the global. */
  tracer?: TraceRecorder;
  /** R1b — the app's order manager (shared locks). Built around `broker` when omitted. */
  orderManager?: OrderManager;
  /** R1b — pass-through supervisor options (alert sink, orphan policy, lanes). */
  supervisor?: Partial<Pick<SupervisorDeps, "alert" | "orphanPolicy" | "lanes" | "inFlightGraceMs" | "ordertagEchoVerified" | "inTradingWindow" | "nakedMaxMs" | "flatUncorroboratedMaxMs" | "mcxTradingWindow" | "mcxOffsets">>;
}

/** One supervisor pass. Idempotent: safe to call at boot, on reconnect and on a timer. */
export async function reconcile(deps: ReconcileDeps): Promise<SupervisorReport> {
  const orderManager = deps.orderManager ?? new OrderManager(deps.broker, deps.db, deps.now, undefined, deps.tracer);
  return new PositionSupervisor({
    db: deps.db,
    broker: deps.broker,
    orderManager,
    now: deps.now,
    ...(deps.tracer !== undefined ? { tracer: deps.tracer } : {}),
    ...(deps.supervisor ?? {}),
  }).runOnce();
}
