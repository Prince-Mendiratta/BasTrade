# Runbook: live canary (equity, NIFTY futures, MCX) and the recorders

**Who runs it:** Prince, by hand, during market hours. Nothing runs it automatically.
**What it costs:** ₹0 if nothing fills. Angel charges brokerage only on executed orders, and a
placed, modified and cancelled order is not executed.
**What it is for:** one real place → modify → cancel against Angel One, to capture what Angel
actually sends back. The capture is saved as a redacted fixture that tests can pin:

- the REST envelopes for quote, place, modify, cancel and the order book;
- the order-book row (does it echo our `ordertag`?);
- every order-update WebSocket message. `mapOrderUpdate` in `src/broker/orderUpdates.ts`
  still guesses these field names today.

**MCX** has its own section, §7: a zero-risk margin probe that settles whether Angel's MCX
`quantity` is in units or lots, and then the MCX canary.

---

## 1. What the canary does

| Mode | Order | Price | Product |
|---|---|---|---|
| `equity` | BUY LIMIT, **1 share** of `--symbol`. Then **the SL-L probe** (below) | `0.9 × LTP`, rounded **down** to the tick. Hard cap ≤ 0.9 × LTP, and never below the stock's lower circuit (read from the FULL quote). If the quote has no band, it aborts. | `DELIVERY` (default) or `INTRADAY` (`--product`) |
| `nfo` | BUY LIMIT, **1 lot** (qty = `lotsize` from the scrip master, in units, e.g. 65) of the **near-month NIFTY future** | **1.5 % below LTP**, rounded down to the contract tick (₹0.10; the master stores `10.000000` paise). It is allowed only between 1.0 % and 1.9 % below. | `INTRADAY` |
| `mcx` | BUY LIMIT, **1 lot** of the near-month MCX future (default CRUDEOILM), in the unit `--qty-unit` names. Then probe orders. See §7. | Two ticks above the lower circuit, and at least 2 % below LTP | `INTRADAY` |

Steps: guards → session → quote → order-book preflight → start the order-update listener →
**place** → wait → order book → **fresh quote** → **modify** (equity −1 % and ≤ 0.9 × the fresh
LTP; NFO to 1.75 % below the fresh LTP) → wait → order book → **cancel** → wait → **final
order-book check**.

**The equity SL-L probe (Dec 2026).** It asks Angel whether NSE equity takes a STOPLOSS_LIMIT
through SmartAPI, which the `limit_sll` order policy sends for every stop. It runs only once the
BUY LIMIT is cancelled and the final check proved it closed.
1. The window is re-checked, and a **fresh quote** taken.
2. It places **one SELL STOPLOSS_LIMIT** (variety `STOPLOSS`):
   - **1 share**, `INTRADAY`, tag `BTCANARYS…`;
   - **trigger 3 % below LTP**, rounded down to the tick; never closer than 2 %, so it cannot trigger
     in the seconds it lives;
   - **limit = trigger − max(1 tick, 0.5 %)**, the production SL-L gap;
   - both inside the stock's band. If they do not fit, the probe is **skipped**, not sent.
3. It reads the order back from the order book (expected: `trigger pending`).
4. It cancels it, and proves the cancel with the same final check as every canary order.
5. The verdict goes into the fixture (`equitySll`) and the summary:
   - **ACCEPTED**: it rested (or filled);
   - **REJECTED**: with Angel's errorcode and message, or the order book's text;
   - **UNPROVEN**: skipped, or never visible; run it again.

Notes:
- `INTRADAY` always: a DELIVERY SELL needs holdings, so Angel would reject it for that, which says
  nothing about SL-L. DELIVERY stops stay unprobed.
- Never MARKET: the whole run sends only LIMIT and STOPLOSS_LIMIT.
- `--dry-run` runs the probe against the mock.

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
  no session today, or the DB cannot be read, it **refuses** (exit 2) and names the reason. Only
  `--mint-session` makes it log in with TOTP itself.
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

