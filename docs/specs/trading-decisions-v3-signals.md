# Trading decisions v3: go long / go short / exit signals

*Decided 3 Dec 2026 by Prince, on behalf of the trader. Applies first to index futures (NIFTY) and
MCX commodities. This replaces the v2 rules "entry-only", "an opposite alert is skipped" and
"exits only via SL/target". Built (branch `feat/v2-v3`) as an **opt-in per symbol**: a symbol's
signal mode "Long / short / exit" (`signalMode: v3_long_short_exit`); every other symbol keeps the v2
rules unchanged. See "How it was built" at the end.*

## The rules

The trader's indicators send three kinds of alert: **GO LONG**, **GO SHORT** and **EXIT**. BasTrade
keeps **one position per symbol** (plus the global max-open cap).

| Alert | Flat | Long | Short |
|---|---|---|---|
| **GO LONG** | open a long | ignore (already long) | **close the short, then open a long** |
| **GO SHORT** | open a short | **close the long, then open a short** | ignore (already short) |
| **EXIT** | ignore | close the long | close the short |

- **Stop-loss at the broker: 30 points from the entry, always.** It is the safety net in case an
  EXIT alert is late or never arrives.
- **No profit target.** Profit is taken only by the indicator's EXIT alert (the indicator does its
  own target and trailing logic).
- The intraday **day-end square-off** still applies.

## Safety rules (engineering, not trading choices)

1. **A reversal is two steps.** The new position opens only after the close is **confirmed** at the
   broker. If the close fails, the position stays as it was, keeps its stop, and an alert is sent;
   it never ends up doubled.
2. **An EXIT closes only the position its own indicator opened** (matched by `strategyId`).
3. **A late EXIT is still honoured** (closing reduces risk), but it never closes a position opened
   after the EXIT signal's candle.
4. **If the 30-point stop fills first,** a later EXIT or reversal close finds the position flat and is
   ignored. There is no double exit: this uses the square-off's proven cancel-confirm-then-exit
   path.
5. The stop is always at the broker. A position is never left without a stop or an exit in flight.

## Open points (to confirm with the trader)

- **"30 points" per instrument.** NIFTY: 30 × 65 = about ₹1,950 per lot. For commodities a point is a
  rupee per contract unit, so 30 means very different things (about ₹3,000/lot on crude; about 10%
  of price on natural gas). **Proposal:** 30 points as the default, overridable per symbol.
- **The day lockout after a stop-loss:** keep it only for the 30-point stop (assumed), or drop it.
- **Equity stocks:** do these rules also apply to stocks, or do stocks keep the v2 rules (fixed %
  stop and target, entry-only)?
- **The alert format:** EXIT alerts send `"action":"EXIT"`. Optionally `EXIT_LONG` / `EXIT_SHORT`,
  so a crossed signal can't close the wrong side.

## How it was built (engineering choices, for the trader to confirm)

- **Per symbol.** The dashboard's Symbols page has a "Signals" choice per symbol: *Entry only* (v2,
  the default) or *Long / short / exit* (v3). Stocks stay on v2 until the trader says otherwise.
- **The stop** is in points for every v3 symbol, stocks included: 30 by default, set per symbol
  ("Broker stop (points)"). **No target** by default; a target in points can be set per symbol.
- **A reversal closes first.** The close uses the end-of-day square-off's machinery (both protective
  orders proven cancelled, then one exit order for exactly the quantity held). The new side is
  decided again only once the close is **booked** (filled at the broker): the full entry checks then
  apply to it (the day lockout, the caps, capital, the entry hours, the 60-second staleness limit).
  If the close fails, the old position keeps (or gets back) its stop, nothing new opens, and the
  trader is alerted (`reverse_close_failed`).
- **An EXIT or a reversal closes only a position from an earlier candle** than its own alert. The
  indicator fires "EXIT (opposite signal)" and "GO SHORT" on the same candle; whichever arrives first,
  the EXIT never closes the short the reversal has just opened. **Exception (strategy alerts):** an EXIT
  on the opening alert's own candle closes the position when its `firedAt` (`{{timenow}}`) is at least
  2 seconds after the opening alert's (a strategy's stop can fill inside the entry's candle); either
  `firedAt` missing → ignored as before. A reversal's close keeps the strict rule.
- **The day lockout after a stop-loss is kept** (assumed): if the 30-point stop fills first, a later
  EXIT does nothing and a later GO LONG / GO SHORT on that symbol is skipped for the day.
- **A late EXIT is honoured** past the 60-second limit; a late GO LONG / GO SHORT is not (nothing
  happens, as before — including the close half of a late reversal).
- **Closing ignores the entry switches.** An EXIT or a reversal's close still runs when the kill
  switch is off, the symbol is switched off, the day's loss limit was hit, or after the last-entry
  time (14:55) — it only reduces risk. It needs the market open (trading start to trading end).
- **A delayed chart** (`{{exchange}}` ending `_DLY`, e.g. `NSE_DLY`): its GO LONG / GO SHORT never
  opens a position, on any symbol. Its EXIT is still acted on (closing reduces risk), with a warning;
  a delayed reversal closes the old side and opens nothing.
- **A stock's stop in points may not be wider than 10% of its price** (30 points suits NIFTY, not a
  ₹25 share): the alert is skipped and the Symbols page refuses to save it while it knows the price.
- **An EXIT never sells a position Angel no longer holds.** Before touching anything, BasTrade checks
  Angel's positions (and holdings, for a share carried from an earlier day): if the trader already closed
  it by hand, nothing is sent, the old stop is left as it is, and Prince is alerted. If Angel's answer
  cannot be read, the EXIT goes ahead as normal.
- **If Angel accepts the close and then rejects it,** the old position gets its stop back at once and
  the trader is alerted; for a reversal, nothing new opens.
- **Known limit:** an EXIT followed at once by a GO LONG on the same symbol (while the EXIT's close is
  still working) skips the GO LONG as "already in a position"; it is not retried.
- An entry whose candle time (`{{time}}`) cannot be read is refused: no EXIT could ever be matched to
  it.
- **The alert format:** `"action": "EXIT"` (no EXIT_LONG / EXIT_SHORT); all three alerts carry
  `"exchange": "{{exchange}}"`. See `docs/specs/tradingview-alert-setup.md`.

