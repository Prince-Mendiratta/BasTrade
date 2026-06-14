# BasTrade — a review for the trader

> A short walkthrough of what we've built, the rules you control, and the
> questions we'd like you to answer before we go live.
> No technical jargon — read it like a research note.

---

## 1. What this is, in one paragraph

BasTrade is a small piece of software that sits between your TradingView
indicator and your Angel One trading account. When your indicator fires a
**BUY** alert at the close of a bar, BasTrade catches it, runs **nine safety
checks** against the rules you've set, and — only if every check passes —
places a real **MARKET BUY** order at Angel One. The moment the buy fills,
it automatically places your **stop-loss** and **target** orders at the
percentages you've configured. Whichever of those two hits first closes the
trade; the other is auto-cancelled. Intraday positions still open at **3:15 PM**
are auto-squared off. **You never have to watch the screen for an exit.**

It runs in two modes — **Practice** (the default, no real money) and **Live**
(real orders). You move symbols from Practice to Live one at a time, on
your schedule, after the Reports tab convinces you the strategy is working.

---

## 2. The trade lifecycle

```mermaid
flowchart TB
    SETUP["<b>YOUR SETUP</b><br/>(edit anytime)<br/>Approved symbols  ·  shares per symbol<br/>Stop-loss %  ·  Target %<br/>Max daily loss (₹)  ·  Max open positions<br/>Trading hours 9:15 – 3:15"]

    TV["Your TradingView indicator<br/>fires a BUY alert on bar close"]

    subgraph CHECKS["<b>BasTrade safety checks</b>  (any one failing = no trade)"]
        direction TB
        C1["1.  Alert is genuine + not a duplicate"]
        C2["2.  Symbol is approved and switched ON"]
        C3["3.  Inside market hours"]
        C4["4.  Today's loss limit not yet hit"]
        C5["5.  No open position on this symbol"]
        C6["6.  Symbol not stopped-out earlier today"]
        C7["7.  Current price still close to the signal"]
        C8["8.  Enough capital available for this trade"]
        C9["9.  Kill-switch armed"]
    end

    Q{All clear?}
    SKIP["<b>TRADE SKIPPED</b><br/>Reason logged on the dashboard"]
    M{Symbol set to<br/><b>PRACTICE</b> or <b>LIVE</b>?}

    subgraph PRACTICE["<b>PRACTICE MODE</b>   (the default — no real money)"]
        direction TB
        P1["BUY simulated at current market price<br/>(with one realistic tick of slippage)"]
        P2["Stop-loss watched at −1%<br/>Target watched at +2%"]
        P3["Whichever level hits first closes the trade<br/>P&amp;L logged · no real money moved"]
    end

    subgraph LIVE_BOX["<b>LIVE MODE</b>   (real orders at Angel One)"]
        direction TB
        L1["Real BUY order placed with Angel One"]
        L2["Stop-loss order placed at −1%<br/>Target order placed at +2%"]
        L3["First level to fill wins<br/>The other is auto-cancelled"]
    end

    EOD["At 3:15 PM<br/>any open <b>intraday</b> position is auto-squared-off"]
    DASH["<b>MONITORING DASHBOARD</b><br/>Open positions  ·  Today's P&amp;L<br/>Reports by strategy &amp; symbol<br/>Win rate  ·  Drawdown  ·  CSV export"]

    SETUP --> CHECKS
    TV --> CHECKS
    CHECKS --> Q
    Q -->|"No — one of the checks failed"| SKIP
    Q -->|"Yes — all pass"| M
    M -->|"PRACTICE"| P1 --> P2 --> P3
    M -->|"LIVE"| L1 --> L2 --> L3
    P3 --> EOD
    L3 --> EOD
    EOD --> DASH
    SKIP -.-> DASH

    classDef paper fill:#d4f4dd,stroke:#2d6a4f,color:#000
    classDef live fill:#ffd6d6,stroke:#9b2226,color:#000
    classDef ext fill:#fff2cc,stroke:#bf9000,color:#000
    classDef control fill:#e7d6ff,stroke:#5e2ca5,color:#000
    classDef skip fill:#fce4ec,stroke:#880e4f,color:#000

    class P1,P2,P3,PRACTICE paper
    class L1,L2,L3,LIVE_BOX live
    class TV,SETUP,DASH ext
    class CHECKS,Q,M,EOD control
    class SKIP skip
```

**Reading the diagram:** start at the top. Your setup (left) and your
TradingView alert (right) both feed into the nine safety checks. If any
single check fails, the trade is **skipped** and the reason is logged. If
every check passes, the symbol's mode decides what happens next — a green
(Practice) or red (Live) box. Either way, the day ends with intraday
square-off at 3:15 and the dashboard records everything for review.

---

## 3. The nine safety checks, in plain English

