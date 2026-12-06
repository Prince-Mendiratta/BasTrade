# What changes in BasTrade on Monday 7 December 2026

*For the trader. Written 3 Dec 2026 by the BasTrade team. Questions: ask Prince.*

## The exact setup this guide describes

- **Code:** the BasTrade version frozen on Friday 4 Dec, installed on Saturday 5 Dec and trading
  from Monday 7 Dec. The exact commit is **to be confirmed Friday**. This guide was checked against
  `feat/v2` at `b93726a`, plus the Setup-page alert-message fix on `feat/v2-trader-guide`.
- **Kept exactly as they are:**
  - your symbols, share counts and lots;
  - each symbol's SL % and target %, and its Long / Short switches;
  - Paper or Live mode, the kill switch, the max-open cap and the daily max-loss.
- **New settings, at their defaults:**
  - stock orders: LIMIT entry and stop-limit stop (numbers in section 2);
  - every symbol on **"Entry only"**, today's rules (section 3 explains the new choice);
  - **MCX (commodities): off.**
- **Times (the defaults; the update does not change them):**
  - last new stock trade 14:55;
  - stocks squared off at 15:00;
  - futures squared off at 15:10;
  - the market window is 09:15–15:15.

---

## 1. Summary

| | Until Friday 4 Dec | From Monday 7 Dec |
|---|---|---|
| Stock **entry** order | MARKET | **LIMIT**, 0.2% past the live price. Cancelled if not filled in 30 s |
| Stock **stop-loss** order | SL-M | **Stop-limit (SL)**. It triggers at your stop, with a limit 0.5% beyond it |
| Stock **target** order | LIMIT | LIMIT (no change) |
| Stock **square-off / exit** | MARKET | **LIMIT**, 0.2% past the live price |
| **EXIT** alerts | Refused | Acted on, but only for symbols you switch to "Long / short / exit" |
| Alerts from a **delayed** chart | Traded | GO LONG / GO SHORT **refused** (section 4) |

**What does NOT change on Monday**

- **Every symbol keeps today's rules** until you switch it on the Symbols page: BUY opens a long,
  SELL opens a short, and the trade closes at its SL, its target or the day-end square-off.
- **MCX stays off.** BasTrade receives and records MCX alerts, then skips them. No commodity order is
  placed.
- **Index futures (NIFTY):** their orders were already LIMIT and stop-limit, so nothing changes.
- **The morning routine** is one button now: **Today → Start the day** (section 5). Paper trading
  needs no daily capital form.

**One condition.** On Friday 4 Dec, Prince tests whether Angel accepts these new order types. **If
Angel refuses them, Monday trades with MARKET and SL-M orders, as today**, and section 2 does not
apply yet. Prince will tell you the result by Saturday. If the fallback is on, the Today page says so
in red (section 5).

---

## 2. Stock orders: LIMIT entry and stop-limit stop

### What is sent

Example: a long on a share trading at ₹1,000, filled at ₹1,000, with SL 1% and target 2%. Prices are
rounded to the share's price step (its tick), so the last paisa can differ.

| Order | Until Friday | From Monday | Example |
|---|---|---|---|
| Entry | MARKET | BUY LIMIT 0.2% above the live price. A SELL is 0.2% below | BUY LIMIT ₹1,002.00 |
| Stop-loss | SL-M at ₹990 | Stop-limit: triggers at the stop, then sells at no worse than 0.5% below it | Trigger ₹990.00, limit about ₹985.05 |
| Target | LIMIT | LIMIT (same) | ₹1,020.00 |
| Square-off / exit | MARKET | SELL LIMIT 0.2% below the live price | Live ₹1,010 → limit about ₹1,008 |

- **A LIMIT "through" the price fills straight away**, at the best price on offer, just like a
  MARKET order, but never more than 0.2% worse. On a share under about ₹5, 0.2% is less than one tick
  (the smallest price step), so the order goes at least one tick through.
- **Your stop level does not change.** Only the type of order changes.

### If the entry does not fill

- It is **cancelled after 30 seconds**. The check runs every 15 s, so in practice it is cancelled
  30–45 s after it was placed.