Run these from the **deployed checkout** (`$CHECKOUT` below: `/home/prince/BasTrade` until the
release-layout migration, `$R/current` after it), so `.env` and `./data/bastrade.db` are found, and
**inside tmux**, so a dropped SSH connection cannot interrupt the run halfway:

```bash
tmux new -s canary            # reattach later with: tmux attach -t canary
cd "$CHECKOUT"                # the deployed checkout: its .env and data/ (release layout: $R/current)

# 0. Rehearse first: the whole flow against the in-process mock (no network, no credentials).
#    With no --mode it rehearses equity, nfo and mcx (mcx as --qty-unit units).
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
[canary] equity: SBIN-EQ (NSE:3045) LTP 800 band 640–960 → BUY LIMIT 1 @ 720 DELIVERY, modify → 712.8, tag BTCANARYE1130103000; then the SL-L probe (SELL STOPLOSS_LIMIT 1, INTRADAY, ~3% below LTP)
[canary] placed order 261130000000001
[canary] modified 261130000000001 → 712.8
[canary] cancel sent for 261130000000001
[canary] equity SL-L probe: SELL STOPLOSS_LIMIT 1 SBIN-EQ INTRADAY, trigger 776 limit 772.1 (LTP 800)
[canary] equity SL-L: placed 261130000000002
[canary] equity SL-L: accepted (trigger pending); cancel sent for 261130000000002
[canary] equity: ok (order 261130000000001)
[canary] observed fields:
  place response : data.orderid, data.script, data.uniqueorderid, errorcode, message, status
  order book row : averageprice, duration, exchange, …, orderid, orderstatus, ordertag, …
  order updates  : error-message, order-status, orderData.orderid, orderData.orderstatus, …, user-id [4 message(s)]
  ordertag echoed: place=no orderbook=yes ws=yes
  mapOrderUpdate : understood 0 of 4 message(s) as terminal updates
[canary] equity SL-L probe: ACCEPTED ("trigger pending"), cancel proven — SELL STOPLOSS_LIMIT 1 SBIN-EQ INTRADAY, trigger 776 limit 772.1 (LTP 800)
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
     (and `DELIVERY`).
     - **INTRADAY: the equity canary's SL-L probe answers it at ₹0** (§1; the `SL-L probe:` line).
     - DELIVERY is not probed: a DELIVERY SELL needs holdings.
     - For the trigger and fill behaviour: a 1-share probe (buy 1, place its SELL SL-L, let it
       trigger or cancel it).
     - If Angel rejects SL-L, every stop is rejected and each position is flattened at once
       (`protect_failed`). **Roll back to `market_slm` immediately**
       (`PUT /api/order-settings {"orderPolicy":"market_slm"}`).
   - **What does Angel report while the SL-L waits for its trigger?** Record the order book's
     `orderstatus` string, and the order-update push's status and code. We assume "trigger pending" /
     AB10. Also record what both say once it has triggered: "open" while the limit works unfilled.
     `listOrders` derives `triggered` from that string; the gap-through watchdog keys on the price,
     not on this status.
   - **Modify of a TRIGGERED equity SL-L** (as item 6, on NSE): the gap-through reprice uses it.
   - **A marketable equity LIMIT** (BUY at LTP + 0.2 %): is it accepted and filled as a LIMIT, or
     converted or rejected (MPP)? And is a CANCEL of a working equity LIMIT entry accepted (the entry
     TTL)?
8. **Equity: the `SL-L probe:` line** (item 7's first question). This is the move runbook's M0.7 gate:
   - **`ACCEPTED ("…"), cancel proven`**: Angel takes NSE equity SL-L. Note the status in the
     quotes; `trigger pending` is what the code assumes.
   - **`REJECTED — <Angel's message>`**: read the message.
     - A rejection of the order TYPE (SL-L not allowed) means **`market_slm`** (order-types.md).
     - A rejection for another reason (margin, short-selling, the band) says nothing about SL-L:
       fix the reason, or pick another symbol, and run it again.
   - **`UNPROVEN`**: it was skipped (the window, a stale quote, a band too narrow for a stop 3 %
     below), or never visible. Run it again.
   - **`cancel NOT proven`** (exit 3): a pending SELL SL is still on Angel. Cancel it now (§5).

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
  `BTCANARY…`, or the order id the script printed. The SL-L probe's order is a pending **SELL SL**
  tagged `BTCANARYS…`.