| # | Check | What it actually does |
|---|---|---|
| 1 | **Genuine alert** | Every alert from TradingView carries a secret password (set by us). If it's missing or wrong, the alert is rejected — protects against fake calls. Duplicate alerts (same symbol + same bar) are also ignored. |
| 2 | **Symbol approved + ON** | Only symbols you've added to the **Symbols** tab can trade. Each one has an on/off toggle — turning it off pauses trading on that name without removing it. |
| 3 | **Trading hours** | Signals received before 9:15 AM or after 3:15 PM are skipped. (Both window times are editable in **Settings**.) |
| 4 | **Daily loss limit** | If today's realized losses have already hit the rupee limit you set, no new trades are taken for the rest of the day. (Open positions still exit normally on their own SL/target.) |
| 5 | **One position per symbol** | If RELIANCE is already in a live trade, a second RELIANCE alert is skipped — no pyramiding, no averaging-down. |
| 6 | **Stopped-out lockout** | If a symbol hit its stop-loss earlier today, it's locked out for the rest of the day. *Target* exits do **not** lock out — you can re-enter after a winning trade. |
| 7 | **Price-band guard** | If the price has drifted more than the band you set (default 0.3% either side) away from the signal price by the time we try to place the order, the trade is skipped — protects against placing a stale MARKET order. |
| 8 | **Capital available** | If buying this position would exceed your total capital, it's skipped. We track deployed capital in real time. |
| 9 | **Kill-switch armed** | A single toggle in Settings that, when off, stops every new trade instantly. Open positions still exit normally on their own SL/target. Think of it as a panic brake. |

**None of these are configurable to "off" individually.** They are the
non-negotiable safety net. You can adjust their *thresholds* (loss limit,
price band, position cap, etc.), but the checks themselves always run.

---

## 4. The rules you control

Everything below is set from the **Settings** and **Symbols** tabs on the
dashboard. Change them whenever you want — the new value applies to the
next signal.

| Setting | Default we've seeded | What it means |
|---|---|---|
| **Total practice capital** | ₹10,00,000 | How much "play money" Practice mode pretends to deploy |
| **Total live capital** | ₹5,00,000 | The real-money cap once you start trading live |
| **Max daily loss** | ₹10,000 | If today's realized loss reaches this, new trades stop for the day |
| **Max open positions** | 5 | Across all symbols combined |
| **Trading window** | 09:15 – 15:15 | Signals outside this are skipped |
| **Kill-switch** | Armed (= on) | Toggle off to pause everything |
| **Global Practice mode** | ON | Forces all symbols to Practice regardless of their per-symbol mode |

Per-symbol (set on the **Symbols** tab):

| Field | Default | Notes |
|---|---|---|
| **Quantity** | Fixed shares (varies per symbol) | We do NOT calculate position size dynamically — you set a fixed share count per symbol |
| **Stop-loss %** | 1.0 | Measured from the entry fill price |
| **Target %** | 2.0 | Measured from the entry fill price |
| **Price-band %** | 0.3 above and below | The skip-if-stale check from #7 |
| **Practice or Live** | Practice (default) | Promote one symbol at a time via the **Promote to Live** button |
| **Slippage** | 1 tick (₹0.05) adverse | Only matters in Practice mode — how realistic the simulated fill is |

---

## 5. Practice vs Live — what's actually different

**Practice mode (green):**
- Uses the **real Angel One live price feed** for the simulated entry — so the
  fill price reflects what would have actually happened.
- Adds one tick of adverse slippage so the practice numbers don't look better
  than reality.
- Watches the SL and target against the live feed; closes the simulated
  position when either level is crossed.
- No real money moves. No real order is sent to Angel. The trade only
  exists in our records.

**Live mode (red):**
- Sends a real **MARKET BUY** to Angel One.
- The moment the buy fills, it sends a real **Stop-Loss-Market** order at
  the SL price *and* a real **LIMIT** order at the target price.
- They're linked as "one-cancels-other" — when one fills, the other is
  auto-cancelled within milliseconds.
- The position appears in your Angel One account exactly as if you'd placed
  it manually.

**Important:** symbols start in Practice. To go live on a symbol, you click
**Promote to Live** on that row, confirm the modal, and from then on
*new* alerts for that symbol trade real money. The flip is **blocked** if
there's currently an open position — you have to wait for it to close first.

---

## 6. What you see on the dashboard

There are six tabs. Here's what each one is for.

**Home —** today at a glance. The big banner across the top tells you the
mode (green PAPER or red LIVE). Cards show today's P&L (separate for
Practice and Live), deployed capital, open position count, and the kill-switch
state. This is the page to open first in the morning.

**Symbols —** the universe. One row per ticker. Toggle a symbol on/off, edit
its qty / SL% / target% / band%, see its Practice-vs-Live pill, and use
**Promote to Live** to graduate it.

