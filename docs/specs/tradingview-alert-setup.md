# Setting up the TradingView alerts for BasTrade

This page says exactly what to type into TradingView so its alerts reach BasTrade. The alerts come
from the trader's **indicators** (scripts declared with `indicator(...)`), from their
`alertcondition()` entries. You set up **one alert per signal on each chart**: GO LONG (BUY), GO
SHORT (SELL) and, for symbols on the v3 rules, EXIT. A **strategy** that carries BasTrade's messages
itself needs **one alert only**: see [One alert for a strategy (recommended for NIFTY)](#one-alert-for-a-strategy-recommended-for-nifty).

The message text below is the only format BasTrade accepts. The project keeps it in
`contracts/tv-alert.buy.json`, `contracts/tv-alert.sell.json` and `contracts/tv-alert.exit.json`, and
the automated tests check that this page matches those files.

> **Always use "Once Per Bar Close".** Every alert must fire **once**, when the candle has
> **finished**. Any other trigger ("Once Per Bar", "Every time") fires mid-candle on a signal that can
> still disappear by the close, so BasTrade would trade signals the chart no longer shows. In the
> alert dialog this is the trigger **Once Per Bar Close**.

## Why you have to paste a message

The indicators' built-in alert messages are plain sentences, for example
`BUY CONFIRMED | RELIANCE @ 1245.25 | …`. BasTrade cannot read a sentence. It rejects it with
`invalid_json` and places **no order**.

So every time you create an alert, **replace the message box contents with the text below.** You
do not need to change the script.

## What BasTrade does with each alert

Each symbol in the dashboard has a **signal mode**:

- **v2 (entry only)**, the default: GO LONG opens a long, GO SHORT opens a short, and BasTrade
  closes the trade itself at the stop-loss, the target or the end of the day. An opposite alert
  while a trade is open is ignored. An EXIT alert is ignored (`exit_not_enabled`).
- **v3 (long / short / exit)**, switched on per symbol:

| Alert | No trade open | Long open | Short open |
|---|---|---|---|
| GO LONG (`"action": "BUY"`) | open a long | ignore | close the short, **then** open a long |
| GO SHORT (`"action": "SELL"`) | open a short | close the long, **then** open a short | ignore |
| EXIT (`"action": "EXIT"`) | ignore | close the long | close the short |

  - The new side of a reversal opens only after the close is **confirmed** at the broker. If the
    close fails, the old trade stays as it was, with its stop, and Prince is alerted.
  - The stop-loss at the broker is **30 points** from the entry (per symbol). There is **no profit
    target**: profit is taken only by the EXIT alert. The end-of-day square-off still applies.
  - An EXIT closes only a trade that its **own** indicator opened (the `strategyId`), and only one
    opened on an **earlier** candle.

## Step by step: the GO LONG alert (BUY)

1. Open the chart of the stock with the trader's indicator on it.
2. Click **Alert** (the alarm-clock icon), or press `Alt + A`.
3. **Condition:** choose the indicator, then its **BUY** condition. For the KK v9 script this is
   **"BUY — Breakout Retest Confirmed"** (**Condition 3**); for the Anjana Reversal indicator it is
   **"1a - BUY signal (with SL)"**.
4. **Trigger / frequency:** choose **Once Per Bar Close** ("once per bar close"). Then the alert
   fires only when the candle has finished, and only once per candle.
5. **Message:** delete everything in the box and paste this:

```json
{
  "secret": "PASTE-YOUR-WEBHOOK-SECRET-HERE",
  "symbol": "{{ticker}}",
  "exchange": "{{exchange}}",
  "price": {{close}},
  "barTime": "{{time}}",
  "action": "BUY",
  "strategyId": "kk-v9",
  "firedAt": "{{timenow}}"
}
```

6. In the pasted text, replace `PASTE-YOUR-WEBHOOK-SECRET-HERE` with the real webhook secret.
   Keep the quote marks around it. Prince will give you the secret.
7. **Notifications:** tick **Webhook URL** and enter exactly:

   `https://bastrade.princem.si/webhook`

8. Give the alert a name you will recognise, for example `RELIANCE BUY`. Click **Create**.

## Step by step: the GO SHORT alert (SELL)

Do the same again on the same chart, with two differences:

- **Condition:** choose the indicator's **SELL** condition: KK v9 **"SELL — Breakdown Retest
  Confirmed"** (**Condition 4**), Anjana Reversal **"1b - SELL signal (with SL)"**.
- **Message:** paste this instead. It is the same as the BUY message except for `"action": "SELL"`:

```json
{
  "secret": "PASTE-YOUR-WEBHOOK-SECRET-HERE",
  "symbol": "{{ticker}}",
  "exchange": "{{exchange}}",
  "price": {{close}},
  "barTime": "{{time}}",
  "action": "SELL",
  "strategyId": "kk-v9",
  "firedAt": "{{timenow}}"
}
```

Replace the secret in the same way, use **Once Per Bar Close**, and use the same webhook URL.

A SELL alert on a v2 symbol **opens a short**. It never closes a long. BasTrade only shorts a stock
if shorts are switched on for that stock in the dashboard (a v3 symbol too).

## Step by step: the EXIT alert (v3 symbols only)

Only for symbols switched to the v3 rules. Do the same again on the same chart:

- **Condition:** choose the indicator's **exit** condition, for example Anjana Reversal
  **"3 - Exit / book profit"**.
- **Message:** paste this. It is the same as the BUY message except for `"action": "EXIT"`:

```json
{
  "secret": "PASTE-YOUR-WEBHOOK-SECRET-HERE",
  "symbol": "{{ticker}}",
  "exchange": "{{exchange}}",
  "price": {{close}},
  "barTime": "{{time}}",
  "action": "EXIT",
  "strategyId": "kk-v9",
  "firedAt": "{{timenow}}"
}
```

Replace the secret in the same way, use **Once Per Bar Close**, and use the same webhook URL. Keep
the `strategyId` the same on all three alerts of one indicator: an EXIT closes only a trade opened
by an alert with the same `strategyId`.

## Things to check

- **Don't change the words in `{{ }}`.** TradingView fills them in when the alert fires:
  - `{{ticker}}` is the stock name. It must match the symbol in the BasTrade dashboard
    **exactly**: TradingView writes Mahindra & Mahindra as `M_M`, while other places write `M&M`. If
    the names differ, BasTrade skips the alert (`symbol_not_allowed`);
  - `{{close}}` is the price;
  - `{{time}}` is the candle time;
  - `{{timenow}}` is the time the alert fired;
  - `{{exchange}}` is the chart's exchange: `NSE`, `BSE` or `MCX`. On a **delayed** chart TradingView
    adds `_DLY` (sometimes `_DL`), for example `NSE_DLY`: those signals are 15 minutes late, so
    BasTrade **refuses** a GO LONG / GO SHORT from it (`delayed_data_alert`) and alerts Prince. An
    EXIT from it is still acted on (closing reduces risk), with a warning. Use a real-time chart.
    Any other exchange is refused at once (`invalid_exchange`) and nothing is traded.
- **Leave `{{close}}` without quote marks.** It must stay `"price": {{close}},`. The others keep
  their quotes.
- Extra fields some indicators add (`sl`, `reason`, `interval`) are accepted and ignored.
- **Use only the BUY, SELL and (v3) EXIT conditions.** Early-warning conditions (KK v9 Conditions 1
  and 2, "Support Touch" and "Resistance Touch"; Anjana Reversal "2 - swing high/low") are not wired
  to BasTrade.
- **Never use strategy "order fills" alerts, except the one setup below.** TradingView also offers
  alerts on a strategy's own trades ("order fills"). With the strategy's default message, or a message
  built from `{{strategy.order.action}}`, the strategy sends a "sell" when it closes a long, and
  BasTrade would open a short in response. **Do not use those.** The one exception is
  [One alert for a strategy (recommended for NIFTY)](#one-alert-for-a-strategy-recommended-for-nifty):
  there every order of the strategy carries its own BasTrade message, and a close sends
  `"action":"EXIT"`.
- **Keep the secret private.** It belongs only in the alert message box. Never put it in a chat,
  an email, a screenshot, the alert name, or anywhere else. If you think someone has seen it, tell
  Prince, who will change it. After that, every alert needs the new secret pasted in.
- **The secret must not contain `"` or `\`.** Either character would break the message, and the
  alert would be rejected.
- If you forget to replace the placeholder, BasTrade refuses the alert (HTTP 401, logged as
  `bad_secret`). No order is placed, but the signal is missed.
- TradingView's alert log has a **"Webhook status"** column. If it shows an error, tell Prince.

## Index futures

The same three messages work on an NSE index futures chart. `{{ticker}}` names the chart (for example
`NIFTY1!`), and that name must match the symbol in the dashboard exactly. Ask Prince before adding an
alert on a futures chart. For NIFTY the recommended setup is the strategy below, with one alert.

## One alert for a strategy (recommended for NIFTY)

The trader's NIFTY setup uses the TradingView **strategy** "Anju V3 Reversal Strategy (Backtest)"
(`pine/scripts/s2.pine`) and **one** alert. The strategy holds BasTrade's four messages in its settings,
one for each kind of order. When an order of the strategy fills, the alert sends that order's message:

| The strategy… | Sends | BasTrade does (on a "Long / short / exit" symbol) |
|---|---|---|
| opens a BUY | `"action":"BUY"` | opens a long |
| opens a SELL | `"action":"SELL"` | opens a short |
| closes a BUY (stop-loss, trailing stop, target, opposite signal or the day-end square-off) | `"action":"EXIT"` | closes the long |
| closes a SELL (the same reasons) | `"action":"EXIT"` | closes the short |
| reverses in one order (a SELL signal while long, a BUY signal while short) | `"action":"SELL"` / `"action":"BUY"` | closes the trade, **then** opens the other side once the close is confirmed |

This one alert replaces the GO LONG, GO SHORT and EXIT alerts on that chart. **Do not add those as
well.**

### Step 1: the dashboard

On **Symbols**, set up the row `NIFTY1!` (What does it trade? an index future):

- **Signals:** **Long / short / exit**.
- **Short:** switched **on** in the Symbols table (Long stays on).
- **Broker stop (points):** **100**. This is only a safety net at the broker. The strategy's own
  stop-loss and trailing stop send the EXIT.
- **Target:** **No target**. Profit is taken by the strategy's EXIT.
- **Which price does your TradingView chart show?** **Near-month future**.
- **Holding:** Intraday (MIS), the only choice for futures.

### Step 2: the strategy's settings on the chart

1. Open a **real-time** `NIFTY1!` chart, on the timeframe you backtested. (A delayed chart's BUY and
   SELL are refused: see "Things to check" above.)
2. Add the strategy **Anju V3 Reversal Strategy (Backtest)** to the chart.
3. Open its settings (the gear icon) and go to the **Inputs** tab:
   - **Backtest period & intraday:** keep **Intraday only (square off at end of day)** ticked. Set
     **Square-off time (HHMM, IST)** to `1505`. Leave **New entries only between (IST)** at `0915-1500`.
   - **Broker commands (for alerts):** tick **Reverse in one order on opposite signal** (ON).
   - Still under **Broker commands (for alerts)**, delete what is in each of the four boxes and paste
     the matching command below. Each command is one line.

**Command: open BUY**

```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"BUY","strategyId":"anju-v3","firedAt":"{{timenow}}"}
```

**Command: open SELL (short)**

```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"SELL","strategyId":"anju-v3","firedAt":"{{timenow}}"}
```

**Command: exit a BUY**

```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"EXIT","strategyId":"anju-v3","firedAt":"{{timenow}}"}
```

**Command: exit a SELL**

```json
{"secret":"PASTE-YOUR-WEBHOOK-SECRET-HERE","symbol":"{{ticker}}","exchange":"{{exchange}}","price":{{close}},"barTime":"{{time}}","action":"EXIT","strategyId":"anju-v3","firedAt":"{{timenow}}"}
```

4. In **each** of the four boxes, replace `PASTE-YOUR-WEBHOOK-SECRET-HERE` with the real webhook
   secret. Keep the quote marks around it. Prince will give you the secret.
5. Check the four boxes: BUY in the first, SELL in the second, EXIT in **both** exit boxes, and
   `"strategyId":"anju-v3"` in all four. Then click **OK**.
6. On the **Properties** tab, the order size does not matter: BasTrade trades the **Lots per trade**
   set on the dashboard. Leave **On every tick** (under Recalculate) unticked, so entries are decided
   only when a candle has closed.

### Step 3: the alert

1. Click **Alert** (the alarm-clock icon), or press `Alt + A`.
2. **Condition:** choose **Anju V3 Reversal Strategy (Backtest)**, then **Order fills only**.
3. **Message:** delete everything in the box and type exactly this, and nothing else:

   `{{strategy.order.alert_message}}`

   No secret goes here. TradingView replaces this with the command of the order that filled.
4. **Notifications:** tick **Webhook URL** and enter exactly:

   `https://bastrade.princem.si/webhook`

