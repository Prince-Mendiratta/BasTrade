# Runbook: the exit watchdog's alerts (stop gap-through, exit reprice, entry TTL)

`src/execution/exitWatchdog.ts` runs on every supervisor-loop tick (15 s in market hours), both lanes.
The stop gap-through check also runs on its own **2 s** timer in market hours (09:00–15:35 IST on a
trading day; every 5 min otherwise) (since the equity order-type swap, an
SL-L gap is exited by this watchdog, not by the exchange). That pass reads only the in-memory price
and calls the broker only when it acts. Rows already mid-escalation, the entry TTL and the exit
reprice stay on the 15 s tick. So a gapped stop is:

- repriced about 5–7 s after the gap;
- flattened about 20–28 s after it;
- and an entry TTL acts within 15 s after it expires.

When the fast pass reads the book for a stop and finds nothing to do, it backs off for that stop:
10 s, then every 30 s. This happens when the stop's order is no longer working, or a kept stop's limit
cannot move. It resets as soon as the stop or the outcome changes, so it never holds Angel's ~1/s
order-book slot (overnight included).
The live lane needs a usable Angel session. It never sends or modifies a live order in SmartAPI's
15:15–15:20 entry block, and never reprices a square-off within 60 s of its deadline.

THE NUMBERS ARE THE TRADER'S DECISION (defaults: gap-through 5 s, 3 stop reprices, 3 gap flattens,
exit reprice after 5 s × 3, futures entry TTL 30 s, equity entry TTL 30 s).

Since the Dec 2026 equity order-type swap (`docs/runbooks/order-types.md`) all of this applies to
**equity** too: an equity entry is a LIMIT (it has a TTL: `eqEntryTtlS`), an equity stop is an SL-L (it
can be gapped through), and an equity flatten / square-off is a LIMIT (it can be left behind). A
position opened under the legacy `market_slm` policy (MARKET entry, SL-M stop) is never touched.

| P1 | What happened | What the system does | What you do |
|---|---|---|---|
| `stop_gapped_through` | The market stayed past a stop-limit's trigger and its limit did not fill (repriced up to 3 times, or the 2% SL-L cap could not reach the market). | Cancelled the target and the stop, sent one LIMIT exit (flatten). Its fill books a stop-loss (with the day lockout). | Watch it fill. If it sits unfilled, see `exit_reprice_exhausted`. |
| `stop_gap_flatten_failed` | That exit was rejected / cancelled unfilled, or could not be sent. | Re-armed the stop (and target) at once; a later cycle may try again (up to 3 exits per position). | Check why the exchange rejected it (LPP band, RMS, margin). |
| `stop_gap_flatten_exhausted` | **Every exit attempt failed.** | **Keeps the stop** and still moves its limit with a MODIFY only (never another exit), inside the 2% cap, so it can fill if the market comes back. | **The position is effectively UNPROTECTED: act by hand.** Close it in the Angel app (or place a stop you are happy with) and tell the developer. |
| `stop_gap_unpriceable` | No price to place an exit at. | Cancelled nothing; the stop and target stay working. | Check the LTP feed (`/api/metrics`). |
| `exit_reprice_exhausted` | A square-off / exit LIMIT was repriced 3 times and is still unfilled. | Nothing more (no 4th reprice). | **Close it by hand** before Angel's cut-off (equity 15:10, F&O 15:20). |
| `entry_ttl_cancel_unproven` | A LIMIT entry (futures, or equity `limit_sll`) past its 30 s TTL could not be proven cancelled. | Retries next tick. | Check the order book; cancel it by hand if it is still working. |

Unverified on Angel (F0 canary, `docs/runbooks/live-canary.md` §4 items 6–7): whether a MODIFY of an
already-triggered SL-L is accepted (if not, each reprice logs `stop_reprice_failed` and the watchdog
escalates sooner), whether a CANCEL is accepted inside 15:15–15:20, and whether Angel accepts an
equity STOPLOSS_LIMIT at all.

## Futures: the margin and risk figures stay at what was reserved

When a futures entry is accepted, BasTrade **reserves** two figures for the position: the exchange
margin (`capital_charge`, lots × margin per lot) and the ₹ loss if the stop is hit (`riskAtStop`).
They count against the futures margin budget and the daily loss budget for as long as the position is
open. They are **not reduced** when:

- the entry fills only partly and the rest is cancelled at the 30 s entry TTL (the position keeps the
  filled lots, but the budgets still count the full order), or
- part of the position is closed early (a partial stop or target fill).

This is deliberately conservative: the budgets may show less room than the position really uses, never
more. The figures are released in full when the position closes.