- **If it says FILLED:**
  - equity on DELIVERY is 1 share sitting in holdings, so sell it whenever you like;
  - a filled SL-L probe is a **1-share INTRADAY SHORT**: buy it back now;
  - on INTRADAY / NFO, square off the position now (1 share / 1 lot) to avoid overnight or
    auto-square-off charges (~₹20 + GST).
- **A rejection** (exit 4) needs no action. Read the `text` in the fixture's order-book row.

---

## 6. The recorders (`RECORDER_ENABLED=1`)

These are opt-in, set in the core's env file (`$R/shared/.env` in the release layout; before it, the
deployed checkout's `.env`), and take effect after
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

---

## 7. MCX (batch M0): the margin probe, then the MCX canary

**Who runs it:** the lead, with Prince, by hand, in MCX market hours. Nothing runs it
automatically, and no test ever talks to Angel.

**Why it exists.** Before any MCX code relies on it, one fact must be settled: is Angel's MCX
order `quantity` in **units** (lots × `lotsize`, as on NFO) or in **lots**? The research expects
units (`docs/research/2026-12-03-mcx/02-angel-tradingview-mcx.md` §2 and §11), but the evidence
is forum posts by Angel staff from 2021. A wrong answer sends an order `lotsize` times too big:
10× on CRUDEOILM, 100× on GOLDM.

So there are two tools, run in this order:

1. **`scripts/mcx-margin-probe.ts`: zero risk.** It places **no order**. It reads one FULL quote
   and asks Angel's margin calculator (`margin/v1/batch`) what one CRUDEOILM contract would cost
   at `quantity` = 10 (its `lotsize`), 1 and 20, for `INTRADAY` and `CARRYFORWARD`. From that it
   concludes **UNITS**, **LOTS** or **INCONCLUSIVE**. A verdict needs two things:
   - quantity 20 must cost twice quantity 10. A calculator that ignores the quantity proves
     nothing.
   - `CARRYFORWARD` must be conclusive, and `INTRADAY` must not disagree with it. INTRADAY may
     carry broker leverage, and at 4× leverage ten lots look like one.

   The probe tests Angel's **margin** API. The canary's quantity-1 check then tests the **order**
   API.
2. **`scripts/live-canary.ts --mode mcx`: ₹0 if nothing fills.** One far-from-market order of
   1 lot in the unit the probe found (`--qty-unit units|lots`, required, no default). It places,
   modifies and cancels that order, then sends three probe orders, each closed before the next.

### 7.1 Before the first run

- **The commodity segment must be active** on the account: Angel app → Account → Profile →
  Manage Segment → Commodity, with financial proof if the account holds no equity. Angel processes
  it in about 3 working days. "Exchange not enabled" usually means the **ECN consent** is missing.
  Until the segment is active, the canary's orders are rejected: harmless, and captured (exit 4).
- **Funds.** A resting 1-lot CRUDEOILM order blocks about ₹9,000 of margin while it lives. Angel
  allocates margin cash first, then NFO, then MCX, so MCX gets whatever equity and NFO leave free.
- **Same host and session rules as §2.** Run on the VM (static IP **20.219.30.202**), inside
  tmux, after the morning login. Both tools reuse today's session from the DB, read-only.
  - Both **refuse** (exit 2) if there is no session today, or the DB cannot be read, unless you
    pass `--mint-session`.
  - **Do not use `--mint-session` while the core is trading** (§2).
- **Both tools may rewrite `./data/scripmaster.json` in the production checkout.** If that cached
  scrip master is more than 12 hours old, they download Angel's current one and replace the file.
  This is the same file the core reads. The write is atomic (a temp file, then a rename), and the
  content is what the core would download itself. Still, know it happens. To avoid it, run after
  the core's morning refresh.