5. Give the alert a name you will recognise, for example `NIFTY1! Anju V3`. Click **Create**.

### Good to know

- **After changing any setting of the strategy, create the alert again.** A TradingView alert keeps
  the settings the strategy had when the alert was created. So after changing a command, the
  square-off time or any other input, delete the alert and create it again.
- **The secret is now stored in the strategy's settings on this chart.** Do not share or publish this
  chart or its layout, and do not screenshot the Inputs tab. If the secret changes, paste the new one
  into all four boxes, then create the alert again.
- **There is no "Once Per Bar Close" choice for this alert.** It fires when an order fills. The
  strategy decides an entry when a candle closes, and the order fills at the start of the next candle.
  A stop-loss or trailing stop can fill in the middle of a candle, and its EXIT is sent at once.
- **An EXIT in the same candle as the entry** (a stop hit soon after the entry) is acted on when it
  fired at least 2 seconds after the entry's alert. One within 2 seconds is ignored
  (`exit_older_than_position`). The broker stop and the day-end square-off still protect that trade.
- **The day-end EXIT.** The strategy closes the trade at the close of the first candle that starts at
  or after 15:05. On a 5-minute chart that is 15:10. BasTrade's own square-off of an intraday future
  at 15:10 still applies, and the two never sell twice.
- **A reversal.** With "Reverse in one order" on, a SELL signal while long sends only the SELL
  command. BasTrade closes the long, and opens the short only once the close is confirmed. If the
  close fails, the long stays as it was, with its broker stop, and Prince is alerted.