- Nothing was bought, the capital is free again, and there is **no lockout**. On the Positions page
  the trade shows as *unfilled*.
- If only part of it filled, that part is kept and gets its stop and target.

### If the price jumps past the stop's limit

The stop has triggered but cannot fill at its limit. With SL-M the exchange closed the trade at once.
Now BasTrade's watchdog does it:

1. It checks every 2 s.
2. Once the price has stayed past the trigger for 5 s, it moves the limit to the market price. It
   does this up to 3 times.
3. If the stop still has not filled, it cancels the stop and the target and sends one LIMIT exit.
   That is about 20–28 s after the jump.
4. If even that fails, Telegram sends **ACT BY HAND**: close the trade yourself in the Angel app.

### Why the change

- **The exchange rule.** NSE does not accept MARKET orders from algos (NSE circular NSE/MSD/67753,
  §8.1.1.12).
- **Angel's documents disagree** about MARKET orders, and they say nothing about SL-M.
- **A stop-limit with our own gap is accepted everywhere.**

Futures already worked this way, because Angel refuses algo MARKET orders on futures.

### The numbers (your decision; see section 6)

They are on **Settings → Share order types**. Change a box, then press **Save order prices**. An empty
box means the default.

| On the Settings page | What it is | Default | Allowed |
|---|---|---|---|
| Entry price buffer | How far past the price a LIMIT entry goes | 0.2% | 0.05% to 0.5% |
| Exit price buffer | The same, for exits and the day-end square-off | 0.2% | 0.05% to 0.5% |
| Stop-loss limit gap | How far past the trigger the stop may fill | 0.5% | above 0%, below 2% |
| Cancel an unfilled entry after | The entry wait | 30 s | 5 s to 600 s |

0.5% is the most allowed because that is Angel's price-protection band for shares.

### The one switch back to MARKET orders

There is one setting with two choices:
- **LIMIT entry + stop-limit (default)**: the new order types.
- **MARKET + stop-market (fallback)**: exactly how stock orders worked until Friday (MARKET entry and
  exits, SL-M stop).

**To switch:**
1. Go to **Settings → Share order types**.
2. Under *Order types in use*, click **MARKET + stop-market (fallback)**.
3. The dashboard asks "Switch to MARKET + stop-market?". Press **Switch**.
4. Check the result:
   - that choice now shows **In use**;
   - on **Home**, the *Readiness* card reads **"Order types: MARKET + stop-market (fallback)"** in red.

Switching back works the same way, with **LIMIT entry + stop-limit (default)**.

- **When it applies:** from the next order, with no restart.
- **Trades already open** keep the order types they opened with. If one of them must change, close it
  by hand.
- **Tell Prince** whenever you switch.

Switch to MARKET orders if, on Monday:

- Angel **rejects a stop**. BasTrade then closes that trade at once, because it never holds a trade
  without a stop;
- entries keep **ending "unfilled"**;
- Angel **converts or refuses** the LIMIT orders.

---

## 3. New: "Long / short / exit" rules, switched on per symbol

Your indicators can now send three alerts: **GO LONG**, **GO SHORT** and **EXIT**. These rules are
**off for every symbol** until you switch a symbol on. A symbol on "Entry only" works exactly as
before.

### How to switch a symbol on

1. Open the dashboard, go to **Symbols**, and press **Edit** on the symbol.
2. **Signals:** choose **Long / short / exit**.
3. **Broker stop (points):** this is 30 unless you change it.
4. **Target:** leave it on **No target**, the default.
5. Press **Save changes**.
6. **If you want shorts:** in the Symbols table, the symbol's **Short** switch must be on. Shorts are
   intraday (MIS) only.
   - If it is off, a GO SHORT closes a long but never opens a short.

### What each alert does

| Alert (the `action` in the message) | No trade open | Long open | Short open |
|---|---|---|---|
| GO LONG (`"BUY"`) | open a long | ignored | close the short, **then** open a long |
| GO SHORT (`"SELL"`) | open a short | close the long, **then** open a short | ignored |
| EXIT (`"EXIT"`) | ignored | close the long | close the short |

### The rules