- **Unknown flags are refused** (exit 2), so a typo cannot silently change a run.
- **This code is on branch `feat/v2-mcx-m0`, not yet deployed.** Until it is merged and deployed,
  run the scripts from the worktree with the deployed checkout as the working directory. Bun then
  loads `.env`, and finds `./data/bastrade.db` and `./data/scripmaster.json`, from there:

  ```bash
  cd "$CHECKOUT"                   # the deployed checkout
  bun run .worktrees/v2-mcx-m0/scripts/mcx-margin-probe.ts …
  ```

  If `.env` is not picked up, the scripts refuse with "ANGEL_API_KEY … not set" (exit 2) before
  any network call.

### 7.2 Exact commands

```bash
tmux new -s mcx                    # reattach later with: tmux attach -t mcx
cd "$CHECKOUT"                     # the deployed checkout (release layout: $R/current)
S=.worktrees/v2-mcx-m0/scripts     # until feat/v2-mcx-m0 is deployed; afterwards S=scripts

# 0. Rehearse (in-process mock; no network, no credentials). Expected exit codes in brackets.
bun run $S/mcx-margin-probe.ts                                      # [0] VERDICT: UNITS
bun run $S/mcx-margin-probe.ts --simulate lots                      # [0] VERDICT: LOTS
bun run $S/live-canary.ts --dry-run --mode mcx --qty-unit units     # [0] mcx: ok
bun run $S/live-canary.ts --dry-run --mode mcx --qty-unit units --mock-unit lots
                                                                    # [2] the margin preflight refuses: nothing placed
bun run $S/live-canary.ts --dry-run --mode mcx --qty-unit lots      # [4] quantity 1 rejected (the mock reads units)

# 1. The probe: read-only calls to Angel (one quote and six margin calculations). No order.
bun run $S/mcx-margin-probe.ts --live --confirm-live

# 2. The canary, DAY session (10:00–16:30 IST). Use the probe's verdict as --qty-unit:
bun run $S/live-canary.ts --mode mcx --underlying CRUDEOILM --qty-unit units --confirm-live

# 3. The canary again, EVENING session. On Fri 4 Dec 2026 (US jobs report, 19:00 IST):
#    run it at 21:30 or later, or on another day. Otherwise 19:30–20:45 or 21:30–22:30 IST
#    (see 7.6; the code refuses inside the blackouts).
bun run $S/live-canary.ts --mode mcx --underlying CRUDEOILM --qty-unit units --confirm-live
```

`--exchange MCX` is accepted as a synonym of `--mode mcx`.

### 7.3 Decision table

| Probe says | Probe exit | What to do |
|---|---|---|
| **VERDICT: UNITS** | 0 | Run the canary with `--qty-unit units`. It then sends quantity 10 (one lot) for its 1-lot order. |
| **VERDICT: LOTS** | 0 | **Stop and tell the lead first.** Every NFO-style assumption ("quantity = lots × lotsize") is wrong for MCX. Then run the canary with `--qty-unit lots` (quantity 1). |
| **INCONCLUSIVE** | 5 | Do **not** use `--qty-unit units`. Run the canary with `--qty-unit lots`. It sends quantity 1, which can never be oversized. If Angel rejects it as "not a multiple of lot size", the answer is units: re-run the canary with `--qty-unit units`. If it rests, the answer is lots. The probe's `overall:` line says why it was inconclusive (CARRYFORWARD not conclusive, a disagreement, or a non-linear margin). |
| REFUSED / error | 2 / 1 | Read the message. Nothing was sent to Angel's order endpoints. |

**What the canary result means** (look at its summary block, 7.5):