## MCX commodity futures

MCX alerts use **the same three messages** as above: GO LONG, GO SHORT and EXIT. Do not change the
line `"exchange": "{{exchange}}"`. On an MCX chart TradingView fills in `MCX`, and that is how
BasTrade knows the alert is for MCX.

- **The dashboard row is `MCX:` plus the chart's ticker.** An alert from the chart
  `MCX:CRUDEOIL1!` needs the symbol `MCX:CRUDEOIL1!` in the dashboard. (TradingView's `{{ticker}}` is
  `CRUDEOIL1!`, without the exchange; BasTrade adds `MCX:` because `{{exchange}}` says `MCX`.)
  - An MCX alert never reaches a row without the `MCX:` prefix, and an alert from any other chart
    never reaches an `MCX:` row. If the right row is missing, the alert is skipped
    (`symbol_not_allowed`) and nothing is traded.
- **Which contract.** Front-month charts such as `CRUDEOIL1!` work, and so do next-month charts
  (`CRUDEOIL2!`) and single-contract charts such as `GOLDMF2027` (GOLDM, January 2027). On a `1!`
  chart BasTrade trades the front contract until its roll day, then the next one.
- **Delayed charts.** A delayed MCX chart sends `MCX_DLY` (or `MCX_DL`). BasTrade refuses its GO LONG
  / GO SHORT (`delayed_data_alert`) and still acts on its EXIT, as for NSE.
