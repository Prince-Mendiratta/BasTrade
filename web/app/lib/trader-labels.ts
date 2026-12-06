// THE trader-facing labels map (Wave 2 F6). Every reason the core writes to the activity log —
// why an alert did not trade (SKIP), why it is waiting (HOLD), and every alert the system raises
// (`alert:P1:<kind>` / `alert:P2:<kind>`) — in plain English, with what to do about it.
//
// Sources of truth: src/engine/types.ts (SkipReason), src/execution/alertWorker.ts (extra SKIP /
// HOLD reasons), and the P1/P2 emitters in src/execution, src/broker, src/notify, src/index.ts, with the
// runbooks docs/runbooks/exit-watchdog.md and docs/runbooks/square-off.md. A kind that is not here
// still shows (its raw code), so a new core reason is never hidden — add it here.

export type LabelTone = "info" | "warn" | "urgent";

export interface TraderLabel {
  /** Short label for a badge or table cell. */
  label: string;
  /** What it means, one sentence. */
  meaning: string;
  /** What to do, or null when nothing is needed. */
  action: string | null;
  /** info = the rules did their job; warn = look at it; urgent = act now. */
  tone: LabelTone;
}

const L = (label: string, meaning: string, action: string | null = null, tone: LabelTone = "info"): TraderLabel => ({
  label,
  meaning,
  action,
  tone,
});

const CHECK_ANGEL = "Check the position in the Angel app.";
const TELL_DEV = "Tell Prince.";

// ── Why an alert did not trade (SKIP), or is waiting (HOLD) ─────────────────────────

