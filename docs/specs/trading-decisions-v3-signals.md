# Trading decisions v3: go long / go short / exit signals

*Decided 3 Dec 2026 by Prince, on behalf of the trader. Applies first to index futures (NIFTY) and
MCX commodities. This replaces the v2 rules "entry-only", "an opposite alert is skipped" and
"exits only via SL/target". Not built yet: the build follows the order-types batch.*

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
