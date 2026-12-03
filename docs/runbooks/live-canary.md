# Runbook: live canary (equity + NIFTY futures) and the recorders

**Who runs it:** Prince, by hand, during market hours. Nothing runs it automatically.
**What it costs:** ₹0 if nothing fills. Angel charges brokerage only on executed orders, and a
placed, modified and cancelled order is not executed.
**What it is for:** one real place → modify → cancel against Angel One, to capture what Angel
actually sends back. The capture is saved as a redacted fixture that tests can pin:

- the REST envelopes for quote, place, modify, cancel and the order book;
- the order-book row (does it echo our `ordertag`?);
- every order-update WebSocket message. `mapOrderUpdate` in `src/broker/orderUpdates.ts`
  still guesses these field names today.

---

## 1. What the canary does

| Mode | Order | Price | Product |
|---|---|---|---|
| `equity` | BUY LIMIT, **1 share** of `--symbol` | `0.9 × LTP`, rounded **down** to the tick. Hard cap ≤ 0.9 × LTP, and never below the stock's lower circuit (read from the FULL quote). If the quote has no band, it aborts. | `DELIVERY` (default) or `INTRADAY` (`--product`) |
| `nfo` | BUY LIMIT, **1 lot** (qty = `lotsize` from the scrip master, in units, e.g. 65) of the **near-month NIFTY future** | **1.5 % below LTP**, rounded down to the contract tick (₹0.10; the master stores `10.000000` paise). It is allowed only between 1.0 % and 1.9 % below. | `INTRADAY` |

Steps: guards → session → quote → order-book preflight → start the order-update listener →
**place** → wait → order book → **fresh quote** → **modify** (equity −1 % and ≤ 0.9 × the fresh
LTP; NFO to 1.75 % below the fresh LTP) → wait → order book → **cancel** → wait → **final
order-book check**.

The modify is priced from a quote taken just before it, not from the first one, which is a few
seconds old by then. The modify is skipped and the order cancelled at once in any of these
cases:
- the fresh quote is stale or missing;
- the market has moved towards the working order (equity: the order is now above 0.9 × LTP;
  NFO: it is now less than 1 % below LTP);
- no lower price fits every guard.

### Why NFO is 1.5 % below, not "≤ 0.97 × LTP"

NSE's **Limit Price Protection (LPP)** rejects an index-futures limit order more than **±2 %**
from the reference price, which is the 30-second average trade price. A BUY at 0.97 × LTP
(3 % below) would be **rejected by the exchange**. It would never rest, so modify and cancel
could not be tested. The canary therefore sits:

- at least **1.0 %** below LTP. That is about ₹260 on NIFTY ≈ 26,000, and NIFTY does not move
  that far in the ~10 seconds the order lives;
- at most **1.9 %** below LTP, leaving headroom under the 2 % LPP limit.

The guard re-checks the price after tick rounding. If the market is falling fast, the
reference can sit above LTP, and the exchange may still reject the order. That costs nothing:
the canary records the rejection (exit code 4), and that is a useful fixture too.

**Margin:** an NFO limit order blocks margin for 1 lot (about ₹1.9 lakh for NIFTY) while it is
open. The **F&O segment must be active** on the account (Angel needs income proof). If it is
not active, or margin is short, Angel rejects the order. That is harmless, and the rejection
text is captured.

### Guards (all hard)

- **Quantity:** exactly 1 share (equity) or exactly 1 lot (NFO). Nothing else is accepted.
- **Time:** refuses outside **09:20–15:00 IST, Monday to Friday**. This avoids the pre-open, the
  first minutes and the close. There is no holiday calendar: on an exchange holiday Angel
  simply rejects the order.
- **Host:** refuses unless the public IP (from `api.ipify.org`, with `ifconfig.me` as fallback)
  is the registered static IP **20.219.30.202**. Run it on the Azure VM only.
- **Confirmation:** refuses without `--confirm-live`. This check runs before any network call.
- **Pacing:** a live run refuses `--settle-ms` below 1000. The order book allows 1 request per
  second.
- **Fresh quote:** refuses if the quote is not for the exact token, or if its `exchFeedTime` is
  more than 60 s old (a stale feed or an illiquid stock). It never falls back to "the first row".