- **Stop-loss at Angel: 30 points from the entry price, always.** It is the safety net in case an
  EXIT alert is late or never comes.
  - On NIFTY, 30 points × 65 = about **₹1,950 per lot**.
  - On a share, 30 points is ₹30 per share. On a ₹1,250 share that is 2.4%, but on a ₹250 share it
    is 12%.
  - **BasTrade refuses a stock stop wider than 10% of the price.** The dashboard also warns when it
    is above 3%.
- **There is no target.** Profit is taken only by the indicator's EXIT alert. The day-end square-off
  still applies.
- **A reversal closes first, then opens.**
  - The new trade opens only after Angel confirms the old one is closed.
  - If the close fails, the old trade stays open with its stop, nothing new opens, and Telegram sends
    "Reversal failed".
  - The new side gets every normal entry check: the lockout, the caps, the capital, the 14:55
    last-entry time, the 60-second age limit and the Short switch. So after 14:55 a reversal only
    closes.
- **An EXIT only closes the trade its own indicator opened.** The three alerts of one indicator must
  carry the same `strategyId` (`anjana-rev` for s1).
- **Closing works even when entries are blocked:**
  - the kill switch is off;
  - the symbol is disabled;
  - it is after 14:55;
  - the daily max-loss was hit.

  It still needs the market open (09:15–15:15).
- **The stop-loss lockout is kept (assumed).** If the 30-point stop fills:
  - that symbol takes no new trade, either side, for the rest of the day;
  - a later EXIT does nothing.

  A close by an EXIT or a reversal does **not** lock the symbol out.
- **If you closed the trade yourself** in the Angel app, an EXIT sends nothing, and Prince is alerted.

### What is ignored, on purpose

- **The same-candle EXIT.** Your indicator can fire "EXIT (opposite signal)" and "GO SHORT" on the
  same candle, and they can arrive in either order. An EXIT or a reversal only closes a trade opened
  on an **earlier** candle. So that EXIT never closes the short that GO SHORT just opened.
- **A late GO LONG or GO SHORT** (more than 60 seconds old) does nothing. That includes the closing
  half of a reversal.
- **A late EXIT is still acted on**, because closing reduces risk. It never closes a trade opened
  after the EXIT's own candle.
- **GO LONG while already long, GO SHORT while already short, EXIT with no trade open.**
- **An EXIT on an "Entry only" symbol.** The Activity log shows "EXIT not used here".
- **Known gap:** an EXIT followed at once by a GO LONG, while the EXIT's close is still working. The
  GO LONG is skipped as "already in a trade" and is not retried.

### The three alerts for your Anjana Reversal Candle indicator (s1)

**First, on the chart:** open the indicator's settings and set *Timing & display → Signal on* to
**Candle close**. The default, "Intrabar", fires in the middle of a candle on breaks that can vanish
by the close.

| Alert | Condition (in the alert window) | Trigger |
|---|---|---|
| GO LONG | `Anjana Reversal…` → **1a - BUY signal (with SL)** | **Once Per Bar Close** |
| GO SHORT | `Anjana Reversal…` → **1b - SELL signal (with SL)** | **Once Per Bar Close** |
| EXIT | `Anjana Reversal…` → **3 - Exit / book profit** | **Once Per Bar Close** |

Do not wire "1 - Reversal candle…" (it covers both directions in one alert) or "2 - Last swing…"
to BasTrade.

**GO LONG message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"BUY","strategyId":"anjana-rev","firedAt":"{{timenow}}","sl":{{plot("Stop loss")}},"interval":"{{interval}}"}
```

**GO SHORT message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"SELL","strategyId":"anjana-rev","firedAt":"{{timenow}}","sl":{{plot("Stop loss")}},"interval":"{{interval}}"}
```

**EXIT message**
```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"EXIT","strategyId":"anjana-rev","firedAt":"{{timenow}}","reason":{{plot("Exit code")}},"interval":"{{interval}}"}
```

**How to set each alert**

1. Open the chart, then press **Alert** (or `Alt + A`).
2. **Condition:** choose the condition from the table above.
3. **Trigger:** choose **Once Per Bar Close**.
4. **Message:** delete everything in the box and paste the message. Either copy it from this page,
   or get it from the dashboard:
   - go to **Settings → Indicator alerts** (open it);
   - under *Indicator*, pick **Anjana Reversal (s1)**;
   - under *Signal*, pick the alert;
   - press **Copy** next to *Alert message*.

   Both give exactly the same text.