export const REASON_LABELS: Readonly<Record<string, TraderLabel>> = {
  // The engine's rules (src/engine/types.ts SkipReason).
  bad_secret: L("Wrong webhook secret", "The alert did not carry the right secret, so it was ignored.", "Check the secret in the TradingView alert matches Settings.", "warn"),
  bad_action: L("Not BUY, SELL or EXIT", "The alert said something other than BUY, SELL or EXIT.", "Check the TradingView alert message.", "warn"),
  duplicate: L("Duplicate alert", "The same alert (symbol, side and bar) already arrived once."),
  symbol_not_allowed: L("Symbol not set up", "This symbol is not on the Symbols page, or it is switched off.", "Add or enable it on Symbols if you want it traded."),
  short_requires_mis: L("Shorts are MIS only", "A SELL on a delivery (CNC) symbol. Shorts are intraday only."),
  side_not_allowed: L("Side switched off", "This symbol's Long or Short switch is off for this side."),
  stopped_out_today: L("Stopped out today", "This symbol (or, for futures, this index or MCX commodity) hit its stop-loss today, so no new entry until midnight."),
  capital_not_confirmed: L("Capital not confirmed", "Today's capital has not been confirmed yet.", "Press Start the day on the Today page.", "warn"),
  kill_switch_off: L("Kill switch off", "The kill switch is disarmed, so every new entry is blocked.", "Turn trading back on in Settings → Trading.", "warn"),
  outside_hours: L("Outside trading hours", "The alert came outside the entry window (or on a market holiday). MCX has its own hours: Settings → MCX."),
  position_exists: L("Already in a position", "There is already an open trade on this symbol (or this index, for futures)."),
  max_positions: L("Max positions reached", "The maximum number of open positions is already in use."),
  daily_loss_halt: L("Daily loss limit hit", "Today's losses reached the daily max-loss, so trading stopped for the day."),
  outside_price_band: L("Outside price band", "The alert price was too far from the live price, so it was not trusted."),
  insufficient_capital: L("Not enough capital", "The trade would use more capital than is left today."),
  // Futures (Wave 2 F2–F4).
  futures_not_configured: L("Futures are OFF", "A futures setting or the futures margin budget is not set, so futures do not trade.", "Fill in Settings → Money & risk (futures margin budget, max loss per futures trade).", "warn"),
  invalid_exit_config: L("Stop/target not usable", "This symbol's stop-loss or target is missing or zero.", "Fix the stop and target on Symbols.", "warn"),
  contract_unresolved: L("No futures contract", "No tradeable contract was found for this index or commodity today (on MCX: every month may be past its roll day or blocked by Angel, or MCX contracts are not loaded).", "Check the symbol on Symbols; " + TELL_DEV.toLowerCase(), "warn"),
  expiry_cutoff: L("Expiry-day cut-off", "The contract expires today and it is past the expiry-day cut-off time."),
  band_ref_unavailable: L("No reference price", "The price the band is checked against (spot or chart contract) had no live price.", "Check the feed on Today → Health.", "warn"),
  band_ref_invalid: L("Band reference not allowed", "An equity symbol has a futures band reference.", "Re-save the symbol on Symbols.", "warn"),
  margin_unavailable: L("No margin figure", "Angel's margin per lot was missing or too old, so the futures trade was not sized.", "Check Today → Health (margin). If it stays, " + TELL_DEV.toLowerCase(), "warn"),
  insufficient_margin: L("Margin budget used up", "This trade needs more margin than is left in today's futures margin budget."),
  notional_cap: L("Leverage cap reached", "This trade would take total futures exposure past the leverage cap."),
  risk_per_trade: L("Too much risk per trade", "The loss at the stop would be more than the max ₹ risk per trade.", "Use fewer lots or a tighter stop, or raise the limit on Futures."),
  risk_budget: L("Daily risk budget used", "Today's losses plus the risk of open trades plus this one would pass the daily max-loss."),
  fut_carry_disabled: L("Carry-forward is off", "Overnight (NRML) futures are not built yet; only intraday (MIS) futures trade."),
  // MCX M4 / M8 — the MCX segment.
  segment_disabled: L("MCX is switched off", "An alert came for an MCX symbol while MCX trading is off, so it was not traded.", "Turn MCX on in Settings → MCX when you want MCX traded.", "info"),
  exchange_mismatch: L("Wrong exchange's contract", "The contract found for this symbol is on a different exchange than the symbol names, so nothing was traded.", TELL_DEV, "warn"),
  // Trading rules v3 (GO LONG / GO SHORT / EXIT).
  delayed_data_alert: L("Delayed chart refused", "The alert came from a delayed TradingView chart (e.g. NSE_DLY), 15 minutes late, so it was not traded.", "Put the alert on a real-time chart.", "warn"),
  exit_not_enabled: L("EXIT not used here", "An EXIT alert came for a symbol on the entry-only rules; it was ignored.", "Switch the symbol to Long / short / exit on Symbols, or remove the EXIT alert."),
  exit_no_position: L("Nothing to exit", "An EXIT came but there was no open trade (for example, the stop-loss had already closed it)."),
  exit_strategy_mismatch: L("Other indicator's alert", "The trade was opened by a different indicator (strategyId), so this EXIT or reversal left it alone.", "Check the strategyId in the TradingView alerts.", "warn"),
  exit_older_than_position: L("Alert older than the trade", "The trade was opened on the same or a later candle than this alert, so the alert did not close it."),
  position_pending: L("Entry still being placed", "The trade's entry was not confirmed at Angel yet, so it could not be closed; the alert waits a little."),
  entry_cancelled: L("Entry cancelled", "The EXIT (or reversal) came while the trade's entry order was still waiting to fill, so the entry was cancelled; nothing was bought or sold."),
  reverse_closing: L("Closing before reversing", "The open trade is being closed; the opposite trade opens once the close is confirmed."),
  reverse_close_failed: L("Reversal stopped", "The open trade could not be closed, so the opposite trade was NOT opened. The trade keeps its stop-loss.", CHECK_ANGEL, "urgent"),
  exit_close_failed: L("EXIT failed", "The trade could not be closed on the EXIT alert. It keeps its stop-loss.", CHECK_ANGEL, "urgent"),
  exit_broker_flat: L("Already closed at Angel", "The EXIT (or reversal) found no position at Angel — it was closed by hand — so nothing was sold.", CHECK_ANGEL, "warn"),
  bar_time_invalid: L("Unreadable candle time", "The alert's candle time ({{time}}) could not be read, so no trade was opened: no EXIT could ever be matched to it.", "Check the TradingView alert message (\"barTime\": \"{{time}}\").", "warn"),
  // Extra SKIP reasons the alert worker writes.
  stale: L("Alert too old", "The alert arrived too late to act on safely."),
  no_session: L("Not logged in to Angel", "There is no Angel session today.", "Press Start the day on the Today page.", "warn"),
  live_blocked_echo_unverified: L("Live blocked (safety check)", "Live orders stay off until the order-tag check is proven on the live canary.", TELL_DEV, "warn"),
  // HOLD — waiting, retried automatically.
  ltp_cold: L("Waiting for a price", "No live price yet for this symbol; the alert is retried."),
  ltp_unhealthy: L("Price feed stale", "The live price is too old; the alert waits for a fresh one."),
  session_stale: L("Angel session old", "The Angel session is from an earlier day.", "Press Start the day on the Today page.", "warn"),
  session_reminting: L("Re-logging in to Angel", "The Angel session is being renewed; the alert waits."),
  session_dead: L("Angel login stopped", "Automatic logins have stopped for today.", "Press Start the day on the Today page.", "urgent"),
  order_stream_down: L("Order updates down", "The order-update connection is down; the alert waits."),
  tag_sequence_unverified: L("Starting up", "The system is checking today's order tags before live orders; the alert waits."),
  entry_auth_requeued: L("Retrying after login", "Angel refused the order for the login token; it is retried once after re-login."),
  // The alert inbox's outcomes (alert_inbox.reason; src/execution/alertWorker.ts).
  placed: L("Order placed", "The alert was accepted and its entry order was sent."),
  entry_failed: L("Entry failed", "The entry order was sent but failed at the broker, so no position opened.", "Check Angel's order book for the reason (margin, price band, RMS).", "warn"),
  place_failed: L("Entry not sent", "The entry order could not be placed, so no position opened.", "Check Today → Health; " + TELL_DEV.toLowerCase(), "warn"),
  reservation_missing: L("Entry not reserved", "The capital reservation for this entry was missing, so nothing was sent.", TELL_DEV, "warn"),
  entry_unresolved: L("Entry status unknown", "Whether the entry order reached Angel is not known yet; the system keeps checking.", "Check Angel's order book if it does not clear in a few minutes.", "warn"),
  // Webhook rejects (no decision).
  invalid_json: L("Unreadable alert", "The alert message was not valid JSON.", "Check the TradingView alert message.", "warn"),
  invalid_strategy_id: L("Bad strategy id", "The alert's strategy id had characters that are not allowed.", "Check the TradingView alert message.", "warn"),
  payload_too_large: L("Alert too large", "The alert message was too long.", "Check the TradingView alert message.", "warn"),
  settings_missing: L("Settings missing", "The core has no settings row.", TELL_DEV, "urgent"),
};