- **One at a time:** before placing, it reads the order book and refuses if any order tagged
  `BTCANARY…` is still open, for example one left over from an earlier, interrupted run.
- **Ambiguous place:** if the place call itself fails, Angel may still have accepted the order,
  so there is no order id to go on. The canary re-reads the order book once after the settle
  time. If nothing tagged with this run's `ordertag` shows up, it reports **UNKNOWN**
  (`open canary orders remaining: UNKNOWN`) and exits 3, never 1: check the order book by hand.
- **Cleanup:** on any error, or on **SIGINT (Ctrl-C), SIGTERM or SIGHUP (an SSH drop)**, it
  cancels the order. If the order book does not show the order yet, it cancels by order id
  anyway. It then re-reads the book, and retries the cancel once for any `BTCANARY…` order
  still open. If an order is still open, or the order cannot be found to confirm it closed,
  it says so loudly and exits 3.
- **⚠ Depends on an unverified fact: does `getOrderBook` echo `ordertag`?** The one-at-a-time
  preflight, the ambiguous-place re-read, and finding our order when there is no order id all
  match rows by `ordertag`. Angel accepts the tag on placeOrder, but whether the order book
  returns it is **unverified**. The first live fixture answers it: look at
  `ordertag echoed: … orderbook=yes|no` (§4). **If it says `orderbook=no`:**
  - the preflight is blind, so check the Angel app for open `BTCANARY…` orders yourself
    before each run;
  - matching falls back to the order id alone. An ambiguous place (no order id) then always
    ends UNKNOWN, exit 3: check by hand.
- **Fills are never "ok":** if any check sees `orderstatus = complete` or `filledshares > 0`,
  the run reports **FILLED**, prints square-off instructions and exits 3. This also covers a
  fill during the cancel, a cancel call that itself errored, and partial fills (the unfilled
  rest is cancelled).