5. In the pasted text, replace `PASTE-YOUR-WEBHOOK-SECRET-HERE` with the webhook secret Prince
   gives you. Keep the quote marks around it.
   - Never put the secret anywhere else: not in a chat, a screenshot or the alert's name.
6. **Notifications:** tick **Webhook URL** and paste the address from the dashboard: **Settings →
   Trading → Webhook URL → Copy**.
7. Name the alert, for example `RELIANCE GO LONG`, then press **Create**.

**Things to check:**
- Add the EXIT alert only after Prince confirms, on Saturday, that the update is live. It only does
  something on symbols switched to "Long / short / exit".
- Do not change the words inside `{{ }}`.
- `{{ticker}}` must match the symbol on the Symbols page **exactly**.
- `sl`, `reason` and `interval` are sent but not used today.

**For NIFTY with the Anju V3 Reversal Strategy (s2): ONE strategy alert replaces these three.** See
`docs/specs/tradingview-alert-setup.md`, section "One alert for a strategy (recommended for NIFTY)".

---

## 4. Delayed charts: entries are refused

- **What BasTrade reads.** From Monday, BasTrade reads the `"exchange":"{{exchange}}"` line of the
  alert.
  - A real-time NSE chart sends `NSE`.
  - A **delayed** chart, whose prices are 15 minutes late, sends `NSE_DLY`.
- **From a delayed chart:**
  - **GO LONG / GO SHORT is refused.** No order is placed, the Activity log shows "Delayed chart
    refused", and Telegram warns.
  - **EXIT is still acted on**, because closing reduces risk. A warning is shown.
- **Keep the `exchange` line in every alert.** Without it, BasTrade cannot tell that a chart is
  delayed.

**How to check your chart:** during market hours, compare the chart's last price with the live price
in the Angel app. If the chart is about 15 minutes behind, it is delayed. BasTrade will also say so
on the first refused alert.

**What real-time data costs.**
- **NSE shares:** TradingView's data page (read 3 Dec 2026) says NSE is "Delayed 15 min … included
  in paid plans". So real-time NSE comes with a paid TradingView plan, with no separate exchange fee
  listed.
- **NSE futures (NIFTY1!):** TradingView's help says you must also sign its exchange agreement in your
  account.
- **MCX:** real-time and free.

We have not checked the plan prices themselves: see TradingView's pricing page.

---

## 5. Monday morning checklist

### Before 09:10

Telegram sends a warning at 09:10 if either step 1 or step 2 is not done.

1. **Start the day.** Dashboard → **Today** → press **Start the day** (one button).
   - It logs in to Angel. Until that is done, **every alert is skipped**.
   - If any symbol trades **live**, the same click confirms today's live capital with the amount saved
     in **Settings → Money & risk** (change it there first if needed).
   - **Paper needs nothing else:** the paper capital and the futures margin budget are saved once in
     Settings → Money & risk and used every day.
   - The button then reads **Day started**.
2. **The status line on Today** must read **"Ready: paper trading …"** (or "live trading …"). If it
   reads "Not ready: …", it names the one thing to do and shows the button that fixes it.
3. **The strip under it:**
   - **Angel login:** Logged in today;
   - **Trading:** On (the kill switch is armed);
   - **Mode:** Paper (practice; no real orders) or Live. Make sure it is the one you expect;
   - **Market:** Open (from 09:15).
   - If the share order types are on the MARKET fallback, a red line under the status says so. It must
     match what Prince told you on Saturday.
   - **Prices:** OK. Open **Health details** at the bottom of Today to see each symbol's last price.
4. **Symbols:** each symbol shows the Signals mode you want. Every symbol is on "Entry only" unless
   you switched it.
5. **TradingView:**
   - alerts are on real-time charts;
   - the trigger is Once Per Bar Close;
   - each alert uses the message from section 3.
6. **Telegram:** no URGENT or ACT BY HAND message since Saturday.