- **Widen the indicator's session on MCX charts.** In Intraday mode KK v9 only fires inside its
  **Intraday Session** input, which is `0915-1500` by default. MCX trades until 23:30 or 23:55
  (it depends on the time of year). So on each MCX chart, open the indicator's settings and set
  Intraday Session to the hours you want signals in, for example `0900-2300`. Otherwise no evening
  alert will ever fire. Leave it as it is on NSE charts.
- **Not switched on yet.** MCX trading is off in BasTrade until Prince turns it on after testing.
  Until then MCX alerts are received and logged, then skipped (`segment_disabled`). Nothing is traded.

What TradingView sends from MCX and NSE charts, and the dashboard row each alert needs, is pinned in
`contracts/tv-alert.mcx-examples.json`.

---

## Testing without TradingView (for Prince / developers)

`scripts/tv-emulate.ts` sends exactly the alert TradingView would send. It renders the same
template files, uses the same `Content-Type: application/json; charset=utf-8`, and expects the same
HTTP 200 within 3 s. Each run prints the latency, the response and the `x-trace-id`. Since Wave 2 R2
the 200 means "accepted into the inbox" — the decision (PLACE / SKIP + reason) is made by the core's
worker a moment later; `--follow` reads it from the trace (the `--csv` summary needs `--follow`).