The order is tagged `ordertag = BTCANARY<E|F><MMDDhhmmss>` (19 characters; Angel's limit is 20).
`E` means equity and `F` means futures. Look for that tag in the Angel app if anything goes wrong.

---

## 2. When to run it

- On a normal trading day, **between 10:00 and 14:30 IST**, when liquidity is good and you are
  well away from both window edges.
- **After** the morning login (`POST /api/session` from the dashboard). The canary then
  *reuses* today's session from the DB, read-only, and does not mint a second one. If there is
  no session today, it mints its own with TOTP, as the backtest runner does.
  `--mint-session` forces that.
- **Do not use `--mint-session` while the core is trading.** Whether a second TOTP login
  invalidates the core's JWT or feed token is unverified. If it does, the core's order path,
  LTP feed and order-update socket would drop mid-session. Mint a session only when the core
  has no session today, or is stopped.
- Run it once for `equity`. Run `nfo` once the F&O segment is active.
- It does **not** need the trading server to be stopped or running. If the server is running,
  its order-update client sees the canary's messages too, but ignores them: the order id
  matches no position. Set `RECORDER_ENABLED=1` and the recorder also saves them, which gives
  a second, independent capture.
- **Unverified: two order-update sockets at once.** While the canary runs, the core's
  order-update socket and the canary's are open on the same client code. Angel documents a
  3-connection limit for market data, but nothing for the order-update service. If Angel drops
  the older socket, the core falls back to its reconnect loop, and the reconciler covers any
  fill. Watch `journalctl -u bastrade` for `order_updates` reconnects during the run. To avoid
  the question entirely, run the canary when the core has no open live positions.

---

## 3. Exact commands

Run these from the **deployed checkout**, so `.env` and `./data/bastrade.db` are found, and
**inside tmux**, so a dropped SSH connection cannot interrupt the run halfway:

```bash
tmux new -s canary            # reattach later with: tmux attach -t canary
cd /home/prince/BasTrade

# 0. Rehearse first: the whole flow against the in-process mock (no network, no credentials).
bun run scripts/live-canary.ts --dry-run

# 1. Equity: pick a cheap, liquid NSE stock whose price band is ≥ 10 % below LTP
#    (a 20 % band stock is safest; F&O stocks often have a 10 % dynamic band and the canary
#    will refuse if 0.9 × LTP is under the lower circuit — that is the guard working).
bun run scripts/live-canary.ts --mode equity --symbol <SYMBOL> --confirm-live

# 2. NIFTY futures, 1 lot, near month (needs the F&O segment active):
bun run scripts/live-canary.ts --mode nfo --confirm-live
```

Optional flags:

| Flag | Default | Effect |
|---|---|---|
| `--product DELIVERY\|INTRADAY` | `DELIVERY` | Equity product. With DELIVERY, a mistaken 1-share fill just sits in holdings. Use INTRADAY to pin the MIS payload. |
| `--equity-pct 0.85` | `0.9` | A deeper equity price. Anything above 0.9 is refused. |
| `--underlying NIFTY` | `NIFTY` | Index for NFO mode. |
| `--nfo-offset-pct 1.5` | `1.5` | NFO distance below LTP. Allowed range 1.0–1.9. |
| `--nfo-modify-offset-pct 1.75` | `1.75` | NFO modify price. Allowed range 1.0–1.9. |
| `--settle-ms 3000` | `3000` | Wait after each step for order-update messages. A live run refuses anything below 1000: the order book is rate-limited to 1 request per second. |
| `--out ./data/canary` | `./data/canary` | Fixture root. |
| `--mint-session` | off | Do not reuse the DB session. **Not while the core is trading** (§2). |

Exit codes:

| Code | Meaning |
|---|---|
| 0 | OK |
| 1 | Error. The order was auto-cancelled and checked. |
| 2 | Refused by a guard. Nothing was sent. |
| **3** | **The order FILLED, or an order is still open. Act now (§5).** |
| 4 | Rejected by Angel or the exchange. Captured; nothing is open. |
| 130 | Aborted by SIGINT (Ctrl-C), SIGTERM or SIGHUP. The order was auto-cancelled and checked. |

---

## 4. What to look for

The script prints a summary like this one, from a dry run against the mock:

```
[canary] equity: SBIN-EQ (NSE:3045) LTP 800 band 640–960 → BUY LIMIT 1 @ 720 DELIVERY, modify → 712.8, tag BTCANARYE1130103000
[canary] placed order 261130000000001
[canary] modified 261130000000001 → 712.8
[canary] cancel sent for 261130000000001
[canary] equity: ok (order 261130000000001)
[canary] observed fields:
  place response : data.orderid, data.script, data.uniqueorderid, errorcode, message, status
  order book row : averageprice, duration, exchange, …, orderid, orderstatus, ordertag, …
  order updates  : error-message, order-status, orderData.orderid, orderData.orderstatus, …, user-id [4 message(s)]
  ordertag echoed: place=no orderbook=yes ws=yes
  mapOrderUpdate : understood 0 of 4 message(s) as terminal updates
  open canary orders remaining: 0
[canary] fixture: data/canary/2026-11-30/canary-equity-103000.json
```

Check these lines:

1. **`open canary orders remaining: 0`.** Anything else means you must act now (§5).
2. **`ordertag echoed`.** R1's write-ahead / adopt-first design depends on finding orders by tag.
   If `orderbook=no`, R1 must fall back to matching on uniqueorderid + symbol + side + qty.
3. **`order updates` field names.** If the real messages nest the order under `orderData`
   (as in the SmartAPI docs and the mock), then today's `mapOrderUpdate` reads **none** of
   them, because it looks for top-level `orderid` / `orderstatus`. `mapOrderUpdate : understood
   0 of N` shows exactly that. Fix the parser against the real fixture (a separate batch);
   until then, live fills depend on the reconciler / poller.
4. **`order book row`.** Pin the reconciler's field names (`orderstatus`, `averageprice`,
   `filledshares`, `ordertag`, `uniqueorderid`).
5. **NFO only.** Confirm the order was accepted with `quantity` = lot size in **units** (65). If
   Angel rejects it with "not a multiple of lot size" or similar, the unit question is answered
   the other way.