| `--qty-unit` | Canary result | Conclusion |
|---|---|---|
| `units` | `ok`; `qty 1 (lot check): rejected …`; the 1-lot order rested (quantity 10) | **Units, confirmed at the order level.** |
| `units` | Refused by `margin preflight` (exit 2), nothing placed | Angel prices quantity 10 as more than one lot, so it reads **lots**. The probe and the canary disagree: stop and tell the lead. |
| `units` | Error "Angel ACCEPTED quantity 1 …" (exit 1); that order was cancelled; the 1-lot order was **not** placed | **Lots.** Stop and tell the lead. |
| `units` | Error "the quantity-1 check was rejected for a reason that is not the lot size …" (exit 1); the 1-lot order was **not** placed | **Unknown.** The rejection (a rate limit, an RMS rule, a blip) proves nothing. Re-run later; if it repeats, tell the lead. |
| `lots` | Rejected "… multiple of lot size" (exit 4) | **Units.** Re-run with `--qty-unit units`. |
| `lots` | `ok` (quantity 1 rested, then was cancelled) | **Lots, confirmed at the order level.** |

### 7.4 What the MCX canary does, step by step

| # | Step | Price / quantity | Closed by |
|---|---|---|---|
| 1 | Guards: `--confirm-live`, `--qty-unit`, window **09:15–22:30 IST Mon–Fri** and outside the **news blackouts** (7.6), static IP, no `BTCANARY…` order already open. With `--qty-unit units`, `--mcx-skip lot` is refused. | — | — |
| 2 | Contract: the nearest MCX future with `exch_seg` **MCX** (never the NCO row that shares the name), skipping one expiring today | CRUDEOILM: lotsize 10, tick ₹1 | — |
| 3 | FULL quote: LTP, plus the band. **No band in the quote → refused.** The quote must be **at most 10 s old**. | — | — |
| 4 | **Margin preflight (interlock 1):** `margin/v1/batch` for the exact order, **INTRADAY and CARRYFORWARD**. More than 45 % of one lot's notional (LTP × ₹10 point value) in either means Angel reads the quantity as lots: **refused, nothing placed.** CARRYFORWARD carries no broker leverage, so a units run (quantity > 1) is refused if the CARRYFORWARD call fails. A lots run (quantity 1) continues with a warning. | — | — |
| 5 | **Quantity-1 check (interlock 2; `units` only):** BUY LIMIT quantity **1**, tag `BTCANARYQ…`. It must be rejected **as a lot-multiple error**: the text says "lot size" (or "lotsize") or "multiple(s) of lots", and does not mention "tick". "Multiple" or "lots" alone ("Multiple sessions not allowed", "Order exceeds max lots", "multiple of tick size") does not count. If Angel accepts it: lots, so stop. If it is rejected for any other reason: it proves nothing, so stop. Either way the run cancels or verifies the order and **never sends the 1-lot order** (exit ≠ 0). | far price, quantity 1 | rejection, or cancel |
| 6 | The 1-lot order: BUY LIMIT, tag `BTCANARYM…`, `INTRADAY`, `DAY` | **Two ticks above the lower circuit** (as far as the band allows; one tick is left for the modify), and at least **2 %** below LTP, else refused. `--mcx-offset-pct N` sets a distance from LTP instead, but never under that floor. | — |
| 7 | Modify, priced from a fresh quote | One tick lower; still ≥ 2 % below the fresh LTP and inside the band, else skipped (the order is cancelled) | — |
| 8 | Cancel, then verify the order book | — | cancel |
| 9 | **SL-L probe:** BUY `STOPLOSS_LIMIT`, `variety: STOPLOSS`, tag `BTCANARYS…` | **Just under the upper circuit:** limit = upper circuit − 1 tick, trigger = limit − max(1 tick, 0.1 % of LTP). The trigger must be ≥ 2 % above LTP. `--mcx-sl-offset-pct N` puts the trigger N % above LTP instead, clamped under the band. | cancel (variety STOPLOSS) |
| 10 | **Tick probe:** BUY LIMIT exactly half a tick off the grid (e.g. 7586.5 on a ₹1 tick), tag `BTCANARYT…` | the far price + ½ tick | rejection, or cancel |
| 11 | **Band probe:** BUY LIMIT about 1 % **below the lower circuit**, tag `BTCANARYB…`. Deliberately below, not above: a BUY above the upper circuit would be a marketable price. | below the band | rejection, or cancel |
| 12 | `getPosition` and `getTradeBook`, read-only (only MCX rows are kept). A non-zero `netqty` on the contract, or a trade of one of our orders, means **FILLED** (exit 3, with square-off instructions). That holds even if the position was the account's own. | — | — |