```sh
# Start a local NON-PRODUCTION instance with BASTRADE_INSTANCE=test (or dev) on the emulator's
# default port 8799 (check it is free first: ss -ltn | grep :8799), e.g. against a throwaway DB.
# Never type a secret or password inline on the command line (shell history). Either:
read -rs TV_EMULATE_SECRET && export TV_EMULATE_SECRET     # prompts silently
# …or put it in a file only you can read and pass --secret-file ./secret.txt (never --secret on argv).

bun scripts/tv-emulate.ts --one        --symbol RELIANCE --action BUY  --price 1245.25
bun scripts/tv-emulate.ts --one        --symbol RELIANCE --action EXIT --price 1250      # v3 symbol: closes
bun scripts/tv-emulate.ts --one        --symbol RELIANCE --action BUY  --price 1245.25 --exchange NSE_DLY  # → delayed_data_alert
bun scripts/tv-emulate.ts --one        --symbol RELIANCE --action EXIT --price 1250 --strategy-id other   # → exit_strategy_mismatch
bun scripts/tv-emulate.ts --duplicate  --symbol RELIANCE --action SELL --price 1245.25   # 2nd → SKIP duplicate
bun scripts/tv-emulate.ts --bad-secret --symbol RELIANCE --action BUY  --price 1245.25   # → 401 unauthorized
bun scripts/tv-emulate.ts --text-plain --symbol RELIANCE --action BUY  --price 1245.25   # Pine text → 400 invalid_json

# MCX (quote a ticker that contains '!'): the plan line prints the config key the core files it under.
bun scripts/tv-emulate.ts --one --symbol 'CRUDEOIL1!' --exchange MCX     --action BUY  --price 5482  # → MCX:CRUDEOIL1! (MCX off: SKIP segment_disabled)
bun scripts/tv-emulate.ts --one --symbol 'CRUDEOIL1!' --exchange MCX     --action EXIT --price 5490  # v3 MCX symbol: closes the MCX position
bun scripts/tv-emulate.ts --one --symbol 'CRUDEOIL1!' --exchange MCX_DLY --action BUY  --price 5482  # → delayed_data_alert
bun scripts/tv-emulate.ts --duplicate --symbol 'CRUDEOIL1!' --exchange MCX --action BUY --price 5482 # 2nd → SKIP duplicate
bun scripts/tv-emulate.ts --one --symbol 'CRUDEOIL1!' --exchange NFO     --action BUY  --price 5482  # → 400 invalid_exchange (expected)
bun scripts/tv-emulate.ts --csv KK_….csv --symbol KALYANKJIL --speed 60 --dry-run         # print the plan
bun scripts/tv-emulate.ts --csv KK_….csv --symbol KALYANKJIL --speed max --follow        # re-fire back to back

# Follow the alert's trace timeline (logs in to the core API):
read -rs CORE_DASHBOARD_PASSWORD && export CORE_DASHBOARD_PASSWORD
bun scripts/tv-emulate.ts --one --symbol RELIANCE --price 1245.25 --follow

# Print what would be sent, in any mode, without contacting anything:
bun scripts/tv-emulate.ts --one --symbol RELIANCE --price 1245.25 --dry-run
```

