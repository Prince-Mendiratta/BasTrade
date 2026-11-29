# Setting up the TradingView alerts for BasTrade

> **⚠ PENDING: alert source being decided. Do not set these alerts up yet.**
> `script.pine` (KK v9) is a TradingView **strategy** (`strategy(...)`), and TradingView ignores
> `alertcondition()` in strategies. So "Condition 3" and "Condition 4" do not appear in the alert
> dialog, and the steps below cannot be followed as written yet. Prince is deciding the fix. The
> message templates themselves are final.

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
  - `{{ticker}}` is the stock name. It must match the symbol in the BasTrade dashboard
    **exactly**: TradingView writes Mahindra & Mahindra as `M_M`, while other places write `M&M`. If
    the names differ, BasTrade skips the alert (`symbol_not_allowed`);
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
- **The secret must not contain `"` or `\`.** Either character would break the message, and the
  alert would be rejected.
- If you forget to replace the placeholder, BasTrade refuses the alert (HTTP 401, logged as
  `bad_secret`). No order is placed, but the signal is missed.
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
bun scripts/tv-emulate.ts --duplicate  --symbol RELIANCE --action SELL --price 1245.25   # 2nd → SKIP duplicate
bun scripts/tv-emulate.ts --bad-secret --symbol RELIANCE --action BUY  --price 1245.25   # → 401 unauthorized
bun scripts/tv-emulate.ts --text-plain --symbol RELIANCE --action BUY  --price 1245.25   # Pine text → 400 invalid_json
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