**Before every order (steps 5, 6, 9, 10 and 11):**
- the window and blackouts are re-checked;
- a fresh quote is taken (at most 10 s old);
- the price is recomputed from it.

If that refuses (stale, too close, a blackout began), the 1-lot order is refused and the run
stops, while a probe order is skipped, not sent.

Every probe order is placed, read back from the order book, and cancelled and verified if it
rests, before the next one is sent. On any error or abort (Ctrl-C, SIGTERM, SIGHUP), the final
check covers **every** order the run sent, each with its own variety. The rules of §1 still apply:
any fill means FILLED and exit 3; an order that cannot be confirmed closed means exit 3.
`--mcx-skip sl,tick,band,positions` leaves out the chosen steps. `lot` can be skipped only with
`--qty-unit lots`, which has no quantity-1 check anyway.

### 7.5 What each captured field settles

The summary block, from a dry run:

```
[canary] MCX CRUDEOILM18DEC26FUT: lotsize 10, point value ₹10, --qty-unit units (qty 10), session day 10:30:00 IST
  margin preflight : ok — CARRYFORWARD: the order's margin ₹8,800 is 11.1% of one lot's notional ₹79,610 — one lot; INTRADAY: …
  1-lot order      : BUY LIMIT 10 @ 7586 (re-priced from a fresh quote), modify → 7585
  qty 1 (lot check): rejected by the broker/exchange: RMS:Rule: Quantity should be multiple of lot size (mock)
  SL-L             : ACCEPTED (trigger pending), cancelled
  off-tick price   : rejected at placeOrder AB1007: Invalid Price (mock: not a multiple of the tick)
  below the band   : rejected by the broker/exchange: RMS:Rule: Price outside the daily price range (DPR) (mock)
  order book row   : symbolname=CRUDEOILM exchange=MCX quantity=10 lotsize=10 (as_sent)
  getPosition      : no open MCX position for CRUDEOILM18DEC26FUT (nothing filled), so getPosition netqty units cannot be read from a ₹0 canary; …
```

| Fixture field | Settles | Needed by |
|---|---|---|
| probe `verdict.qtyUnit` and `results[]` | `quantity` units or lots; whether intraday margin equals carry-forward; the real ₹ per lot | M3 (quantity), the morning capital check |
| `mcx.marginPreflight` | The margin of the exact 1-lot order, INTRADAY and CARRYFORWARD (whether Angel gives MCX intraday leverage) | M6 (margin cache for MCX) |
| `mcx.checks.lotMultiple` | Whether a non-multiple quantity is rejected, and the exact rejection text | M3, M6 (classify the rejection) |
| `mcx.orderBookRow`, `mcx.quantityEcho` | `symbolname`, `exchange`, and whether the order book shows `quantity` as sent (`as_sent`), in lots (`book_in_lots`) or multiplied (`sent_read_as_lots`) | M6 (reconciler, broker views) |
| `observed.ordertagEchoed`, `orderUpdates[]` | `ordertag` echo on MCX; the order-update message shape for MCX | M6, M7 (R1 adopt-first; fills) |
| `mcx.checks.stopLossLimit` | Whether Angel accepts an MCX `STOPLOSS_LIMIT` (`trigger pending`), and the cancel with `variety: STOPLOSS` | M6 (the broker stop) |
| `mcx.checks.offTick` | The tick-rejection code and text (REST `status:false`, or an exchange rejection) | M6 (classify the rejection) |
| `mcx.checks.outOfBand` | The band (DPR) rejection code and text | M6 (classify the rejection) |
| `mcx.positionRows`, `mcx.tradeRows`, `mcx.netqtyNote` | `getPosition` / trade-book `netqty` units. **Only a filled position shows this.** A ₹0 run leaves it open; the first real 1-lot fill (research 02 C10) settles it. | M6 (positions) |
| `session` (`day` / `evening`, IST time) | That orders behave the same in the evening session (not AMO) | M7 (evening wiring) |

