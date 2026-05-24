// The pure decision engine. No I/O, no wall clock — everything arrives as an argument
// (see docs/specs/design-spec.md §3, §7). Live trading and backtest replay are two
// adapters around this same function.
//
// This implements the COMPLETE §7 gauntlet EXCEPT step 3 (idempotency), which is a
// stateful DB insert and lives in the webhook (Task 1.3). Every other step is here, in
// order — and the ordering matters: a SKIP returns immediately, so an earlier gate
// shadows every later one.

import type { DecideFn } from "./types.ts";

/**
 * Time-of-day in the Asia/Kolkata (IST) timezone, as minutes since midnight.
 * We must NOT assume the server runs in IST, so we project the injected Date into IST
 * explicitly via Intl. This stays deterministic: given the same Date, same result.
 */
function istMinutesOfDay(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  // Intl can emit "24" for midnight in hour12:false; normalize to 0.
  return (hour % 24) * 60 + minute;
}

/** Parse "HH:MM" into minutes since midnight. */
function hhmmToMinutes(hhmm: string): number {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

export const decide: DecideFn = (signal, market, symbolConfig, settings, openPositions, day) => {
  // 1. Shared-secret check — proves the alert is ours. Fail-closed if no secret is
  //    configured: an empty `settings.webhookSecret` would otherwise let an empty/missing
  //    signal.secret through ("" === "" passes). Guards against config drift on a fresh DB
  //    or a restored backup where the secret was lost. Defense in depth — the dashboard PUT
  //    also rejects an empty webhookSecret.
  if (settings.webhookSecret.length === 0 || signal.secret !== settings.webhookSecret) {
    return { type: "SKIP", reason: "bad_secret" };
  }

  // 2. Direction gate — v1 is long-only, entry-only; only BUY is accepted.
  if (signal.action !== "BUY") {
    return { type: "SKIP", reason: "bad_action" };
  }

  // 3. Idempotency — handled statefully in the webhook (Task 1.3), not in the pure engine.

  // 4. Symbol gate — must be on the approved list AND enabled.
  if (symbolConfig === undefined || !symbolConfig.enabled) {
    return { type: "SKIP", reason: "symbol_not_allowed" };
  }

  // 5. Re-entry lock — a stop-loss exit today bars re-entry (target exits do not).
  if (day.stoppedOutToday.includes(symbolConfig.symbol)) {
    return { type: "SKIP", reason: "stopped_out_today" };
  }

  // 6. Morning capital re-confirmation — no trading until the trader confirms today's capital.
  if (!day.capitalConfirmed) {
    return { type: "SKIP", reason: "capital_not_confirmed" };
  }

  // 7. Kill-switch — killSwitch true = ARMED = trading allowed; false = disarmed.
  if (!settings.killSwitch) {
    return { type: "SKIP", reason: "kill_switch_off" };
  }

  // 8. Trading-hours window (IST). Bounds are inclusive on both ends.
  const nowMin = istMinutesOfDay(market.now);
  const startMin = hhmmToMinutes(settings.tradingStart);
  const endMin = hhmmToMinutes(settings.tradingEnd);
  if (nowMin < startMin || nowMin > endMin) {
    return { type: "SKIP", reason: "outside_hours" };
  }

  // 9. One position per symbol — never stack into an existing open position.
  if (openPositions.some((p) => p.symbol === symbolConfig.symbol)) {
    return { type: "SKIP", reason: "position_exists" };
  }

  // 10. Global max-open cap.
  if (openPositions.length >= settings.maxOpenPositions) {
    return { type: "SKIP", reason: "max_positions" };
  }

  // 11. Daily max-loss halt — tripped upstream once realizedPnl breaches maxDailyLoss.
  if (day.halted) {
    return { type: "SKIP", reason: "daily_loss_halt" };
  }

  // 12. Price-band guard. Fail-safe: a non-finite reference price or LTP can NEVER trade.
  if (!Number.isFinite(signal.price) || !Number.isFinite(market.ltp)) {
    return { type: "SKIP", reason: "outside_price_band" };
  }
  const floor = signal.price * (1 - symbolConfig.bandLowerPct / 100);
  const ceil = signal.price * (1 + symbolConfig.bandUpperPct / 100);
  if (market.ltp < floor || market.ltp > ceil) {
    return { type: "SKIP", reason: "outside_price_band" };
  }

  // 13. Capital fit — qty × LTP must fit the remaining (un-deployed) capital.
  const cost = symbolConfig.qty * market.ltp;
  const remaining = settings.totalCapital - day.deployedCapital;
  if (cost > remaining) {
    return { type: "SKIP", reason: "insufficient_capital" };
  }

  // 14. PLACE — protective levels are derived from the ACTUAL fill price downstream,
  // so the intent only carries the configured percentages.
  //
  // J.1 — the optional strategyId from the alert flows through as metadata. The pure engine
  // does NOT key any rule off it (idempotency stays symbol+action+barTime), but threading
  // it onto the OrderIntent lets OrderManager persist it onto positions.strategy_id.
  //
  // K.3 — mode is derived from the same (settings, symbolConfig) snapshot the gauntlet ran
  // against. Stamping it on the intent lets RoutingBroker route by the gauntlet's lane,
  // closing the global_paper_mode race window between gauntlet and broker placement. Mirrors
  // src/broker/routing.ts:resolveMode so a future tweak to the rule must update both places.
  const mode: "paper" | "live" =
    settings.globalPaperMode || symbolConfig.paperMode === true ? "paper" : "live";

  return {
    type: "PLACE",
    order: {
      symbol: symbolConfig.symbol,
      side: "BUY",
      qty: symbolConfig.qty,
      product: symbolConfig.product,
      slPct: symbolConfig.slPct,
      targetPct: symbolConfig.targetPct,
      strategyId: signal.strategyId ?? null,
      mode,
    },
  };
};