**Positions & Log —** every trade we've ever placed, open and closed, with
entry, exit, exit reason (SL hit / target hit / EOD / cancelled), P&L,
strategy tag, and a live activity log of recent signals (including the ones
that were skipped, with the reason).

**Settings —** the global rules. Total capital, daily loss limit, max open,
trading window, kill-switch, the global Practice toggle, and the webhook
secret. Capital must be re-confirmed each morning before trades flow.

**Reports —** two sub-views.
- *System* shows webhook signal volume, response time, skip-reason
  histogram (so you can see what's getting rejected and why), and the current
  open snapshot. Latency and skip counts are the operator's pulse on the
  bridge.
- *Strategy* groups closed trades by **(symbol × strategy × mode)** and
  shows trades / win-rate / gross P&L / net P&L / max drawdown for each
  bucket. You can filter by date range, mode, symbol, or strategy ID, and
  download any view as CSV.

**Setup —** day-one configuration. Generate today's broker session (one
click — the system handles the daily two-factor login automatically),
confirm today's capital, point TradingView at the webhook URL.

---

## 7. The daily flow

**Morning, before 9:15 AM —** Open the dashboard. Click *Generate Session*
(one click; the system handles two-factor authentication using a TOTP secret
we've configured once). Click *Confirm Capital* — this re-states today's
total capital so we know you've reviewed it. You can do this at 9:00.

**During the day —** Nothing for you to do. Watch the Home tab if you want.
Trades fire on their own. The Positions & Log tab updates in real time.

**At 3:15 PM —** Any open *intraday* position is auto-squared off (this is
Angel One's own intraday rule — we just mirror it in the engine). Delivery
positions stay open into the next day.

**End of day —** Open Reports → Strategy, filter to today, eyeball the
trades. Win/loss, exit reasons, anything skipped. Download CSV if you want
to journal.

---

## 8. What this system does **not** do (deliberately)

Some of these will be obvious; calling them out so there are no surprises:

- **No exits from TradingView.** Sell signals from TradingView are ignored.
  Every exit happens server-side via SL or target. This is intentional —
  signal-based exits are unreliable when latency or network blips occur.
- **No short-selling, no F&O, no options.** Equity only, long-only, v1.
- **No averaging-down, no pyramiding.** One position per symbol at a time.
- **No trailing stops.** The stop-loss is fixed at the entry price minus 1%
  and does not move. (We can add this later if you want.)
- **No re-entry on the same symbol after a stop-loss.** The lockout rule.
  *Target* exits permit re-entry; SL exits do not.
- **No position-sizing math.** Each symbol has a fixed share quantity that
  you set. We don't compute Kelly, risk-per-trade, or any sizing formula.
- **No multi-account.** One account, one trader.

If any of these is wrong for how you want to trade, flag it and we'll
decide whether v1.1 covers it.

---

## 9. What we're asking you to review

Please look over the following and tell us if anything should change before
we point a real TradingView alert at it. None of these are set in stone —
all of them are dashboard settings you can edit anytime.

1. **The nine safety checks** in §3 — are any of them missing, wrong, or too
   strict for how you trade? *(If you want a 10th check — say, "no trades
   in the first 5 minutes of the open" — call it out.)*

2. **The defaults** in §4 — is ₹10L practice capital + ₹5L live capital
   right for the starting paper-run? Is a ₹10k daily loss halt the right
   trip-wire? Is 5 the right max-open-positions cap?

3. **The symbol universe** — we've seeded 8 names. Which ones do you
   actually want to trade? Add / remove freely on the Symbols tab.

4. **Per-symbol overrides** — is 1% SL / 2% target right for every name, or
   does (say) RELIANCE want a wider stop than HDFCBANK?

5. **The lockout rule** — currently a stop-loss locks out the symbol for
   the rest of the day; a target exit does not. Comfortable with that?

6. **Square-off at 3:15** — that's our cutoff, before Angel One's own
   ~3:20 RMS square-off. Good?

7. **Anything in §8** — is anything we *deliberately* left out something
   you actually need?

---

## 10. Where we are now and what's next

**Built and tested:** the bridge is code-complete. 360 automated tests pass.
The whole pipeline has been run end-to-end against a mock broker. The
dashboard is live and seeded with example data so you can see what it
looks like.

**Next:** a paper-run against the real Angel One live price feed for as
many trading days as you want. Practice mode the whole time — zero real
orders, but everything else (signal flow, fills, SL/target watches, lockout,
EOD square-off, reporting) runs exactly as it will in live mode. You watch
the Reports tab, decide when you trust each symbol, and promote them to
Live one at a time.

When you say "go live on symbol X," nothing in our code changes — you just
click *Promote to Live* on that row.

---

*Questions, additions, objections — send them back. Nothing here is final
until you sign off.*
