// The pure decision engine. No I/O, no wall clock — everything arrives as an argument
// (see docs/specs/design-spec.md §3, §7). Live trading and backtest replay are two
// adapters around this same function.
//
// This implements the COMPLETE §7 gauntlet EXCEPT step 3 (idempotency), which is a
// stateful DB insert and lives in the webhook (Task 1.3). Every other step is here, in
// order — and the ordering matters: a SKIP returns immediately, so an earlier gate
// shadows every later one.
//
// Batch B (v2) — long AND short entries. BUY opens a LONG, SELL opens a SHORT. Final order:
//    1 bad_secret · 2 bad_action · (3 idempotency, webhook) · 4 symbol_not_allowed ·
//    4a short_requires_mis · 4b side_not_allowed · 5 stopped_out_today ·
//    6 capital_not_confirmed · 7 kill_switch_off · 8 outside_hours · 9 position_exists ·
//   10 max_positions · 11 daily_loss_halt · 12 outside_price_band · 13 insufficient_capital
// The two side gates sit right after the symbol gate (they are static properties of the
// symbol's configuration) and before the day lockout. short_requires_mis runs BEFORE
// side_not_allowed so a SELL on a CNC symbol always reports the more specific reason.
//
// Wave 2 F2 — index futures (symbolConfig.kind = "FUT"). An EQ symbol with none of the F2 fields
// decides byte-identically (pinned by tests/unit/decide.futures.golden.test.ts). FUT additions:
//   4c futures_not_configured (also: an unknown kind) · 4d invalid_exit_config ·
//   4d' band_ref_invalid (EQ with a non-traded bandRef) · 4e contract_unresolved  (after 4)
//   4a short_requires_mis → EQ only (a FUT short is allowed under MIS and NRML)
//   5 lockout and 9 one-position → FUT: matched by the symbol OR its underlying (EQ: symbol, as before)
//   8 outside_hours → FUT ends at the earlier of tradingEnd and futLastEntry
//     (R3b: an EQ entry window also ends at lastEntryTime when the settings carry it)
//   8a expiry_cutoff → the contract expires today and (NRML, at any time | MIS, past futExpiryCutoff)
//   12 band → against bandRef (band_ref_unavailable when that LTP is missing); with a non-traded
//      bandRef the traded LTP must also sit within futMaxBasisPct (default 2%) of the reference
//   13 FUT replaces the notional capital fit with the leverage gates:
//      margin_unavailable · insufficient_margin · insufficient_capital · notional_cap ·
//      risk_per_trade · risk_budget
//   14 PLACE → qty = lots × lotSize, plus the contract snapshot, sizing and exit spec.
//
// Trading rules v3 (symbolConfig.signalMode "v3_long_short_exit"; absent = v2, unchanged) — see
// src/engine/signals.ts and docs/specs/trading-decisions-v3-signals.md:
//   2  bad_action → BUY, SELL and EXIT are valid wire actions
//   4x delayed_data_alert → an ENTRY whose signal.exchange ends _DLY (every symbol, v2 too: a
//      15-min-late chart); a _DLY EXIT, or a _DLY reversal's close half, still closes
//   4y bar_time_invalid → a v3 entry whose {{time}} cannot be read
//  12v invalid_exit_config → a v3 EQUITY points stop wider than 10% of the LTP
//   4  symbol_not_allowed → also an unknown signalMode; v2 + EXIT → exit_not_enabled
//   4v v3 + (EXIT, or an alert OPPOSITE to the open position) → the CLOSE path (closeGate), which
//      skips every entry gate: EXIT → { EXIT }, opposite → { REVERSE } (the new side is decided
//      again, through this whole gauntlet, once the caller has CONFIRMED the close)
//   4d v3 exits: a points stop (slPoints, default 30) and no target unless targetMode "fixed"
//
// MCX M4 — MCX commodity futures (symbolConfig.exchange "MCX", kind FUT). A symbol without `exchange`
// decides exactly as before (NSE / NFO). MCX differences (tests/unit/decide.mcx.test.ts):
//   4s segment_disabled → an MCX symbol while mcxEnabled is not true (right after the symbol gate)
//   4c futures_not_configured → also an exchange that does not fit the kind; MCX: mcxConfigured (the
//      shared futures dials + mcxMarginBudget > 0, never NFO's budget / last entry / expiry cut-off)
//   4c' fut_carry_disabled → MCX NRML always (no MCX carry-forward)
//   4d' band_ref_invalid → also bandRef "spot" on MCX (a commodity has no spot)
//   4x exchange_mismatch → the snapshot's exchange is not the one the symbol names (FUT, when named)
//   4e contract_unresolved → MCX: enabled + an explicit qtyUnit / pointValue pair + today < noEntryFrom
//   5  lockout → MCX also matches FUT:MCX:<underlying> (and, safe side, the legacy FUT:<underlying>)
//   8  outside_hours → MCX: the date's MCX window (src/engine/mcx.ts), never tradingStart / tradingEnd
//   8a expiry_cutoff → NFO only (an MCX expiry day is already refused at 4e)
//   12 basis → MCX reads mcxMaxBasisPct
//   13 insufficient_margin → MCX against mcxMarginBudget and the MCX rows' charges
//   4v v3 on MCX: a CLOSE (EXIT / a reversal's close half) needs the MCX session up to M2's
//      latestSquareOff (mcxCloseWindowOpen), never tradingStart / tradingEnd, and no entry gate
//      (not mcxEnabled, not the day's coverage); the new side runs every MCX gate above

