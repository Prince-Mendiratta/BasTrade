# BasTrade — Status & First Backtest

*A short, non-technical summary of what we've built, what it does, and the first real test. For your review.*
*Date: 15 June 2026*

> **Note added 29 Nov 2026:** the results below used a **3:15 PM** square-off. BasTrade now squares
> intraday positions off at **3:00 PM** by default (Angel closes them itself at 3:10 PM) and takes no
> new entry after **2:55 PM** — both times are yours to confirm. New backtests use those times unless
> told otherwise, and say which they used.

---

## 1. What BasTrade is, in one paragraph

BasTrade is a small system that connects your **TradingView strategy** to your **Angel One** account and trades it for you, hands-free, inside a fixed set of safety rules. When your indicator fires a confirmed **BUY**, BasTrade runs a series of checks, and only if they all pass does it place a **market buy**. The instant it fills, it sets your **stop-loss** and **target** automatically and watches them — whichever hits first closes the trade, and any intraday position still open at **3:15 PM** is squared off. **You never have to watch the screen for an exit.**

---

## 2. Where it stands today

- **Built, deployed, and running** on a dedicated server, reachable from a private dashboard.
- **Connected to your Angel One account** — the daily login (including the 2-factor step) is automated; one click in the morning.
- **Running in Practice mode** right now — it reacts to real signals and real live prices but places **no real orders** and risks **no real money**. We switch symbols to **Live** one at a time, on your say-so, only once you're satisfied.
- A **dashboard** shows open positions, today's P&L (Practice and Live kept separate), reports by symbol/strategy (win-rate, P&L, drawdown), and lets you control symbols and settings.
- **Tested end-to-end on real historical market data** — that's the rest of this note.

---

## 3. The strategy we're running — *KK Intra & Positional v9*

A **trendline breakout-and-retest** system:

- Draws **support and resistance trendlines** off recent swing highs/lows.
- **Buy:** price breaks **above** a resistance line on a **volume surge**, pulls back to retest it, and holds above → go long.
- **Sell (short):** price breaks **below** a support line on volume, retests, and fails → go short.
- **Filters:** longs only above the **200-EMA**, shorts only below; breakout must carry volume **≥ 1.3× the 20-bar average**.
- **Exits:** stop-loss at **1.5 × ATR**, target at **3 × ATR**. Runs intraday or positional.

---

## 4. How BasTrade runs it (and where it differs from the raw strategy)

BasTrade's version 1 trades under these locked rules:

- **Long only** — it does **not** short.
- **Fixed 1% stop-loss / 2% target** (not ATR-based).
- **One position per stock**; if a stock stops out, it's **locked for the rest of the day** (a winning/target exit can re-enter).
- Intraday positions **squared off at 3:15 PM**.
- Plus: a **daily loss limit** that halts new trades, a **max open positions** cap, a **total capital** cap, a **price-band guard** (skips if price has drifted too far from the signal), a **duplicate-signal guard**, and a **kill-switch**.

**Two deliberate differences from your strategy** (these are the main things we'd like your view on):
1. It **drops every short trade** (long-only for now).
2. It uses **fixed 1% / 2%** exits instead of the strategy's **ATR** exits.

---

## 5. What we tested

We took your strategy's **actual trade list** for **KALYANKJIL** (exported from TradingView) over the **last 30 days**, and replayed each of its **confirmed long signals** through BasTrade's rules — priced against **real Angel One 1-minute history** for those days — to see what **BasTrade would have done** versus what the **strategy itself** did.

---

## 6. The result — KALYANKJIL, 13 May → 12 Jun 2026

| | **BasTrade** (long-only, 1% SL / 2% target, 3:15 square-off) | **Strategy** (its own longs, ATR exits) |
|---|---|---|
| Trades | **5** | 6 |
| Win rate | **80%** (4 win / 1 loss) | 50% (3 win / 2 loss / 1 flat) |
| Net P&L | **+₹114.64** | +₹0.95 |
| Worst drawdown | **₹105.76** | ₹274.05 |

- BasTrade's trades: **+88.45, +1.45, −105.76** (its one stop-loss), **+71.05, +59.45**.
- **4 of the 5 closed at the 3:15 square-off** — on this stock the +2% target rarely got hit intraday, so most trades closed at a small gain at day's end; the −1% stop hit once.
- BasTrade **skipped one** of the strategy's six long signals — a second signal arrived the same day while the first trade was still open, and the *one-position-per-stock* rule (correctly) blocked it.

**On this window, BasTrade's tighter rules came out ahead of the strategy's longs** — higher win-rate, more net profit, and about **a third of the drawdown** — mainly by banking small consistent gains at the 3:15 close and capping its one loser at −1%.

---

## 7. Please read these caveats before reading too much into it

1. **Small sample.** KALYANKJIL only produced **6 long signals in 30 days** — this is illustrative, **not** statistically meaningful yet.
2. **Long-only — half the picture is missing.** The strategy also took **8 short trades** in this same window that BasTrade ignores entirely. Across the full export it's **136 longs vs 128 shorts** — so roughly **half** the strategy's activity is shorting, which v1 can't do. This comparison is **the long side only**.
3. **Idealised fills.** BasTrade's figures assume no brokerage/slippage; the strategy's TradingView figures may include costs. Treat BasTrade's side as a best case.
4. **Small rupee amounts** — KALYANKJIL is a ~₹350 share at 29 shares (~₹10,000 a trade); everything scales with the capital and share size you choose.

---

## 8. What we'd value your call on

- **Shorting** — about half this strategy's trades are shorts, which v1 skips entirely. Do you want shorting added (a bigger change), or is long-only fine to start?
- **Exits** — fixed **1% / 2%** vs the strategy's **ATR**. Here the fixed exits did better, but on a tiny sample. Which do you prefer?
- **Symbols** — which names do you actually want to trade?
- **Defaults** — total capital, the daily loss limit, max open positions, and per-symbol stop/target levels.

---

## 9. What's next

1. **Wider backtests** — more of your symbols and a longer history, for a sample big enough to actually trust.
2. **Paper run** — let it trade your live signals in Practice mode (no real money) for as many days as you like; you watch the reports.
3. **Go live, gradually** — promote symbols to real-money trading **one at a time**, only when you're convinced.

*Nothing here is fixed — every rule above is a setting we can change on your word.*
