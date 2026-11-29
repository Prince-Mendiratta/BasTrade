# Setting up the TradingView alerts for BasTrade

This page says exactly what to type into TradingView so its alerts reach BasTrade. You set up
**two alerts on each chart**: one for BUY and one for SELL.

The message text below is the only format BasTrade accepts. The project keeps it in
`contracts/tv-alert.buy.json` and `contracts/tv-alert.sell.json`, and the automated tests check
that this page matches those files.

## Why you have to paste a message

The KK v9 script (`script.pine`) already has alert conditions, but their built-in messages are
plain sentences, for example `BUY CONFIRMED | RELIANCE @ 1245.25 | …`. BasTrade cannot read a
sentence. It rejects it with `invalid_json` and places **no order**.

So every time you create an alert, **replace the message box contents with the text below.** You
do not need to change the script.

## Step by step: the BUY alert (Condition 3)

1. Open the chart of the stock with the **KK Intra and Positional version 9** script on it.
2. Click **Alert** (the alarm-clock icon), or press `Alt + A`.
3. **Condition:** choose the KK v9 script, then **"BUY — Breakout Retest Confirmed"**. This is
   **Condition 3**.
4. **Trigger / frequency:** choose **"Once per bar close"**. Then the alert fires only when the
   candle has finished, and only once per candle.
5. **Message:** delete everything in the box and paste this:

```json
{
  "secret": "PASTE-YOUR-WEBHOOK-SECRET-HERE",
  "symbol": "{{ticker}}",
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

## Step by step: the SELL alert (Condition 4)

Do the same again on the same chart, with two differences:

- **Condition:** choose **"SELL — Breakdown Retest Confirmed"**. This is **Condition 4**.
- **Message:** paste this instead. It is the same as the BUY message except for `"action": "SELL"`:

```json
{
  "secret": "PASTE-YOUR-WEBHOOK-SECRET-HERE",
  "symbol": "{{ticker}}",
  "price": {{close}},
  "barTime": "{{time}}",
  "action": "SELL",
  "strategyId": "kk-v9",
  "firedAt": "{{timenow}}"
}
```

Replace the secret in the same way, use **"Once per bar close"**, and use the same webhook URL.

A SELL alert **opens a short**. It never closes a long. BasTrade closes every trade itself at the
stop-loss, the target, or the end of the day. It only shorts a stock if shorts are switched on for
that stock in the dashboard.

## Things to check

- **Don't change the words in `{{ }}`.** TradingView fills them in when the alert fires:
  - `{{ticker}}` is the stock name;
  - `{{close}}` is the price;
  - `{{time}}` is the candle time;
  - `{{timenow}}` is the time the alert fired.
- **Leave `{{close}}` without quote marks.** It must stay `"price": {{close}},`. The other three
  keep their quotes.
- **Use only Condition 3 and Condition 4.** Conditions 1 and 2 ("Support Touch" and "Resistance
  Touch") are early signals and are not wired to BasTrade.
- **Never use strategy "order fills" alerts.** TradingView also offers alerts on the strategy's
  own trades ("order fills", or messages with `{{strategy.order.action}}`). **Do not use them.**
  The strategy sends a "sell" when it closes a long, and BasTrade would open a short in response.
  Always create the alert from the conditions listed above.
- **Keep the secret private.** It belongs only in the alert message box. Never put it in a chat,
  an email, a screenshot, the alert name, or anywhere else. If you think someone has seen it, tell
  Prince, who will change it. After that, every alert needs the new secret pasted in.
- If you forget to replace the placeholder, BasTrade ignores the alert (`bad_secret`). No order is
  placed, but the signal is missed.
- TradingView's alert log has a **"Webhook status"** column. If it shows an error, tell Prince.

## Futures (later)

These templates are for **NSE equity** (cash) charts. Futures alerts will come later. We have not
yet decided whether to put alerts on the futures chart (e.g. `NIFTY1!`) or on the spot chart.
`{{ticker}}` gives different names on each, so the message may need a change then. Until then, use
the templates above only on equity charts.

---

## Testing without TradingView (for Prince / developers)

`scripts/tv-emulate.ts` sends exactly the alert TradingView would send. It renders the same
template files, uses the same `Content-Type: application/json; charset=utf-8`, and expects the same
HTTP 200 within 3 s. Each run prints the latency, the decision and the `x-trace-id`.

```sh
# Start a local instance on the emulator's default port (8799), e.g. against a throwaway DB, then:
export TV_EMULATE_SECRET=…             # or: --secret-file ./secret.txt   (never --secret on argv)

bun scripts/tv-emulate.ts --one        --symbol RELIANCE --action BUY  --price 1245.25
bun scripts/tv-emulate.ts --duplicate  --symbol RELIANCE --action SELL --price 1245.25   # 2nd → SKIP duplicate
bun scripts/tv-emulate.ts --bad-secret --symbol RELIANCE --action BUY  --price 1245.25   # → SKIP bad_secret
bun scripts/tv-emulate.ts --text-plain --symbol RELIANCE --action BUY  --price 1245.25   # Pine text → 400 invalid_json
bun scripts/tv-emulate.ts --csv KK_….csv --symbol KALYANKJIL --speed 60 --dry-run         # print the plan
bun scripts/tv-emulate.ts --csv KK_….csv --symbol KALYANKJIL --speed max                 # re-fire back to back

# Follow the alert's trace timeline (logs in to the core API):
CORE_DASHBOARD_PASSWORD=… bun scripts/tv-emulate.ts --one --symbol RELIANCE --price 1245.25 --follow
```

The common options are:

- `--url <webhook>`: the default is `http://127.0.0.1:8799/webhook`.
- `--bar-time <ISO>`: sets `{{time}}`. The default is now.
- `--interval <tf>`: for `--text-plain`.
- `--sides both|long|short`: for `--csv`.
- `--core-url <origin>`: for `--follow`. Use it when the webhook URL does not reach the core API.
  On the public host, only `/webhook` and `/health` go to the core, so on the VM pass
  `--core-url http://127.0.0.1:8080`.

The exit code is 0 when every send gets the result it expected, 1 when one does not, and 2 for a
usage error.

The emulator has these safety rules:

- It **refuses to send to production** unless you add `--i-know-this-is-prod`. Production means
  `bastrade.princem.si`, `20.219.30.202`, or `127.0.0.1:8080` / `localhost:8080`, which is where
  the core daemon binds on the VM. A production alert with the real secret can place a **real
  order**.
- Before it sends anything, it calls `GET /health` on the target, which must answer
  `"service": "bastrade"`. A wrong port or an unrelated service therefore never receives an alert.
- `--dry-run` never sends anything, so it is always allowed.
- It never prints the secret.
- With `--bad-secret` the server records the idempotency key as used. This is by design.

**Known limits:**

- The requests do not come from TradingView's IP addresses.
- TradingView's own delivery delays and failures are not reproduced.
- In `--csv` mode, `{{time}}` is the List-of-Trades entry time. That is the strategy's fill time,
  not the exact open time of the signal candle.
- The server applies its real clock. A replay outside trading hours therefore comes back as
  `outside_hours`.
