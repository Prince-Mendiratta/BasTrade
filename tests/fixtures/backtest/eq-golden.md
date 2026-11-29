# BasTrade backtest — 2026-06-10..2026-06-12

Symbols: `GOLDEQ`

**Sides replayed:** long + short.

## Headline — BasTrade vs Strategy

| Metric | BasTrade (1% SL / 2% TP) | Strategy (own exits) |
| --- | --- | --- |
| Trades | 4 | 5 |
| Gross P&L (idealised / pre-cost) | ₹155.00 | ₹50.00 _(as TradingView reports it — costs unknown; not re-costed)_ |
| Total costs | ₹95.21 | — |
| **Net P&L (gross − costs)** | **₹59.79** | — |
| Win-rate (gross) | 50.0% (2W/2L/0BE) | 60.0% (3W/2L/0BE) |
| Net win-rate | 50.0% (2/4) | — |
| Max drawdown | ₹145.00 | ₹150.00 |

**BasTrade − Strategy net P&L delta (gross):** ₹105.00

**Daily-loss halt:** limit ₹10000.00 — not triggered

> **Read this — NOT apples-to-apples.** Costs: the BasTrade side now shows GROSS (idealised / pre-cost) AND net P&L after a realistic Angel One equity-INTRADAY (MIS) cost overlay (brokerage, STT, NSE txn, SEBI, stamp, GST — source: angelone.in/exchange-transaction-charges, June 2026). Costs are REPORTING-ONLY: they do NOT feed the daily-loss halt, lockout, or any decision (the live engine halts on GROSS, so the replay does too). SLIPPAGE remains UN-MODELLED — fills are still assumed exactly at the reference / SL / target level, so net P&L is still an optimistic estimate on that axis. NOT apples-to-apples vs the strategy: the strategy baseline is TradingView's own reported Net P&L (costs unknown; NOT re-costed — some KK round-trips are positional, a different schedule), so the BasTrade-vs-strategy comparison is directional, not a like-for-like P&L. Assumptions: timestamps normalized to IST (+05:30); a single candle straddling both levels resolves conservatively as stop-loss-first (for longs AND shorts); shorts mirror longs (stop above / target below the fill; STT on the short's entry sell, stamp on its buy-back); same- minute ordering is deterministic — an exit due at minute T is booked before a signal at minute T (so caps/halt/lockout fire correctly relative to later same-minute signals); EOD square-off at 15:15 IST.

## By side — long vs short

| Side | Trades | Win-rate (gross) | Gross P&L | Costs | Net P&L | Strategy trades | Strategy net (TV) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Long | 2 | 50.0% | ₹100.00 | ₹54.44 | ₹45.56 | 3 | ₹50.00 |
| Short | 2 | 50.0% | ₹55.00 | ₹40.77 | ₹14.23 | 2 | ₹0.00 |
| Total | 4 | 50.0% | ₹155.00 | ₹95.21 | ₹59.79 | 5 | ₹50.00 |

## BasTrade decisions

- Taken: 4 (target 2, stop_loss 1, eod 1)
- Skipped: 1
  - stopped_out_today: 1

## BasTrade trades

| Symbol | Side | Entry | Exit | Reason | Gross P&L | Cost | Net P&L |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GOLDEQ | LONG | 1000.00 | 1020.00 | target | ₹200.00 | ₹27.44 | ₹172.56 |
| GOLDEQ | SHORT | 500.00 | 490.00 | target | ₹100.00 | ₹13.57 | ₹86.43 |
| GOLDEQ | LONG | 1000.00 | 990.00 | stop_loss | -₹100.00 | ₹27.00 | -₹127.00 |
| GOLDEQ | SHORT | 1000.00 | 1004.50 | eod | -₹45.00 | ₹27.20 | -₹72.20 |
