# Runbook: equity order types (limit_sll / market_slm)

**Why the change (Dec 2026, Prince's decision).** NSE rejects algo MARKET orders
(NSE/MSD/67753 §8.1.1.12). Angel's own documents contradict each other about MARKET orders, and
they say nothing about SL-M. An SL-LIMIT with our own gap is accepted everywhere.
(`docs/research/2026-11-28-algo/01-regulation.md` §2.3, §4.)

So equity now uses **`limit_sll`** by default. The old order types are kept as **`market_slm`** for
rollback. Index futures were already LIMIT / SL-L and are not affected by this setting.

## What each order is

| Order | `limit_sll` (default) | `market_slm` (legacy) |
|---|---|---|
| Entry | **LIMIT** at the live price ± `eqEntryBufferPct` (BUY above, SELL below), and always at least **one tick** through the price (on a stock under about ₹5, 0.2 % is less than a tick). It never pays more than the buffer, except that one-tick floor. | MARKET |
| Stop | **SL-LIMIT**. The trigger is the stop level (same as before); the limit is `eqStopLimitGapPct` beyond it. | SL-M at the stop level |
| Target | LIMIT at the target level (unchanged) | LIMIT at the target level |
| Flatten / square-off | **LIMIT** at the live price ∓ `eqExitBufferPct` (also at least one tick through it). If the feed is stale it uses the last price (P1 `flatten_priced_stale`), never the entry price. | MARKET |

The exit watchdog (`docs/runbooks/exit-watchdog.md`) covers what a LIMIT can leave behind. The
timings below use the defaults:

- **The price jumps past the stop's limit.** The stop has triggered but cannot fill. Under SL-M the
  exchange exited at once; under SL-L the watchdog does it. It checks every **2 s** on its own timer during market hours:
  - It sees the gap within 2 s.
  - Once the price has stayed beyond the trigger for 5 s, it moves the limit to the market (about
    5–7 s after the gap).
  - It does this up to 3 times, each about 5–7 s apart.
  - If the stop still has not filled, it cancels the stop and target and sends one LIMIT exit, about
    20–28 s after the gap.
  - P1 alerts tell you when to act by hand.
- **The entry does not fill.** It is cancelled once `eqEntryTtlS` has passed and closed `unfilled`.
  Nothing was bought, the capital is released, and there is no lockout. If part of it filled, that
  part is kept and gets its stop and target. This check runs on the 15 s supervisor loop, so a 30 s
  TTL acts after 30–45 s.
- **A square-off or flatten LIMIT is left behind by the market.** It is repriced up to 3 times, also
  on the 15 s loop (each about 5–20 s apart).

## The defaults are the trader's decision

| Setting | Default | Allowed | Why this default |
|---|---|---|---|
| `orderPolicy` | `limit_sll` | `limit_sll`, `market_slm` | NSE rule above |
| `eqEntryBufferPct` | 0.2 % | 0.05–0.5 % | A few ticks at every NSE price above about ₹5 (below that, the one-tick floor applies); 0.5 % is Angel's cash market-price-protection band |
| `eqExitBufferPct` | 0.2 % | 0.05–0.5 % | as above |
| `eqStopLimitGapPct` | 0.5 % | > 0, < 2 % | Same as futures; no NSE cap is known for equity (NFO's is 2 %) |
| `eqEntryTtlS` | 30 s | 5–600 s | Same as futures; under 5 s a marketable LIMIT may be cancelled before it can fill |

The API refuses an out-of-range value. If a stored value were ever invalid anyway, new equity entries
would be refused, while stops and exits use the defaults: a bad setting never blocks protection or an
exit.

## Where the settings live

The settings are stored in the `settings` table (`eq_order_policy`, `eq_entry_buffer_pct`,
`eq_exit_buffer_pct`, `eq_stop_limit_gap_pct`, `xw_eq_entry_ttl_s`). An empty (NULL) value means the
default.

Use the dashboard session to read or change them:

```
GET /api/order-settings                       → { settings: <stored>, effective: <in force> }
PUT /api/order-settings {"eqEntryBufferPct": 0.3}
PUT /api/order-settings {"eqEntryBufferPct": null}   # back to the default
```

Each change writes an `ORDER_SETTINGS` audit row. If `orderPolicy` changed, the row shows the old
and new value. The settings are re-read on every order, so no restart is needed.

## Rolling back to market_slm

```
PUT /api/order-settings {"orderPolicy": "market_slm"}
```

**A switch never changes an order that is already working.** Each position records the policy its
entry used (`positions.order_policy`). Everything later on that position uses the same policy: its
stop, target, re-arms, resizes, flatten and square-off. So:

- Positions opened **after** the switch use the new policy.
- Positions already open keep the old one. If you want one of them on the new policy, close it by
  hand.
- Rows from before this change were opened MARKET / SL-M. When the column was added, the migration
  set them to `market_slm` (futures rows excepted), so they are handled that way.
- A row with **no** recorded policy uses the **current** setting. This fails toward the order types
  NSE accepts. Every entry and every adopted orphan records its policy, so this only covers a code
  path that forgets to.

Go back with `{"orderPolicy": "limit_sll"}`, or `{"orderPolicy": null}` for the default.

## What is unverified on Angel (canary)

These are listed in `docs/runbooks/live-canary.md` §4, item 7. Until they are answered, the first live
equity trades should be watched:

- Does Angel accept STOPLOSS_LIMIT (variety STOPLOSS) on NSE equity INTRADAY / DELIVERY?
  - INTRADAY: the equity canary's SL-L probe answers it at ₹0 (`live-canary.md` §1, the
    `SL-L probe:` summary line). DELIVERY is not probed: a DELIVERY sell needs holdings.
  - If not, every stop is rejected. The position is then flattened at once with a LIMIT exit
    (`protect_failed`).
  - Roll back to `market_slm` straight away.
- What does Angel report while the stop is waiting for its trigger, and after it triggers? Check
  both the order book's `orderstatus` and the order-update push.
  - We assume "trigger pending" before the trigger and "open" after it.
  - The gap-through watchdog keys on the price, not on this status.
- Is a MODIFY of a triggered equity SL-L accepted? The gap-through reprice depends on it. If it is
  refused, the watchdog moves to cancel and LIMIT exit sooner.
- Is a marketable LIMIT left as it is, or converted?
- A LIMIT inside 0.5 % should also be inside the exchange price band. The exception is a stock
  trading within the buffer of its circuit: the exchange then rejects the order. An entry simply
  fails; an exit leaves the stop working and raises a P1.

## Paper

A paper LIMIT entry, flatten or square-off that the price has already crossed when it is placed is
*marketable*. It fills on the next tick at the market ± the symbol's slippage, never past its limit.

A **target** is never marketable. Even one placed after the price has passed it fills exactly at its
limit, never better.

A stop-limit triggers first and then behaves as a LIMIT. If the price gaps through its limit, it stays
working unfilled until the watchdog reprices it.

## Backtests

`scripts/backtest-run.ts --order-policy limit_sll|market_slm` (default `limit_sll`). Every report
states which order types it modelled.

On 1-minute candles, `limit_sll` behaves as follows:

- **The entry can miss.** If the next minute never trades inside the limit, the trade is counted as
  `unfilled`.
- **A gap through the stop exits at that candle's open.** `market_slm` keeps v1's fill at exactly
  the stop level, which is optimistic on a gap.
- **Otherwise the results match.** On the same candles both policies give the same trades.