// ── Alerts the system raises (alert:P1:<kind> / alert:P2:<kind>) ────────────────────

const ACT_BY_HAND = "Close it by hand in the Angel app (or place your own stop), then tell Prince.";

export const ALERT_LABELS: Readonly<Record<string, TraderLabel>> = {
  // Start-up, session, feeds, margin.
  boot_not_ready: L("Core not ready", "The core started but is not deciding alerts yet.", TELL_DEV, "urgent"),
  scrip_master_stale: L("Old instrument list", "Angel's instrument list could not be downloaded; yesterday's copy is in use.", TELL_DEV, "warn"),
  scrip_master_refresh_failed: L("Instrument list not refreshed", "Today's instrument list failed its checks; the old one is kept and retried.", TELL_DEV, "warn"),
  margin_refresh_failed: L("Margin figures not updating", "Angel's margin per lot could not be fetched for a futures contract.", "Futures may skip with 'No margin figure'. " + TELL_DEV, "warn"),
  feed_handshake_rejected: L("Price feed refused", "Angel refused the live price connection for a reason other than the login.", TELL_DEV, "urgent"),
  feed_subscription_problem: L("Price not subscribed", "A contract or reference price could not be added to the live feed.", TELL_DEV, "warn"),
  // MCX M1 — fail-safe pages (MCX cannot trade yet; these mean a row exists that should not).
  feed_held_unsubscribed: L("Open position has no price", "A position we hold is on an exchange the live feed cannot subscribe: no price, so no software stop and no exit repricing.", ACT_BY_HAND, "urgent"),
  squareoff_segment_unwired: L("No automatic square-off (MCX)", "An open intraday position is on a segment our end-of-day square-off does not handle yet (MCX): it will not be squared off automatically.", ACT_BY_HAND, "urgent"),
  mcx_pnl_unknown_halt: L("MCX halted for today", "An MCX position closed with its profit/loss unknown (no ₹-per-point figure), so the daily loss limit may have been passed: new MCX entries in that lane are stopped until tomorrow.", "Book its profit/loss by hand from the Angel app, then tell Prince.", "urgent"),
  mcx_master_invalid: L("MCX contract list doesn't match", "Angel's instrument list disagrees with our MCX contract table for a commodity (e.g. its lot size changed), so that commodity is not traded until the table is checked.", TELL_DEV, "warn"),
  mcx_point_value_missing: L("MCX contract value unknown", "An MCX position has no ₹-per-point figure, so its profit/loss, risk and exposure are not counted and new futures entries are blocked.", "Book its profit/loss by hand from the Angel app, then tell Prince.", "urgent"),
  // MCX M7a — the daily MCX checks (src/execution/mcxChecks.ts).
  mcx_review_expiring: L("MCX commodity stops soon", "Within 10 trading days an MCX commodity will stop taking new trades: the next contract it would trade has not been checked against MCX's contract rules yet.", "Tell Prince: the MCX contract details need re-checking before that day.", "warn"),
  mcx_review_expired: L("MCX commodity stopped", "An MCX commodity is no longer taking new trades: the contract it would trade now has not been checked against MCX's contract rules.", "Tell Prince: the MCX contract details need re-checking before it can trade again.", "urgent"),
  mcx_review_check_failed: L("MCX contract check did not run", "The daily check of which MCX contracts can still be traded could not run for a commodity.", TELL_DEV, "warn"),
  mcx_devolvement_expected_missing: L("MCX option dates missing", "Angel's instrument list is missing MCX option rows for some commodities, so every MCX day is treated as an early-close day: the MCX square-off and last entry run 30 minutes early.", TELL_DEV, "urgent"),
  mcx_calendar_config_ignored: L("MCX calendar setting ignored", "One or more MCX calendar settings (holidays, closing times, option-expiry days) were ignored, so MCX trades on the built-in calendar for those dates.", TELL_DEV, "urgent"),
  mcx_calendar_config_issue: L("MCX calendar setting to check", "An MCX calendar setting overrides MCX's own list (or MCX is off and a setting has a problem): check it is intended.", TELL_DEV, "warn"),
  mcx_calendar_coverage_low: L("MCX calendar running out", "MCX's published holiday list or trading hours run out soon (or already have): after the last covered day, MCX takes no new trades until the next list is added.", "Tell Prince: MCX's new holiday list or trading-hours circular needs adding.", "warn"),
  mcx_checks_error: L("MCX daily checks failed","One of the daily MCX checks could not run.", TELL_DEV, "warn"),
  paper_mcx_lapse_failed: L("Paper MCX orders not expired", "The MCX closing time could not be read, so today's paper MCX orders were not expired at the MCX close; they expire before the next day's first price.", TELL_DEV, "warn"),
  // MCX M7 — the evening (live MCX square-off, supervisor, calendar).
  squareoff_no_window: L("No square-off time today (MCX)", "An open intraday MCX position has no automatic square-off today: MCX is closed today, or its calendar has no data for today.", ACT_BY_HAND, "urgent"),
  scrip_refresh_window_empty: L("Contract list not refreshed", "The daily refresh of Angel's contract list is set at or after the MCX open, so it cannot run today.", TELL_DEV, "urgent"),
  mcx_cutoff_hold: L("MCX stop not put back (Angel's cut-off)", "An MCX position's stop or target was missing after Angel's MCX square-off time; Angel accepts no new order now, so its own square-off closes it.", CHECK_ANGEL, "urgent"),
  feed_exchange_unsupported: L("Symbol has no price feed", "An enabled symbol's contract is on an exchange the live feed cannot subscribe, so it gets no price and cannot trade.", TELL_DEV, "urgent"),
  ltp_no_ticks: L("No live prices", "No price has arrived for any symbol; the feed is reconnecting.", "Watch Today → Health. If it does not recover, " + TELL_DEV.toLowerCase(), "urgent"),
  ltp_symbol_stale: L("Price stale for a symbol", "One symbol has had no price for a while.", "Check Today → Health.", "warn"),
  order_updates_down: L("Order updates down", "The connection that reports fills is down.", CHECK_ANGEL + " " + TELL_DEV, "urgent"),
  session_credentials_rejected: L("Angel login rejected", "Angel rejected the login details; automatic logins stopped for today.", "Fix the MPIN / TOTP, then press Start the day on the Today page.", "urgent"),
  session_mint_failed: L("Angel login failed", "An automatic login failed; it will retry.", null, "warn"),
  session_auth_error: L("Angel session problem", "Angel refused the session and no automatic re-login will run.", "Press Start the day on the Today page.", "urgent"),
  session_remint_exhausted: L("Re-logins used up", "Today's automatic re-logins are used up.", "Press Start the day on the Today page if trading stops.", "urgent"),
  session_rejected_after_mint: L("New session refused", "Angel refused a session right after it was made; retrying after a pause.", null, "warn"),
  session_mint_stuck: L("Angel login stuck", "A login has been running for over 30 seconds.", TELL_DEV, "warn"),
  no_session: L("No Angel session", "It is past 09:10 and there is no Angel session today.", "Press Start the day on the Today page.", "urgent"),
  session_mint_attempts_exhausted: L("Logins used up", "Today's automatic login attempts are used up.", "Press Start the day on the Today page.", "urgent"),
  // Alert worker.
  alert_stale: L("Alert too old", "An alert arrived too late and was not traded."),
  fired_at_skew: L("Clock looks wrong", "Several alerts looked late only by TradingView's time stamp.", TELL_DEV, "warn"),
  live_refused_session_stale: L("Live refused: not logged in", "A live entry was refused because there is no Angel session today.", "Press Start the day on the Today page before 09:15.", "urgent"),
  fut_margin_unavailable: L("Futures skipped: no margin", "A futures alert was skipped because the margin per lot was missing or old.", "Check Today → Health (margin).", "warn"),
  fut_margin_fallback_live_blocked: L("Estimated margin refused for live", "The paper-only margin estimate reached a live entry; it was refused.", TELL_DEV, "urgent"),
  live_blocked_echo_unverified: L("Live blocked (safety check)", "Live orders stay off until the order-tag check is proven.", TELL_DEV, "warn"),
  // Trading rules v3.
  reverse_close_failed: L("Reversal failed", "A reversal could not close the open trade, so the new side was not opened. The old trade keeps (or got back) its stop-loss.", CHECK_ANGEL, "urgent"),
  exit_close_failed: L("EXIT failed", "An EXIT alert could not close the trade. It keeps (or got back) its stop-loss.", CHECK_ANGEL, "urgent"),
  delayed_data_alert: L("Delayed chart", "An alert came from a delayed TradingView chart (NSE_DLY): its signals are 15 minutes late. It was refused.", "Put the alerts on real-time charts.", "urgent"),
  exit_broker_flat: L("EXIT: already flat at Angel", "An EXIT or reversal found the position already closed at Angel (by hand), so it sent nothing. Its stop may still be working at Angel until the system confirms the close.", "Check Angel: if the position is really closed, cancel its old stop.", "urgent"),
  delayed_data_exit: L("EXIT from a delayed chart", "An EXIT came from a delayed TradingView chart (NSE_DLY). It was still acted on (closing reduces risk), but the chart is 15 minutes late.", "Put the alerts on real-time charts.", "warn"),
  exit_position_pending: L("EXIT not applied", "An EXIT waited for its trade's entry to fill and gave up; the trade may still be open (it has its stop-loss).", CHECK_ANGEL, "warn"),
  entry_auth_requeued: L("Entry retried after login", "Angel refused an entry for the login token; it is retried once."),
  // Exit watchdog (docs/runbooks/exit-watchdog.md).
  exit_watchdog_error: L("Exit watchdog error", "One exit-watchdog step failed.", TELL_DEV, "urgent"),
  entry_ttl_cancel_unproven: L("Old entry not cancelled", "A futures entry past its time limit could not be proven cancelled.", "Check Angel's order book; cancel it by hand if it is still working.", "urgent"),
  stop_gapped_through: L("Price jumped past the stop", "The market moved past the stop without filling it; the system sent an exit.", "Watch it fill.", "warn"),
  stop_gap_flatten_failed: L("Exit after a gap failed", "That exit was refused; the stop and target were put back.", "Check why Angel refused it (price band, margin).", "urgent"),
  stop_gap_flatten_exhausted: L("ACT BY HAND: stop not working", "Every exit attempt after the price jumped past the stop failed. The position is effectively unprotected.", ACT_BY_HAND, "urgent"),
  stop_gap_unpriceable: L("No price to exit at", "No live price to place the exit at; the stop and target stay.", "Check the price feed on Today → Health.", "urgent"),
  exit_reprice_exhausted: L("ACT BY HAND: exit not filling", "An exit order was repriced the maximum number of times and is still not filled.", "Close it by hand before Angel's cut-off (equity 15:10, F&O 15:20, MCX 15 minutes before MCX closes).", "urgent"),
  // Square-off (docs/runbooks/square-off.md).
  squareoff_error: L("Square-off error", "The day-end square-off failed to run.", CHECK_ANGEL + " " + TELL_DEV, "urgent"),
  squareoff_no_session: L("Square-off: not logged in", "No Angel session at square-off time, so no live exit can be sent.", "Generate the session, or close by hand in the Angel app.", "urgent"),
  eod_late: L("Late paper square-off", "A paper intraday position from an earlier day was closed now."),
  squareoff_entry_cancel_unproven: L("Square-off: entry not cancelled", "A working entry could not be proven cancelled at square-off.", CHECK_ANGEL, "urgent"),
  squareoff_entry_unresolved: L("Square-off: entry unknown", "An entry has no Angel order id yet at square-off.", CHECK_ANGEL, "warn"),
  squareoff_missed: L("Square-off missed", "The system was down at square-off time; Angel's own square-off will close it.", CHECK_ANGEL, "urgent"),
  squareoff_stuck: L("Square-off exit not filling", "A square-off exit is still working a minute after it was sent.", CHECK_ANGEL, "urgent"),
  squareoff_cancel_unproven: L("Square-off: cancel not proven", "A stop/target cancel could not be proven; the stop stays and nothing new is sent.", CHECK_ANGEL, "warn"),
  squareoff_stop_possibly_gone: L("Square-off: stop may be gone", "The stop was cancelled and then the order book could not be read.", CHECK_ANGEL, "urgent"),
  squareoff_target_possibly_gone: L("Square-off: target may be gone", "The target was cancelled and then the order book could not be read.", CHECK_ANGEL, "warn"),
  squareoff_entry_possibly_gone: L("Square-off: entry may be gone", "The rest of an entry was cancelled and then the order book could not be read.", CHECK_ANGEL, "warn"),
  squareoff_leg_possibly_gone: L("Square-off: an order may be gone", "An older stop/target was cancelled and then the order book could not be read.", CHECK_ANGEL, "warn"),
  squareoff_book_unreadable: L("Square-off: order book unreadable", "Angel's order book could not be read, so this round did nothing.", null, "warn"),
  squareoff_unresolved: L("Square-off: result unknown", "Whether the square-off exit reached Angel is unknown.", CHECK_ANGEL, "urgent"),
  squareoff_failed: L("Square-off refused", "The square-off exit was refused; the stop was put back and it will retry.", null, "warn"),
  squareoff_gave_up: L("ACT BY HAND: square-off gave up", "The square-off failed 3 times. The stop stays; Angel's own square-off is the backstop (₹20 per order).", "Close it by hand in the Angel app before Angel's cut-off.", "urgent"),
  expiry_contract_open: L("Expiring contract still open", "A position is still open in a contract that expires today.", "Close it by hand before 15:15.", "urgent"),
  calendar_coverage_low: L("Holiday calendar running out", "The NSE holiday list ends within 30 days.", TELL_DEV, "warn"),
  squareoff_unpriced: L("Square-off: no price", "No price to send the futures square-off at; the stop stays, it retries.", "Check the price feed.", "warn"),
  squareoff_not_held: L("Already closed by hand", "The square-off found the position already closed (you closed it)."),
  squareoff_stop_rearmed: L("Stop put back", "After a failed square-off round, the stop was put back."),
  squareoff_stop_not_rearmed: L("Stop NOT put back", "After a failed square-off round, the stop could not be put back.", ACT_BY_HAND, "urgent"),
  squareoff_missed_stop_rearmed: L("Stop put back (missed square-off)", "After a missed square-off, a position without a stop got its stop back.", CHECK_ANGEL, "warn"),
  squareoff_missed_stop_not_rearmed: L("No stop (missed square-off)", "After a missed square-off, the stop could not be put back.", ACT_BY_HAND, "urgent"),
  squareoff_fill_no_price: L("Square-off price unknown", "A squared-off trade was booked without a price, so its P&L is blank.", "Take the price from the contract note."),
  mis_overnight_eod_unpriced: L("Closed by Angel overnight", "Angel squared off an intraday position while the system was down; P&L is blank.", "Take the price from that day's contract note.", "warn"),
  // Operations (Wave 2 R5, scripts/ops; docs/runbooks/deploy.md). Raised by the disk check and the
  // deploy / rollback tools as audit rows; they do not affect trading directly.
  disk_low: L("Disk space low", "The server's disk is getting full; the trading database needs room to write.", TELL_DEV, "warn"),
  release_damaged: L("Installed version damaged", "Files the running version needs are missing (for example removed by a cleanup); a restart would fail.", "Do not restart anything. " + TELL_DEV, "urgent"),
  deploy_failed: L("Update failed", "A software update failed its checks; the previous version is kept or was put back automatically.", "Check the dashboard loads. " + TELL_DEV, "warn"),
  rollback_failed: L("Update AND roll-back failed", "A software update failed and putting the previous version back also failed.", CHECK_ANGEL + " " + TELL_DEV, "urgent"),
  // Supervisor.
  tradebook_unreadable: L("Trade book unreadable", "Angel's trade book could not be read.", null, "warn"),
  positions_unreadable: L("Positions unreadable", "Angel's position book could not be read.", CHECK_ANGEL, "urgent"),
  holdings_unreadable: L("Holdings unreadable", "Angel's holdings could not be read.", null, "warn"),
  entry_unresolved_no_echo: L("Entry status unknown", "An entry order could not be matched in Angel's order book.", CHECK_ANGEL, "urgent"),
  entry_unknown_evidence: L("Entry status unknown", "An entry is missing but Angel holds more than expected.", CHECK_ANGEL, "urgent"),
  pending_entry_missing_but_held: L("Entry vanished but held", "An entry order disappeared while Angel holds unexplained quantity.", CHECK_ANGEL, "urgent"),
  positions_unreadable_skip: L("Positions skipped", "Open positions were not checked this round (position book unreadable).", null, "warn"),
  mixed_account_hold: L("Your own trades in this symbol", "You have manual trades in this symbol today, so the system will not protect against them.", CHECK_ANGEL, "urgent"),
  fut_entry_block_hold: L("Futures stop waits for 15:20", "A futures stop must be put back inside Angel's 15:15–15:20 order block; it waits.", CHECK_ANGEL, "urgent"),
  rearm_failed: L("Stop failed, position closed", "Putting the stop/target back failed, so the position was closed."),
  rearm_held: L("Stop not put back yet", "The stop was not put back because it may already have filled.", CHECK_ANGEL, "urgent"),
  position_partially_exited_externally: L("Part closed outside the system", "Angel holds less than expected (part was closed elsewhere).", CHECK_ANGEL, "urgent"),
  position_book_contradicted: L("Angel's books disagree", "The position book says flat but the trade book does not.", CHECK_ANGEL, "urgent"),
  flat_uncorroborated_cancel: L("Looks closed: orders cancelled", "Angel shows the position flat; our stop and target were cancelled.", CHECK_ANGEL, "warn"),
  flat_uncorroborated: L("Looks closed, not confirmed", "Angel shows the position flat but nothing confirms it.", CHECK_ANGEL, "urgent"),
  naked_hold_escalation: L("No stop on a position", "A position has had no working stop for too long.", ACT_BY_HAND, "urgent"),
  naked_deadline_flatten: L("Closed: no stop", "A position without a stop for too long was closed.", null, "warn"),
  naked_deadline_stop_adopted: L("Stop found and kept", "A matching stop was found at the deadline and kept."),
  protect_failed_unsettled_stale: L("Old failed trade unsettled", "A closed trade from an earlier day could not be settled.", "Check it against the broker statement.", "warn"),
  order_resurrected: L("Order still working", "An order marked done is still working at Angel; it is tracked again.", null, "warn"),
  resurrect_failed: L("Order tracking error", "Re-tracking a working order failed.", TELL_DEV, "urgent"),
  excess_unknown_resolve_failed: L("Order check failed", "Checking an unknown order failed.", TELL_DEV, "warn"),
  flatten_working: L("Exit still working", "One of our exit orders is still working with no owner; it is left alone.", CHECK_ANGEL, "warn"),
  orphan_order_reducing: L("Old order left alone", "An old order of ours would reduce a held position, so it is not cancelled.", CHECK_ANGEL, "warn"),
  orphan_order_cancelled: L("Old order cancelled", "A stale order of ours was cancelled."),
  orphan_order_cancel_failed: L("Old order cancel failed", "Cancelling a stale order failed.", CHECK_ANGEL, "urgent"),
  manual_order: L("Manual order seen", "A working order that is not ours (manual) was seen; it is never touched."),
  late_leg_adopted: L("Late order adopted", "A late stop/target was adopted as the position's own."),
  surplus_exit_cancelled: L("Extra exit cancelled", "An older stop/target would exceed the held quantity; cancelled."),
  stray_shape_cancelled: L("Extra exit cancelled", "An untagged order that looked like an extra exit was cancelled.", null, "warn"),
  orphan_position: L("Unknown position at Angel", "Angel holds quantity the system cannot explain.", CHECK_ANGEL, "urgent"),
  orphan_protect_no_ltp: L("Unknown position: no price", "No price to protect an unexplained position.", CHECK_ANGEL, "urgent"),
  row_reopened_held: L("Position re-opened", "A position we thought closed is still held at Angel; protection was put back.", CHECK_ANGEL, "urgent"),
  intent_stale_in_flight: L("Order status unknown", "An order has been in an unknown state for too long.", CHECK_ANGEL, "urgent"),
  supervisor_row_error: L("Position check error", "Checking one position failed.", TELL_DEV, "urgent"),
  // Order manager, broker, store.
  exit_capacity_refused: L("Exit refused (too large)", "An exit would sell more than is held, so it was not sent.", CHECK_ANGEL, "urgent"),
  superseded_exit_filled: L("Old exit filled", "An older exit order filled; the remaining orders were resized."),
  late_entry_fill_unflattened: L("Late fill not closed", "An entry filled after the position was closed, with no price to close it.", ACT_BY_HAND, "urgent"),
  late_entry_fill_flattened: L("Late fill closed", "An entry filled after the position was closed; it was closed again.", null, "warn"),
  stop_evidence_hold: L("Stop not placed: may have filled", "The stop was not placed because Angel shows the quantity already gone.", CHECK_ANGEL, "urgent"),
  stop_unresolved_hold: L("Stop status unknown", "Whether the stop reached Angel is unknown.", CHECK_ANGEL, "urgent"),
  leg_oversized: L("Order larger than held", "A stop/target could not be reduced to the held quantity.", CHECK_ANGEL, "urgent"),
  flatten_failed_held: L("Exit failed, still held", "Closing a position failed while Angel still holds it.", ACT_BY_HAND, "urgent"),
  stray_order_cancel_failed: L("Stray order cancel failed", "Cancelling an unknown order of ours failed.", CHECK_ANGEL, "urgent"),
  stray_order_watch: L("Unknown order watched", "An order of ours could not be resolved; it is being watched.", null, "warn"),
  flatten_resent: L("Exit re-sent", "An exit that never reached Angel was sent again.", null, "warn"),
  flatten_absent_not_resent: L("Exit not needed", "An exit never reached Angel, but the position is no longer held."),
  flatten_recheck_unreadable: L("Exit check failed", "An exit never reached Angel and the position could not be re-checked.", CHECK_ANGEL, "urgent"),
  partial_exit_modify_unknown: L("Resize result unknown", "After a part-exit, resizing the stop/target had an unknown result.", CHECK_ANGEL, "urgent"),
  partial_exit_stop_oversized: L("Stop larger than held", "After a part-exit, the stop could not be resized.", CHECK_ANGEL, "urgent"),
  partial_exit_target_oversized: L("Target larger than held", "After a part-exit, the target could not be resized.", CHECK_ANGEL, "warn"),
  partial_exit_target_replaced: L("Target replaced", "After a part-exit, the target was replaced at the remaining quantity."),
  partial_exit_stop_replaced: L("Stop replaced", "After a part-exit, the stop was replaced at the remaining quantity."),
  partial_exit_target_missing: L("Target missing", "After a part-exit, the target could not be replaced; the stop still covers it.", null, "warn"),
  partial_exit_stop_unresolved: L("Stop status unknown", "After a part-exit, whether the new stop reached Angel is unknown.", CHECK_ANGEL, "urgent"),
  partial_exit_unprotected: L("Stop failed, position closed", "After a part-exit, the stop could not be replaced, so the position was closed.", null, "warn"),
  flatten_refused_hold: L("Exit refused, held", "An exit was refused because another exit may be working.", CHECK_ANGEL, "warn"),
  flatten_failed_hold: L("Exit failed, held", "Closing a not-yet-filled entry failed; it is being watched.", CHECK_ANGEL, "urgent"),
  entry_unpriced_flattened: L("Entry closed: no price", "An entry filled without a usable price, so it was closed.", null, "warn"),
  flatten_priced_stale: L("Exit priced on an old price", "A futures exit was priced on the last (old) price.", CHECK_ANGEL, "warn"),
  exit_above_freeze: L("Exit above the freeze limit", "A futures exit was larger than the exchange's per-order limit.", CHECK_ANGEL, "urgent"),
  ordertag_mismatch: L("Order does not match", "An Angel order carries our tag but a different contract, side or size.", TELL_DEV, "urgent"),
  duplicate_broker_order_id: L("Duplicate Angel order id", "Two of our orders got the same Angel order id.", TELL_DEV, "urgent"),
  // Health and alerting (Wave 2 R4, src/notify; docs/runbooks/alerts.md). The core's Telegram
  // messages use these same words (src/notify/labels.ts imports this file).
  inbox_backlog_stale: L("Alerts not being processed", "Alerts are waiting in the inbox and nothing is deciding them.", "Check Today → Health. If it does not clear in a few minutes, " + TELL_DEV.toLowerCase(), "urgent"),
  capital_not_confirmed: L("Capital not confirmed", "It is the morning check time and today's capital is not confirmed, so every alert will be skipped.", "Press Start the day on the Today page.", "urgent"),
  process_crash: L("Core crashed", "The core hit an unexpected error and is restarting.", "Wait for the 'core started' message. " + TELL_DEV, "urgent"),
  boot_fatal: L("Core cannot start", "The core could not finish starting (for example no instrument list at all) and is restarting.", CHECK_ANGEL + " " + TELL_DEV, "urgent"),
  db_unwritable: L("Database not writable", "The core cannot write to its database, so new alerts cannot be stored and fills cannot be recorded.", "Tell Prince now (the disk may be full). Until it is fixed, watch your open positions in the Angel app.", "urgent"),
  supervisor_failing: L("Position checks failing", "The supervisor that checks positions against Angel keeps failing, so the square-off and the exit watchdog may not run either.", "Watch your open positions in the Angel app. " + TELL_DEV, "urgent"),
  supervisor_stale: L("Position checks stopped", "The supervisor has not completed a pass for over a minute (failing or stuck), so the square-off and the exit watchdog may not run.", "Watch your open positions in the Angel app; close by hand before the cut-off if needed. " + TELL_DEV, "urgent"),
  order_poller_failing: L("Fill updates failing", "The order-book poller (the fill path in poller mode) keeps failing, so fills may not be seen.", CHECK_ANGEL + " " + TELL_DEV, "urgent"),
  webhook_inbox_unavailable: L("Alert refused (database)", "A TradingView alert arrived but could not be stored (database busy or full); TradingView retries up to 3 times, then it is lost.", "Tell Prince now. Check the dashboard and the Angel app for missed entries.", "urgent"),
  boot_optional_step_failed: L("Start-up step failed", "One optional start-up step failed (the core still started).", TELL_DEV, "warn"),
  drain_timeout: L("Shutdown cut short", "The core was stopping and an order step did not finish in time; the next start checks it against Angel.", CHECK_ANGEL + " " + TELL_DEV, "urgent"),
  maintenance_stale: L("Maintenance flag left on", "The maintenance flag has been on for a long time, so the watchdog that restarts a hung core is muted.", "If no deploy or migration is running, tell Prince to remove it.", "urgent"),
  paper_day_lapse_error: L("Paper day-end step failed", "Expiring paper futures orders could not be lapsed at the F&O close.", TELL_DEV, "warn"),
  alerting_misconfigured: L("Phone alerts misconfigured", "The Telegram or Healthchecks settings are incomplete, so phone alerts may be off.", TELL_DEV, "warn"),
};

