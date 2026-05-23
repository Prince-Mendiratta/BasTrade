// The pure decision engine. No I/O, no wall clock — everything arrives as an argument
// (see docs/specs/design-spec.md §3, §7). Live trading and backtest replay are two
// adapters around this same function.
//
// SKELETON (Task 0.4): only the first gates of the §7 gauntlet are implemented here —
//   1. secret valid?      → else SKIP bad_secret
//   2. action == BUY?     → else SKIP bad_action
//   4. symbol allowed?    → else SKIP symbol_not_allowed
// The remaining gauntlet steps (idempotency, lockout, capital-confirmed, kill-switch,
// trading hours, existing position, max-positions, daily-loss halt, price-band guard,
// capital fit) are TODO(Task 1.2). Until then this is the "walking skeleton" path.

import type { DecideFn } from "./types.ts";

export const decide: DecideFn = (
  signal,
  _market,
  symbolConfig,
  settings,
  _openPositions,
  _day,
) => {
  // 1. Shared-secret check — proves the alert is ours.
  if (signal.secret !== settings.webhookSecret) {
    return { type: "SKIP", reason: "bad_secret" };
  }

  // 2. Direction gate — v1 is long-only, entry-only; only BUY is accepted.
  if (signal.action !== "BUY") {
    return { type: "SKIP", reason: "bad_action" };
  }

  // 4. Symbol gate — must be on the approved list AND enabled.
  if (symbolConfig === undefined || !symbolConfig.enabled) {
    return { type: "SKIP", reason: "symbol_not_allowed" };
  }

  // TODO(Task 1.2): steps 3, 5–13 of the gauntlet go here, in order.

  // 14. PLACE — protective levels are derived from the ACTUAL fill price downstream,
  // so the intent only carries the configured percentages.
  return {
    type: "PLACE",
    order: {
      symbol: symbolConfig.symbol,
      side: "BUY",
      qty: symbolConfig.qty,
      product: symbolConfig.product,
      slPct: symbolConfig.slPct,
      targetPct: symbolConfig.targetPct,
    },
  };
};