### 7.6 Safety notes

- **Use CRUDEOILM: the bullion tender trap.** GOLD, GOLDM, SILVER and the other bullion contracts
  are physically settled.
  - Angel blocks them for trading before the tender period and blocks fresh positions from the
    tender day.
  - Angel liquidates longs on the first tender day.
  - As of 3 Dec 2026, the GOLD, GOLDM and SILVER near months expire on 4 Dec 2026, inside that
    window.

  CRUDEOILM is cash-settled, liquid, and its `lotsize` of 10 tells units from lots (GOLD's
  `lotsize` of 1 cannot). The canary **refuses bullion** unless you pass `--allow-bullion`. The
  probe allows it, because it places no order, but warns.
- **Window: 09:15–22:30 IST, Monday to Friday.** Angel squares MCX intraday positions off at
  23:40, or at **23:10 on MCX option-expiry ("devolvement") days**. The next devolvement day is
  **Wed 16 Dec 2026** (CRUDEOIL and CRUDEOILM options). In US summer time these become 23:15 and
  22:45. The devolvement-day time is itself unconfirmed: it could be 22:55 (7.9). The 22:30 end
  keeps the canary clear of every reading. MCX holidays are not modelled: on one, Angel rejects
  the order (exit 4).
- **News blackouts, enforced in code** (research `../research/2026-11-28-algo/09-mcx.md` §9.3).
  No MCX canary order is placed inside these windows (IST, US winter time; an hour earlier in US
  summer time, from Sun 14 Mar 2027):
  - **18:45–19:30 every weekday:** US data releases (08:30 New York). The US jobs report (NFP)
    is on the first Friday of the month, including **Fri 4 Dec 2026**.
  - **20:45–21:30 on Wednesdays:** the EIA crude-inventory report (10:30 New York).

  Crude can move several percent in a minute then. A run that reaches a blackout mid-way stops
  before its next order.
- **The evening run:** 19:30–20:45 IST, or 21:30–22:30 IST. **On Fri 4 Dec 2026 (NFP), run it at
  21:30 or later, or on another day.**
- **The interlocks are not optional.** The margin preflight (INTRADAY and CARRYFORWARD) and the
  quantity-1 check are what stop a units/lots mix-up from sending a 10× order. Neither can be
  skipped with `--qty-unit units`. The quantity-1 check lets the run continue only on a
  lot-multiple rejection; anything else stops it.
- **Far prices.** Every order is at least 2 % from LTP, and by default at the edge of the daily
  band. A rejection at the band is harmless and is captured.
- **INTRADAY only.** Carry-forward stays disabled. The canary refuses `--product DELIVERY` in MCX
  mode. If something fills, square it off at once in the Angel app (exit 3 prints how).
- **The probe is read-only by construction.**
  - Its REST wrapper is an allow-list: the quote and `margin/v1/batch`, nothing else.
  - A dry run may only talk to a loopback address.
  - `--live` needs `--confirm-live` as well, and the registered static IP.
- **Tag letters.** All MCX tags start with `BTCANARY`, so the one-at-a-time preflight (§1) sees
  them all:
  - `M`: the 1-lot order;
  - `Q`: the quantity-1 check;
  - `S`: the SL-L;
  - `T`: the off-tick order;
  - `B`: the below-band order.

### 7.7 Flags and exit codes

| Flag (canary, `--mode mcx`) | Default | Effect |
|---|---|---|
| `--qty-unit units\|lots` | **required** | The probe's verdict. `units` → quantity = `lotsize`; `lots` → quantity 1. |
| `--underlying CRUDEOILM` | `CRUDEOILM` | The MCX root (`exch_seg` MCX). |
| `--mcx-offset-pct N` | band floor + 2 ticks | Far LIMIT distance below LTP, 2–10 (never under the band floor). |
| `--mcx-sl-offset-pct N` | upper circuit − 1 tick | SL-L trigger distance above LTP, 2–10 (clamped under the band). |
| `--mcx-skip sl,tick,band,positions` | none | Leave out probe steps. `lot` only with `--qty-unit lots`. |
| `--allow-bullion` | off | Allow GOLD* / SILVER* (see 7.6). |
| `--point-value N` | from the built-in table | ₹ per ₹1 move per lot, for a root not in `MCX_POINT_VALUE` (`src/canary/mcx.ts`). |
| `--min-days-to-expiry 1` | `1` | Skip contracts expiring within N days. |
| `--mock-unit units\|lots` | `units` | Dry run only: how the mock reads quantity. |