6. **NFO — still open (F3 review), not answered by today's canary flow; record them when F0 runs:**
   - **Modify of a TRIGGERED SL-L.** Does Angel accept a `modifyOrder` of an SL-L whose trigger
     was hit (status `open`, its limit working unfilled)? The exit watchdog
     (`src/execution/exitWatchdog.ts`) reprices a gapped-through stop that way; if Angel refuses,
     each attempt fails (`stop_reprice_failed`) and the watchdog escalates to cancel + LIMIT flatten.
   - **A cancel inside 15:15–15:20.** SmartAPI refuses order ENTRY then; is a CANCEL accepted? The
     watchdog's FUT entry-TTL cancel (`ExitWatchdog.entries()`) does not skip that window today.
   - **NFO `getPosition` netqty unit** — units (lots × lot size) or lots.
7. **Equity order types (the Dec 2026 swap to `limit_sll`, `docs/runbooks/order-types.md`) — record
   before the first live equity trade:**
   - **Does Angel accept STOPLOSS_LIMIT on NSE equity?** variety `STOPLOSS`, producttype `INTRADAY`
     (and `DELIVERY`). For acceptance at ₹0, canary-style: a BUY SL-L with its trigger far ABOVE the
     LTP (it cannot trigger), limit just above the trigger, then cancel. For the trigger and fill
     behaviour: a 1-share probe (buy 1, place its SELL SL-L, let it trigger or cancel it). If Angel
     rejects SL-L, every stop is rejected and each position is flattened at once (`protect_failed`).
     **Roll back to `market_slm` immediately** (`PUT /api/order-settings {"orderPolicy":"market_slm"}`).
   - **What does Angel report while the SL-L waits for its trigger?** Record the order book's
     `orderstatus` string, and the order-update push's status and code. We assume "trigger pending" /
     AB10. Also record what both say once it has triggered: "open" while the limit works unfilled.
     `listOrders` derives `triggered` from that string; the gap-through watchdog keys on the price,
     not on this status.
   - **Modify of a TRIGGERED equity SL-L** (as item 6, on NSE): the gap-through reprice uses it.
   - **A marketable equity LIMIT** (BUY at LTP + 0.2 %): is it accepted and filled as a LIMIT, or
     converted or rejected (MPP)? And is a CANCEL of a working equity LIMIT entry accepted (the entry
     TTL)?

### Pin the fixture

```bash
cp data/canary/<day>/canary-equity-<hhmmss>.json tests/fixtures/canary/live-equity-<day>.json
bun test tests/unit/canary.fixtures.test.ts
```

The fixture is already redacted: session tokens, API key, client code, MPIN and TOTP secret
are replaced with `***`. `tests/unit/canary.fixtures.test.ts` checks every file in that folder,
re-runs the current `mapOrderUpdate` on each captured message, and compares the result with
the verdict stored in the file. A parser change that reads a real message differently
therefore fails until it is reviewed. Still, look through it before committing it.

---

## 5. How to abort / if something goes wrong

- **Ctrl-C once** (or `kill <pid>`, or a dropped SSH session, which sends SIGHUP). The script
  cancels the order, re-reads the order book and exits 130. A second signal force-quits
  *without* cleanup; only send one if the script hangs, then do the next step. Under tmux an
  SSH drop does not reach the script at all: `tmux attach -t canary` and let it finish.
- **Exit 3, or you are unsure.** Open the Angel One app → Orders. Cancel any open order tagged
  `BTCANARY…`, or the order id the script printed. If it says **FILLED**: equity on DELIVERY
  is 1 share sitting in holdings, so sell it whenever you like. On INTRADAY / NFO, square off
  the position now (1 share / 1 lot) to avoid overnight or auto-square-off charges (~₹20 + GST).
- **A rejection** (exit 4) needs no action. Read the `text` in the fixture's order-book row.

---

## 6. The recorders (`RECORDER_ENABLED=1`)

These are opt-in, set in `/home/prince/BasTrade/.env`, and take effect after
`sudo systemctl restart bastrade`. **Turn them on as soon as this is deployed: every market
day without recording is a lost replay fixture.** No broker serves 1-minute history for
expired NIFTY contracts.