import type { DecideFn, ExitSpec } from "./types.ts";
import { barTimeMs, closeGate, isDelayedExchange, isSignalAction, isV3, knownSignalMode, MAX_V3_EQ_STOP_PCT, positionFor, sideOfAction, v3ExitSpec } from "./signals.ts";
import {
  bandReferenceLtp,
  basisWithinBound,
  contractResolved,
  exitSpecOf,
  futuresConfigured,
  istDate,
  istMinutesOfDay,
  knownKind,
  knownSymbolExchange,
  mcxConfigured,
  sizeFutures,
  snapshotOf,
  strictHhmm,
  symbolSegment,
  underlyingOf,
  lockoutKeyFor,
} from "./futures.ts";
import { futuresRiskGate } from "./futuresRisk.ts";
import { mcxCloseWindowOpen, mcxEntryWindowOpen } from "./mcx.ts";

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

  // 2. Direction gate: BUY opens a LONG, SELL opens a SHORT, EXIT closes (v3 symbols only).
  //    Anything else (e.g. "CLOSE") is rejected.
  if (!isSignalAction(signal.action)) {
    return { type: "SKIP", reason: "bad_action" };
  }

  // 3. Idempotency — handled statefully in the webhook (Task 1.3), not in the pure engine.

  // 4. Symbol gate — must be on the approved list (an unknown signalMode is refused, never guessed).
  if (symbolConfig === undefined || !knownSignalMode(symbolConfig.signalMode)) {
    return { type: "SKIP", reason: "symbol_not_allowed" };
  }

  // MCX M4 — the symbol's segment comes from its CONFIG (exchange "MCX"), never from the snapshot.
  const segment = symbolSegment(symbolConfig);
  const isMcx = segment === "MCX_FUT";

  // 4v. v3 — an EXIT, or an alert opposite to the open position, is a CLOSE: it reduces risk, so no
  //     entry gate applies (not even `enabled`). The new side of a reversal is decided later, again
  //     through this whole gauntlet, once the caller has confirmed the close (never both at once).
  if (isV3(symbolConfig)) {
    const pos = positionFor(openPositions, symbolConfig);
    const opposite = signal.action !== "EXIT" && pos !== undefined && (pos.side ?? "LONG") !== sideOfAction(signal.action);
    if (signal.action === "EXIT" || opposite) {
      // MCX M4: the date's MCX session up to M2's latestSquareOff (Angel refuses AT its cut-off), whatever
      // mcxEnabled or the day's coverage say (closing reduces risk). NSE / NFO: tradingStart..tradingEnd.
      const nowMinutes = istMinutesOfDay(market.now);
      const windowOpen = isMcx
        ? mcxCloseWindowOpen(market.now, market.mcxDay)
        : nowMinutes >= hhmmToMinutes(settings.tradingStart) && nowMinutes <= hhmmToMinutes(settings.tradingEnd);
      const gate = closeGate(signal, pos, windowOpen);
      if ("skip" in gate) return { type: "SKIP", reason: gate.skip };
      return signal.action === "EXIT"
        ? { type: "EXIT", close: gate.close }
        : { type: "REVERSE", close: gate.close, to: sideOfAction(signal.action) };
    }
  } else if (signal.action === "EXIT") {
    if (!symbolConfig.enabled) return { type: "SKIP", reason: "symbol_not_allowed" };
    return { type: "SKIP", reason: "exit_not_enabled" };
  }
  // From here on the alert is an ENTRY (BUY / SELL).
  const action = signal.action;
  const isShort = action === "SELL";

  // 4x. v3 — a DELAYED chart ({{exchange}} "NSE_DLY", …) fires 15 minutes late: no ENTRY from it, on
  //     any symbol (a delayed EXIT, or a delayed reversal's close half, still closes — above).
  if (isDelayedExchange(signal.exchange)) {
    return { type: "SKIP", reason: "delayed_data_alert" };
  }

  //    …and an entry needs the symbol enabled.
  if (!symbolConfig.enabled) {
    return { type: "SKIP", reason: "symbol_not_allowed" };
  }

  // 4y. v3 (review L6) — an entry whose `{{time}}` cannot be read could never be closed by an EXIT
  //     (the bar order would be unprovable): refused up front.
  if (isV3(symbolConfig) && !Number.isFinite(barTimeMs(signal.barTime))) {
    return { type: "SKIP", reason: "bar_time_invalid" };
  }

  // 4s. MCX M4 — the MCX master switch: off (the default) refuses every MCX entry before any MCX
  //     setting, contract or time is even read. Live stays NSE / NFO-only until the trader turns it on.
  if (isMcx && settings.mcxEnabled !== true) {
    return { type: "SKIP", reason: "segment_disabled" };
  }

  const isFut = symbolConfig.kind === "FUT";

  // 4c. Futures are OFF until the futures risk settings and the symbol's futures fields are all
  //     configured (fail closed). Equity never reads them. An UNKNOWN kind (not absent / EQ / FUT)
  //     is refused here too — it must never fall into the equity path. MCX M4: so is an exchange that
  //     does not fit the kind (e.g. an equity on MCX); an MCX future needs the MCX settings instead.
  if (
    !knownKind(symbolConfig.kind) ||
    !knownSymbolExchange(symbolConfig) ||
    (isFut && !(isMcx ? mcxConfigured(symbolConfig, settings) : futuresConfigured(symbolConfig, settings)))
  ) {
    return { type: "SKIP", reason: "futures_not_configured" };
  }

  // 4c'. F3 review HIGH-1 — carry-forward futures are OFF until F7 builds overnight protection (a
  //      lapsed NRML stop would otherwise be re-armed at its old level with no gap check, or never).
  //      MCX M4: MCX carry-forward is off with no setting at all (tender / delivery is not designed).
  if (isFut && symbolConfig.product === "NRML" && (isMcx || settings.futCarryEnabled !== true)) {
    return { type: "SKIP", reason: "fut_carry_disabled" };
  }

  // 4d. The exit spec must be usable: % or points (points: FUT only, for now). v3: a points stop
  //     (default 30) for EQ and FUT, no target unless targetMode "fixed".
  const exit: ExitSpec | null = isV3(symbolConfig) ? v3ExitSpec(symbolConfig) : exitSpecOf(symbolConfig, isFut);
  if (exit === null) {
    return { type: "SKIP", reason: "invalid_exit_config" };
  }

  // 4d'. Equity has no band reference but its own traded LTP: a spot / chart_contract (or unknown)
  //      bandRef on an EQ symbol is refused, so the band can never skip the price that sizes the
  //      trade. Absent or "traded" is unchanged. (FUT validates bandRef at 4c.)
  if (!isFut && symbolConfig.bandRef !== undefined && symbolConfig.bandRef !== "traded") {
    return { type: "SKIP", reason: "band_ref_invalid" };
  }
  //      MCX M4: a commodity has no spot index to compare with.
  if (isMcx && symbolConfig.bandRef === "spot") {
    return { type: "SKIP", reason: "band_ref_invalid" };
  }

  // 4x. MCX M4 — a symbol that names its exchange must be handed a contract on that exchange. (A FUT row
  //     without one is NFO, and a non-NFO snapshot stays contract_unresolved below, as before M4.)
  const instrument = market.instrument;
  if (isFut && symbolConfig.exchange != null && instrument !== undefined && instrument.exchange !== symbolConfig.exchange) {
    return { type: "SKIP", reason: "exchange_mismatch" };
  }

  // 4e. A FUT entry needs the caller's resolved contract snapshot (never resolved here).
  if (isFut && !contractResolved(instrument, symbolConfig, istDate(market.now), settings)) {
    return { type: "SKIP", reason: "contract_unresolved" };
  }

  // 4a. Shorts are intraday (MIS) only — a delivery (CNC) short cannot be carried overnight.
  //     EQUITY only: a futures short is legitimate under MIS and NRML (carry-forward).
  if (!isFut && isShort && symbolConfig.product !== "MIS") {
    return { type: "SKIP", reason: "short_requires_mis" };
  }

  // 4b. Per-symbol side switches. Absent allowLong = ON (existing symbols keep trading long);
  //     absent allowShort = OFF (fail-safe — shorts are enabled symbol by symbol).
  const sideAllowed = isShort ? symbolConfig.allowShort === true : symbolConfig.allowLong !== false;
  if (!sideAllowed) {
    return { type: "SKIP", reason: "side_not_allowed" };
  }

  // 5. Re-entry lock — a stop-loss exit today bars re-entry (target exits do not). The lock
  //    is per SYMBOL, regardless of side: a stopped-out short also blocks a long, and vice versa.
  //    F2: a FUT symbol matches by the symbol OR its underlying (a lockout may be stored under
  //    "NIFTY"). EQ matches by symbol only, exactly as before F2.
  //    MCX M4: an MCX symbol matches FUT:MCX:<underlying>, and also a legacy FUT:<underlying> (a writer
  //    that predates the MCX key still locks it: the safe side). NFO is unchanged (FUT:<underlying>).
  const underlying = underlyingOf(symbolConfig);
  if (
    day.stoppedOutToday.includes(symbolConfig.symbol) ||
    (isFut && day.stoppedOutToday.includes(lockoutKeyFor(underlying))) ||
    (isMcx && day.stoppedOutToday.includes(lockoutKeyFor(underlying, "MCX")))
  ) {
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
  //    MCX M4: the MCX window of the date (M2's per-date times, resolved by the caller) — the summer /
  //    winter close and devolvement days move it; NSE's tradingStart / tradingEnd never bound it.
  if (isMcx && !mcxEntryWindowOpen(market.now, market.mcxDay, settings)) {
    return { type: "SKIP", reason: "outside_hours" };
  }
  const nowMin = istMinutesOfDay(market.now);
  const startMin = hhmmToMinutes(settings.tradingStart);
  // R3b — the entry window ends at the EARLIER of tradingEnd and lastEntryTime (the trader's
  // decision, default 14:55); a malformed lastEntryTime fails closed (no entry at all).
  const tradingEndMin = hhmmToMinutes(settings.tradingEnd);
  const lastEntryMin = settings.lastEntryTime === undefined ? tradingEndMin : (strictHhmm(settings.lastEntryTime) ?? -1);
  const eqEndMin = Math.min(tradingEndMin, lastEntryMin);
  // F2: a FUT entry window ends at the EARLIER of tradingEnd and futLastEntry (validated at 4c).
  // R3b: lastEntryTime is the EQUITY cut-off; futures keep their own futLastEntry.
  const endMin = isFut ? Math.min(tradingEndMin, strictHhmm(settings.futLastEntry) as number) : eqEndMin;
  if (!isMcx && (nowMin < startMin || nowMin > endMin)) {
    return { type: "SKIP", reason: "outside_hours" };
  }

  // 8a. Expiry day (IST) of the contract: no NRML (carry-forward) entry at all — it could only be
  //     carried into settlement — and no MIS entry after futExpiryCutoff. (MCX: never on the expiry day,
  //     at 4e — noEntryFrom is on or before it.)
  if (
    isFut &&
    !isMcx &&
    instrument?.expiry === istDate(market.now) &&
    (symbolConfig.product === "NRML" || nowMin > (strictHhmm(settings.futExpiryCutoff) as number))
  ) {
    return { type: "SKIP", reason: "expiry_cutoff" };
  }

  // 9. One position per symbol, EITHER side — never stack, and an opposite alert never
  //    closes or reverses an open position (SELL is not "close my long").
  //    F2: a FUT symbol also matches by underlying (another NIFTY contract is still NIFTY). EQ
  //    matches by symbol only, exactly as before F2 (a stray `underlying` on a row changes nothing).
  if (
    openPositions.some(
      (p) => p.symbol === symbolConfig.symbol || (isFut && (p.underlying ?? p.symbol) === underlying),
    )
  ) {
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
  //     F2: the TRADED LTP must be valid even when the band uses another reference — it sizes
  //     the trade — and a FUT LTP must be positive.
  if (!Number.isFinite(signal.price) || !Number.isFinite(market.ltp) || (isFut && !(market.ltp > 0))) {
    return { type: "SKIP", reason: "outside_price_band" };
  }
  //     F2: compare against bandRef (absent = the traded LTP, as before). Missing → fail closed.
  const refLtp = bandReferenceLtp(symbolConfig.bandRef, market);
  if (refLtp === null) {
    return { type: "SKIP", reason: "band_ref_unavailable" };
  }
  const floor = signal.price * (1 - symbolConfig.bandLowerPct / 100);
  const ceil = signal.price * (1 + symbolConfig.bandUpperPct / 100);
  if (refLtp < floor || refLtp > ceil) {
    return { type: "SKIP", reason: "outside_price_band" };
  }
  //     F2 (FUT): with a non-traded reference the band never saw the TRADED LTP, which sizes the
  //     trade — bound it against the reference (a bad tick / wrong-token LTP must not size it).
  if (isFut && (symbolConfig.bandRef ?? "traded") !== "traded" && !basisWithinBound(market.ltp, refLtp, settings, segment)) {
    return { type: "SKIP", reason: "outside_price_band" };
  }

  // K.3 — the routing lane (see step 14).
  const mode: "paper" | "live" =
    settings.globalPaperMode || symbolConfig.paperMode === true ? "paper" : "live";

  // 13 (FUT). Leverage gates replace the notional capital fit; then PLACE with lots × lotSize.
  //     A FUT symbol ALWAYS returns from this block: it can never reach the equity capital check.
  if (isFut) {
    if (instrument === undefined) {
      return { type: "SKIP", reason: "contract_unresolved" }; // unreachable after 4e; defensive
    }
    const sizing = sizeFutures(symbolConfig, settings, instrument, market.ltp, exit);
    const blocked = futuresRiskGate(sizing, instrument, settings, openPositions, day, market.now);
    if (blocked !== null) {
      return { type: "SKIP", reason: blocked };
    }
    return {
      type: "PLACE",
      order: {
        symbol: symbolConfig.symbol,
        side: action,
        qty: sizing.units,
        product: symbolConfig.product,
        slPct: symbolConfig.slPct,
        targetPct: symbolConfig.targetPct,
        strategyId: signal.strategyId ?? null,
        mode,
        instrument: snapshotOf(instrument),
        lots: sizing.lots,
        lotSize: sizing.lotSize,
        capitalCharge: sizing.capitalCharge,
        riskAtStop: sizing.riskAtStop,
        exit,
      },
    };
  }

  // 12v. v3 (review MED-2) — an EQUITY points stop wider than MAX_V3_EQ_STOP_PCT (10%) of the price
  //      (e.g. 30 points on a ₹25 stock: at or below zero) is refused, never placed and flattened.
  if (isV3(symbolConfig) && exit.mode === "points" && !(exit.sl <= (market.ltp * MAX_V3_EQ_STOP_PCT) / 100)) {
    return { type: "SKIP", reason: "invalid_exit_config" };
  }

  // 13. Capital fit — qty × LTP must fit the remaining (un-deployed) capital. Same rule for a
  //     short: the notional it opens is charged against capital exactly like a long.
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
  // (`mode` is computed just before step 13 so the FUT branch shares it.)

  return {
    type: "PLACE",
    order: {
      symbol: symbolConfig.symbol,
      side: action,
      qty: symbolConfig.qty,
      product: symbolConfig.product,
      slPct: symbolConfig.slPct,
      targetPct: symbolConfig.targetPct,
      strategyId: signal.strategyId ?? null,
      mode,
      // v3 — an EQUITY intent carries its points exit spec (v2 equity intents never have the key).
      ...(isV3(symbolConfig) ? { exit } : {}),
    },
  };
};