/** A raw `alert:P1:<kind>` / `alert:P2:<kind>` reason → its level and kind, else null. */
export function parseAlertReason(reason: string | null | undefined): { level: "P1" | "P2"; kind: string } | null {
  const m = /^alert:(P1|P2):([a-z0-9_]+)$/.exec(reason ?? "");
  return m ? { level: m[1] as "P1" | "P2", kind: m[2]! } : null;
}

/** The label of a SKIP / HOLD / reject reason; an unknown code is shown as itself. */
export function reasonInfo(reason: string): TraderLabel {
  return REASON_LABELS[reason] ?? L(reason, "A reason this dashboard does not know yet.", null, "warn");
}

/** The label of a raised alert's kind; an unknown kind is shown as itself. */
export function alertInfo(kind: string): TraderLabel {
  return ALERT_LABELS[kind] ?? L(kind, "An alert this dashboard does not know yet.", "Check the core log.", "warn");
}

/**
 * Any audit-log reason → its trader label: `alert:P1:<kind>` → the alert map; a plain code → the
 * reason map; `mode_changed:…`-style operator notes and nulls → null (shown as they are).
 */
export function describeReason(reason: string | null | undefined): (TraderLabel & { level?: "P1" | "P2" }) | null {
  if (!reason) return null;
  const alert = parseAlertReason(reason);
  if (alert) return { ...alertInfo(alert.kind), level: alert.level };
  if (REASON_LABELS[reason]) return REASON_LABELS[reason]!;
  return null;
}