The common options are:

- `--url <webhook>`: the default is `http://127.0.0.1:8799/webhook`.
- `--bar-time <ISO>`: sets `{{time}}`. The default is now.
- `--action BUY|SELL|EXIT`, `--exchange <X>` (sets `{{exchange}}`, default `NSE`; `MCX` files the
  alert under `MCX:<symbol>`; an exchange the core does not accept makes `--one` expect its
  `400 invalid_exchange`) and `--strategy-id <id>` (replaces the template's `strategyId`).
- `--interval <tf>`: for `--text-plain`.
- `--speed <n>|max` and `--sides both|long|short`: for `--csv` only. Anywhere else they are an
  error rather than being silently ignored.
- `--dry-run`: works in every mode. It prints the planned alerts and contacts nothing.
- `--core-url <origin>`: for `--follow`. Use it when the webhook URL does not reach the core API.
  On the public host, only `/webhook` and `/health` go to the core, so on the VM pass
  `--core-url http://127.0.0.1:8080`.

The exit codes are:

- 0: every send got the result it expected.
- 1: a send failed, or a safety check refused.
- 2: a usage error.
- 3: done with warnings. For example, a `--csv` replay in which nothing was placed.

At the end of a `--csv` replay the emulator prints a summary: the PLACE count, the SKIP count by
reason, and the errors. A replay where every alert was skipped prints a **WARNING** and exits 3, so
it never looks like a clean success.

The emulator has these safety rules:

- **The address guard.** The emulator refuses production unless you add `--i-know-this-is-prod`.
  It normalises every host it will contact: the webhook, and the core for `--follow`. That means
  upper/lower case, a trailing dot, and `[::ffff:…]`-mapped addresses. It then resolves the host.
  A target counts as production if any of these is true:
  - the host is `bastrade.princem.si`;
  - any resolved address is `20.219.30.202`;
  - any resolved address is local and the port is `:8080`, `:80` or `:443`. Local means
    loopback (all of 127/8, `::1`), `0.0.0.0`/`::`, link-local, or any address of this machine's
    network interfaces (eth0, docker bridges, tailscale, the hostname).

  The core listens on `*:8080` and Caddy on 80/443, so every one of those routes reaches LIVE. A
  production alert with the real secret can place a **real order**.
- **The identity allowlist.** Before it sends anything, the emulator calls `GET /health` on each
  origin. The answer must say `"service": "bastrade"` **and** `"instance": "dev"` or `"test"`.
  - The server takes `instance` from `BASTRADE_INSTANCE`. If that is unset or unknown, it reports
    `"prod"`, which is fail-safe.
  - `"service": "bastrade"` on its own only proves that this is *a* BasTrade server. It is a
    wrong-port guard, never permission to send.
  - A `"prod"` or missing `instance` is refused unless you pass `--i-know-this-is-prod`.
- **No redirects.** The emulator never follows a redirect on any request. A 3xx is a hard failure
  ("target redirected; nothing sent"), so a redirect cannot carry the alert, the secret or the
  dashboard password anywhere else.
- `--dry-run` contacts nothing, so it is always allowed.
- The emulator never prints the secret or the dashboard password, whatever their length.
- With `--bad-secret` the server records the idempotency key as used. This is by design.

**Known limits:**

- The requests do not come from TradingView's IP addresses.
- TradingView's own delivery delays and failures are not reproduced.
- In `--csv` mode, `{{time}}` is the List-of-Trades entry time. That is the strategy's fill time,
  not the exact open time of the signal candle.
- The server applies its real clock. A replay outside trading hours therefore comes back as
  `outside_hours`.