| Flag (probe) | Default | Effect |
|---|---|---|
| `--live --confirm-live` | off (dry run) | Call Angel (read-only). Both flags, or neither. |
| `--underlying CRUDEOILM` | `CRUDEOILM` | The MCX root. |
| `--qtys 10,1,20` | `lotsize,1,2×lotsize` | Quantities to price. |
| `--products INTRADAY,CARRYFORWARD` | both | Products to price. |
| `--point-value N` | from the table | As above. |
| `--mint-session` | off | Mint a session when there is none today. Not while the core trades. |
| `--simulate units\|lots`, `--nonmultiple reject\|prorata\|roundup` | `units`, `reject` | Dry run only: how the mock behaves. |
| `--out ./data/canary` | `./data/canary` (`./data/canary/dry-run` for a dry run) | Fixture root. |

Probe exit codes: **0** a verdict (units or lots) · **1** error · **2** refused (nothing sent) ·
**5** inconclusive. Canary exit codes are those of §3, with two MCX differences:
- **Exit 2 may follow an order that was already sent.** For example, the quantity-1 check went out
  and was closed, and then the re-price before the 1-lot order refused. That order was closed and
  verified.
- **Exit 1 is how the quantity-1 interlock stops the run.**

### 7.8 Pin the fixtures

```bash
# The canary (one per session):
cp data/canary/<day>/canary-mcx-day-<hhmmss>.json     tests/fixtures/canary/live-mcx-day-<day>.json
cp data/canary/<day>/canary-mcx-evening-<hhmmss>.json tests/fixtures/canary/live-mcx-evening-<day>.json
bun test tests/unit/canary.fixtures.test.ts
# The probe: NOT into tests/fixtures/canary/ (that suite reads every file there as a canary capture).
mkdir -p tests/fixtures/mcx && cp data/canary/<day>/mcx-margin-probe-<hhmmss>.json tests/fixtures/mcx/margin-probe-<day>.json
```

Both files are redacted: session tokens, API key, client code, MPIN and TOTP secret are replaced
with `***`. Still, look through them before committing: `positionRows` holds whatever MCX
positions the account had that day.

### 7.9 Still open: what the canary cannot test

**Angel's MCX intraday square-off time on an option-devolvement day.**

- **The conflict:** Angel's risk-policy page (research 02 [M21]) disagrees with itself.
  - Its live row says "45 minutes before the close on MCX option-expiry days": **23:10 IST** in US
    winter time (close 23:55).
  - An older row, commented out in the page's HTML, could be read as **22:55 IST**.
- **Why the canary cannot settle it:**
  - The canary holds no position, so there is nothing for Angel to square off.
  - Its window ends at 22:30.
- **Why it matters:**
  - BasTrade's MCX end-of-day exit must run before Angel's square-off.
  - No fresh intraday orders are accepted after it.
- **Until it is confirmed:** plan for the earlier reading, **22:55**.

Settle it two ways:

1. **Ask Angel support** (add it to the open questions in research 02 §12): "On an MCX option
   devolvement day, at what time are MCX intraday positions squared off: 23:10 (45 minutes before
   the 23:55 close) or 22:55? Does the time apply to all MCX intraday positions, or only to the
   contract whose options expire?"
2. **Observe it on the next devolvement day, Wed 16 Dec 2026** (CRUDEOIL and CRUDEOILM options).
   Only if an MCX intraday position is open that evening anyway (do not open one for this):
   - record the IST time at which Angel's square-off order appears in the order book;
   - note any SMS or app notice Angel sends.

   Write the answer, its source and the date into research 02 §4.1, and tell the lead.