### The first stock trade: watch it in the Angel app's order book

1. **The entry is a LIMIT, not a MARKET, and it completes** within about 30 seconds.
2. **The stop is an SL (stop-loss limit) order**, waiting as "trigger pending". It must not be
   rejected.
3. **The target is placed** (for "Entry only" symbols. "Long / short / exit" symbols have no target).
4. **If any of this goes wrong, switch to MARKET orders** (section 2: Settings → Share order types),
   then call Prince.

### What the Telegram messages mean

| Heading | Meaning | What you do |
|---|---|---|
| **ACT BY HAND** | BasTrade has stopped trying. Only a person can fix it now | Do what the message says, usually: close it in the Angel app now. Then tell Prince |
| **URGENT** | Needs attention now. For example: "No Angel session", "Capital not confirmed", "Reversal failed", "EXIT failed", "Delayed chart" | Follow the "Do this" line. If that does not fix it, call Prince |
| **WARNING** / **NOTE** | For information | Nothing, unless it repeats |
| Daily summary, 15:45 | The day's trades, P&L, skipped alerts, and tomorrow's checklist | Read it |

Each message ends with a code such as `#1234`. Quote it to Prince.

### Whom to call

**Prince**, for:
- any URGENT or ACT BY HAND message you cannot fix from its "Do this" line;
- after any switch to MARKET orders;
- the webhook secret.

If you cannot reach him and a trade has no working stop, close it yourself in the Angel app.

---

## 6. Decisions we need from you

These are today's defaults. Tell Prince "keep" or give your number.

1. **Day-end times.**
   - Last new stock trade **14:55**. Futures have their own "Last futures entry" time: **15:00** unless
     you set another (Settings → Advanced → Futures details).
   - Stocks squared off at **15:00**, futures at **15:10**.
   - Ours are set before Angel's own forced square-off: 15:10 for shares and 15:20 for futures, as
     we last checked. Angel's API pages list later times from 7 Dec: 15:25 and 15:23.
2. **Order buffers and the entry wait.** Entry 0.2%, exit 0.2%, stop-limit gap 0.5%, entry wait
   30 s. Futures and MCX use the same numbers.
3. **"30 points" for each instrument.**
   - NIFTY: about ₹1,950 per lot.
   - A stock: ₹30 per share. That is too wide on cheap shares, and refused above 10% of the price.
   - Our proposal: 30 by default, and you set each symbol's own number.
4. **The stop-loss day lockout on "Long / short / exit" symbols.** It is kept now: once the 30-point
   stop fills, no more trades in that symbol that day. Keep it, or drop it?
5. **Stocks:** move them to "Long / short / exit", or keep them on "Entry only" (SL % and target %)?
   Today they stay on "Entry only".
6. **NIFTY2! and NIFTY1!.** Futures allow one trade per index. Today a "Long / short / exit" alert
   from a **NIFTY2!** chart can reverse or exit a trade opened from a **NIFTY1!** chart.
   - Keep that?
   - Or should each chart act only on its own trade, as MCX does?
7. **s1 "Signal on".** We recommend **Candle close**. "Intrabar" is the script's default, but it
   repaints: signals can vanish by the candle's close, so live trading and backtests disagree.
   Confirm Candle close.
8. **Closing when entries are blocked.** An EXIT and a reversal's close still run when the kill
   switch is off, the symbol is disabled, it is after 14:55, or the daily max-loss was hit. Keep that?
9. **MCX, for when it is switched on.** These are the defaults today:
   - MCX **off**.
   - **Margin budget ₹0**, which refuses every MCX entry until you set an amount.
   - Entries **09:15–22:30**. They end earlier on some days: 22:05 in the US summer, and 22:00 on
     commodity-option expiry days such as 16 Dec 2026.
   - **30 points per commodity.** That is ₹3,000 per lot on crude oil, but ₹300 per lot on gold-mini.
     It needs your own number for each commodity.
   - **Paper margin fallback 15%.** In Paper mode, when Angel gives no margin figure, BasTrade
     assumes 15% of one lot's value.
   - Order buffers 0.2% / 0.2%, stop-limit gap 0.5%, entry wait 30 s.