| Variable | Default | Meaning |
|---|---|---|
| `RECORDER_ENABLED` | off | `1` turns on the tick recorder **and** the raw webhook / order-update recorder. |
| `RECORDER_DIR` | `./data/recordings` | Files go in `<dir>/<IST YYYY-MM-DD>/`. |
| `RECORDER_WINDOW_IST` | `09:00-15:45` | Weekday window in which the tick recorder connects. |
| `RECORDER_MODE` | `snap` | Mode for equity + futures: `ltp`, `quote` (+volume) or `snap` (+volume, +OI). The NIFTY spot index is always LTP. |
| `RECORDER_FUT_UNDERLYINGS` | `NIFTY` | Comma list. Each gets its near and next contracts. |
| `RECORDER_FUT_CONTRACTS` | `2` | Contracts per underlying. |
| `RECORDER_EXTRA_TOKENS` | (none) | Extra `exchangeType:token` pairs, e.g. `2:54749,1:2885`. |
| `RECORDER_FLUSH_INTERVAL_MS` | `1000` | Batch flush cadence. |
| `RECORDER_BUFFER_MAX` | `50000` | Per-file buffer cap. Beyond it, records are dropped and counted. |
| `RECORDING_RETENTION_DAYS` | `30` | Retention for raw webhook / order-update files (minimum 1). |
| `TICK_RECORDING_RETENTION_DAYS` | `180` | Retention for tick files (minimum 1; "forever" is not offered, because the disk is shared with the trading DB). Copy older days elsewhere first if you want to keep them. |
| `RECORDER_MIN_FREE_GB` | `10` | Free-disk floor. Below it every recorder stops writing; drops are counted and a `recorder_disk_low` warning is logged. |
| `RECORDER_WEBHOOK_MAX_MB_PER_DAY` | `20` | Daily cap for `webhooks.ndjson`. Lines beyond it are dropped and counted. |

**Disk safety.** The root disk holds the trading SQLite DB too; it was 94 % full (about 65 GB
free) when this was written, and a full disk would break the DB's writes.
- Below `RECORDER_MIN_FREE_GB` all recording pauses, and resumes by itself once space is back.
  The free space is checked every 60 s.
- Finished days are **gzipped** (`*.ndjson.gz`, roughly 10× smaller) at boot when outside
  market hours, and daily at 16:00 IST. The same pass applies retention.
- Folders are created `0700` and files `0600`, whatever the umask.

What gets written, one JSON object per line:

- `ticks.ndjson`:
  `{"recv_ts_us":…,"ex":2,"token":"58875","ltp":26110.1,"mode":3,"exch_ts_ms":…,"seq":…,"ltq":65,"atp":26100.5,"vol":4242,"oi":15000000}`
- `webhooks.ndjson`. The body is stored only when it is JSON carrying the configured webhook
  secret (redacted to `***`):
  `{"recv_ts_us":…,"path":"/webhook","status":200,"trace_id":"01K…","bytes":96,"body":"{\"secret\":\"***\",…}"}`
  Anything that fails the secret check (plain text / invalid JSON, a wrong or missing secret,
  no secret configured), gets a non-2xx answer, or is larger than 16 KB is stored as **metadata
  only**, so spam cannot fill the disk. `/webhook` has no rate limit, so the webhook buffer is
  also kept small (2 000 lines between 1 s flushes; extra arrivals are dropped and counted):
  `{"recv_ts_us":…,"path":"/webhook","status":400,"trace_id":"01K…","bytes":48,"body_omitted":"invalid_json","body_sha256":"44fd…"}`
- `order-updates.ndjson`:
  `{"recv_ts_us":…,"raw":"{\"user-id\":\"***\",…}"}`

**Health:** `GET /api/metrics` → `recorders.ticks` shows the state, why it is idle (`no_session`,
`outside_window`, …), ticks, drops, reconnects and the last tick per `ex:token` stream.
`recorders.raw` shows the writer stats (including `webhookBodiesOmitted` and
`webhookCapDropped`), and `recorders.disk` shows the free space, the floor and whether
recording is paused (`ok`). The tick recorder's reconnect backoff resets only after the first
tick on a connection, or after 30 s connected. A server that accepts and then immediately
closes therefore backs off up to 60 s, instead of reconnecting every 1–2 s.

The tick recorder opens its **own** market-data WebSocket, separate from the trading feed.
Angel allows up to 3 market-data connections per client code, so the trading feed plus the
recorder use 2 of the 3. The order-update sockets (the server's, and the canary's while it
runs) are a different Angel service (`tns.angelone.in`). The recorder starts only when
today's session exists and only inside the window.
