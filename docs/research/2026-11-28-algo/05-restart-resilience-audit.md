# 05 — Restart and crash resilience audit (Batch D)

**Date:** 28 Nov 2026 · **Code audited:** `feat/v2` at `b133107` (main + backtest + dashboard) · **Live system inspected:** read-only, the same day · **Scope:** a single Azure VM. Prince chose not to run a standby VM.

This is an audit plus a design proposal. Nothing was changed on the VM. No code was changed. All file and line references below point into `/home/prince/BasTrade/.worktrees/v2`. For `src/bootstrap.ts`, `src/config.ts`, `src/broker/orderPoller.ts`, `src/broker/routing.ts`, `src/broker/instrumentMaster.ts` and `src/server/session.ts`, the line numbers are each file's own line numbers.

**Where production stands right now.** The core has run since 14 Nov 06:33 UTC with zero restarts. Its DB holds no Angel session, no symbols and no positions, and `global_paper_mode = 1`. The last audit row is from 14 Jun. So none of the risks below has cost real money yet. They are latent, and every one of them activates the day a symbol is promoted to Live.

---

## 1. Executive summary

1. **Critical: a fill that lands while we are not listening is never acted on.** This covers restarts, an order-update WebSocket gap, and a fill that arrives before the REST response. The position stays `pending` in the DB, with **no stop-loss and no target at the broker, indefinitely**. The reconciler sees the entry as `complete` and deliberately does nothing. The default push feed has no replay. Nothing re-arms protection anywhere in the code.
2. **Critical: an ambiguous entry placement creates a position the system never learns about.** This happens when the REST call times out or the connection resets after Angel has accepted the order, or when the process dies between the broker accepting the order and our `pending` insert. The reconciler only walks DB rows, never the broker's position book, so it cannot see the position. The REST client has no timeout at all.
3. **Critical: a crash between the entry fill and the protective-order commit leaves the position naked, or doubly protected if we later re-arm blindly.** Our order ids are not written ahead and orders carry no client tag, so the orders we placed cannot be found again after a restart.
4. **Critical: the reconciler can close a DB position while the broker still holds it.** The code comment says it checks the broker's net position. The code does not. CNC positions are guaranteed to hit this: their SL and target are DAY orders that expire overnight, so the next morning the row is closed as `manual` while the shares sit in holdings with no protection.
5. **Critical: a missed or interrupted stop-loss or target exit leaves the opposite protective order working.** On MIS that order is a naked short waiting to happen, and once shorts land it can equally be a naked long. The DB row stays `open` forever, and the stop-loss lockout and the P&L are never applied.
6. **High: there is no live end-of-day square-off.** Live MIS relies entirely on Angel's RMS auto square-off, which is later and charged. Those exits are booked with P&L = NULL, so the daily-loss halt and the reports are wrong. The paper square-off runs only on the 5-minute reconciler tick, and has no catch-up after midnight.
7. **High: any core downtime loses alerts, and so does any slow broker call.** When the core is down, Caddy returns 502 at once. On boot the core downloads or parses the scrip master and runs a network reconcile before it starts listening. The webhook replies only after the Angel round trip, and TradingView cancels requests after 3 s. The idempotency key is consumed before processing, so even a resend after a mid-process crash is skipped as a duplicate.
8. **High: the Angel session is never minted automatically and never checked for "today".** Expiry is not detected, and the WebSocket clients keep using whatever tokens they were built with. One forgotten morning click, or one overnight restart, silently costs a whole day of alerts.
9. **High: silent failure is already happening in production.** The periodic reconciler has logged `Failed to parse JSON` every 5 minutes for 14 days. Nobody was told. There is no alerting of any kind, and `/health` always returns `ok`.
10. **High: single points of failure on the box itself.**
    - Caddy runs with `Restart=no`. It is shared with two other sites, and a reload has already failed once (26 Aug).
    - There are no DB backups.
    - The root disk is 94 % full.
    - A kernel reboot is pending.
    - Unattended upgrades fire at 12:05 IST, in the middle of the session.
    - The core runs straight out of the dev checkout (`/home/prince/BasTrade`) on a shared box with many agent sessions.
11. **High: concurrency gaps let duplicate entries and cap bypasses through without any crash.**
    - Concurrent bar-close alerts can pass the one-per-symbol, max-open and capital gates at the same moment, because the `pending` row is written after the broker call and pending capital is not counted.
    - Flipping global paper mode with a live position open routes that position's stop-loss to the paper broker.
12. **The fix is one idea applied everywhere: write ahead, then converge.** Persist every alert, and every order intent with a client tag, before acting on it. Then let a single supervisor converge the DB with the broker at boot, on every reconnect and every 15–30 s. Add a session/feed manager, a square-off watchdog, Telegram plus a dead-man's-switch heartbeat, WAL plus offsite backups, and release-directory deploys with a market-hours guard. The build order is in §5. **No symbol should go Live until batches R1–R3 are done and the drills in §6 pass.**

---

## 2. Findings table (ranked)

| ID | Sev | Finding | Harm classes (1–9 from the brief) | Triggers (a–f) |
|---|---|---|---|---|
| R01 | Critical | Fills during downtime or a WebSocket gap are never processed; the reconciler ignores a `complete` entry | 3, 4, 6 | a b c d f |
| R02 | Critical | A fill that arrives before the `pending` row exists is dropped forever (one-shot terminal guard) | 3, 4 | d (latency), none needed |
| R03 | Critical | Ambiguous entry placement (timeout, reset, crash) → an untracked live position | 2, 3, 4 | a b d f |
| R04 | Critical | A crash between the entry fill and the protective commit → naked, or a later double SL | 2, 3, 4 | a b f |
| R05 | Critical | The reconciler closes rows without checking the broker's net position; CNC overnight always ghost-closes | 3, 4, 6 | c, next day |
| R06 | Critical | A missed or interrupted protective exit leaves the sibling working → naked short (MIS); the row stays open | 2, 3, 4, 6 | a b c d f |
| R07 | High | No live MIS square-off; RMS fallback books P&L NULL; no catch-up | 5, 6 | a b c f |
| R08 | High | Alerts are lost during downtime, a slow boot or a slow broker call; the idempotency key is burned before processing | 1 | a b c d |
| R09 | High | The session is not auto-minted, not checked for "today", and not re-minted on expiry; WebSocket clients keep stale tokens | 1, 7, 9 | b c e |
| R10 | High | No alerting; `/health` is shallow; the reconciler has been failing silently for 14 days in production | 9 | all |
| R11 | High | Caddy has `Restart=no` and a shared config; when it is down every alert is lost | 1, 9 | a c |
| R12 | High | Concurrent alerts race past the per-symbol, max-open and capital gates | 2, 6 | none needed |
| R13 | High | A global paper-mode flip re-routes a live position's protective or flatten orders to paper | 3 | operator action |
| R14 | High | No backups; rollback journal; `busy_timeout=0`; root disk 94 % full | 8 | c, disk |
| R15 | High | The core runs from the dev checkout; any edit goes live on the next restart; no release pinning | 8, crash loop | b |
| R16 | High | SIGTERM calls `process.exit(0)` at once, with no drain, at exactly the awkward points | 2, 3, 4 | b |
| R17 | Medium | LTP feed: fixed 1 s reconnect, no backoff, no detection of auth failure or a half-open socket, subscriptions frozen | 1, 7, 9 | d e |
| R18 | Medium | Order-update WebSocket: no catch-up on reconnect; marks an order terminal before it is handled; field names unverified | 3, 7 | d e |
| R19 | Medium | Scrip master is loaded once at boot and never refreshed (live copy is 14 days old); boot crash-loops if the CDN is down | 1, 7 | b c d |
| R20 | Medium | Reconciler repairs book P&L NULL → the halt can be bypassed; SL lockout lost; CNC capital crosses day boundaries | 6 | a f |
| R21 | Medium | systemd: the start limit never trips (silent crash loop), no `OnFailure`, no watchdog, no OOM protection on a busy shared box | 7, 9 | a |
| R22 | Medium | Host maintenance: a reboot is pending, apt upgrades run at 12:05 IST, needrestart, Azure platform events | 1, 5 | c |
| R23 | Medium | The morning ritual depends on the dashboard, which runs from a worktree; no session means every alert is skipped | 1 | b |
| R24 | Low | Day keys use the UTC date; correct only from 05:30 to 24:00 IST | 6 | a, replay |
| R25 | Low | Paper square-off books as `stop_loss` (+ lockout) rather than `eod` | 6 | none |
| R26 | Low | No `unhandledRejection` hook; the reconciler stamps `closed_at` with the wall clock, not the injected clock | 9 | a |
| R27 | Low | Webhook is not IP-allowlisted, has no body-size cap, and echoes broker error text | 1, security | none |
| R28 | Low | Single DNS name and TLS issuer; Caddy auto-renew depends on Caddy being up | 1 | c |

---

## 3. Detailed findings

### R01 — Critical — Fills during downtime or a feed gap are never processed

**Scenario.**
1. 10:02:00: an alert arrives and the MARKET BUY is placed. The row is `pending`.
2. 10:02:00.4: a deploy restarts the core. Or the order-update WebSocket drops for 20 s, or Azure blips the network.
3. 10:02:00.6: the entry fills at the exchange.
4. The core comes back. Angel's push feed does not replay old updates, so nobody calls `handleOrderUpdate` for this fill.
5. The boot reconciler and the 5-minute reconciler both see the entry as `complete` and return without doing anything.
6. Result: a filled position with no stop-loss and no target at the broker, displayed as "pending" on the dashboard, forever. On MIS, Angel's 15:20 RMS square-off is the only exit.

**Evidence.**
- `src/execution/reconciler.ts:197`: `if (o && o.status === "complete") return;`, commented as "race: the fill update has been/is being handled".
- `src/broker/orderUpdates.ts:18-21`: "the SmartAPI server side is responsible for replaying any updates missed during the gap". No such guarantee is documented by Angel.
- `src/index.ts:95-104`: the push client is the default. The production `.env` does not set `ANGEL_USE_ORDER_POLLER`, so the poller, whose empty `emitted` map would replay terminal orders on its first poll (`src/broker/orderPoller.ts:84-106`), is not running.
- Nothing anywhere calls `placeStopLoss` outside `OrderManager.onEntryFilled` (`src/execution/orderManager.ts:194`).

**Current mitigation.** None. The reconciler explicitly treats this case as someone else's job.

**Fix.**
- The supervisor (§4.3) treats "DB `pending` + broker entry `complete`" as a fill. It runs the same idempotent fill handler using the order book's `averageprice`.
- It runs at boot before alerts are processed, on every order-update reconnect, and every 15–30 s during market hours.
- Keep a low-rate order-book poll on as a backstop alongside the push feed.

### R02 — Critical — A fill that arrives before the `pending` row exists is dropped forever

**Scenario.**
1. `placeEntry` awaits the placeOrder REST response (`src/execution/orderManager.ts:91-96`), then inserts the `pending` row (`:104-115`).
2. A MARKET order can fill, and the fill can be pushed over the order-update WebSocket, before the REST body has been read. Angel latency spikes make this likely.
3. `handleOrderUpdate` finds no row for that order id and no-ops (`:130-163`).
4. `WSOrderUpdates` has already added the id to its terminal set (`src/broker/orderUpdates.ts:240-241`), so the update is never delivered again.
5. The row is then inserted as `pending`, and R01 takes over: a naked position.

**Current mitigation.** None. The same one-shot behaviour exists in the poller (`src/broker/orderPoller.ts:104`).

**Fix.**
- Write the order intent row before the REST call, and carry a client `ordertag` (§4.2).
- Unmatched terminal updates go into a short-lived "unmatched" buffer and are retried for about 10 s, matched by ordertag or by the order id once the REST call returns.
- The terminal guard marks an id only after the handler has succeeded.
- The supervisor (R01) is the backstop.

### R03 — Critical — Ambiguous entry placement creates an untracked live position

**Scenario A (network).**
1. placeOrder reaches Angel and is accepted.
2. The TLS connection resets, or the response stalls, during a network drop.
3. `fetch` throws or hangs. `SmartApiRest.post` has no timeout (`src/broker/smartApiRest.ts:70-74`).
4. `placeEntry` throws, the webhook returns 500 (`src/server/webhook.ts:321-329`), and no row is written.
5. The order fills. `handleOrderUpdate` has no row, so it no-ops.
6. The reconciler only selects DB rows (`src/execution/reconciler.ts:95-99`). It never calls `listOpenPositions` (its comment at `:75-77` admits this).
7. Result: a live position nobody knows about, with no SL and no target, and it does not count against any cap.

**Scenario B (crash).** SIGTERM or SIGKILL arrives between Angel accepting the order and `insertPending`, with the same outcome. `src/index.ts:130-135` calls `process.exit(0)` with no drain (R16).

**Scenario C (hang).** A hung fetch blocks that webhook forever. TradingView has already given up at 3 s, so nobody notices.

**Current mitigation.** None.

**Fix.**
- Write-ahead order intents carrying a deterministic `ordertag` (§4.2). This is the tag-and-look-up pattern from OpenAlgo's Angel adapter, assessed in §4.2.1.
- A hard REST timeout of 2–3 s.
- On timeout or reset, mark the order `unknown` and resolve it by searching the order book for the ordertag before doing anything else. **Never blind-retry placeOrder.**
- The supervisor also diffs the broker's net positions against the DB and raises an **orphan** alert for any position the DB does not know.

### R04 — Critical — A crash between the entry fill and the protective commit

**Scenario.** On a fill, `onEntryFilled` does three things in order:
1. Places the SL (`src/execution/orderManager.ts:194`).
2. Places the target (`:211`).
3. Commits SL and target ids, prices and status `open` in one transaction (`:234-258`).

Crash cases:
- **Crash before step 1.** Naked (R01).
- **Crash after step 1, before step 3.** The SL is live at the broker, but its id exists only in memory. On restart the row is still `pending`. If we "fix" R01 by re-running the handler blindly, a **second SL** is placed. On MIS, if both trigger, the second SELL opens a short.
- **Crash after step 2, before step 3.** Two working orders exist that the DB does not know.

**Current mitigation.** C1/C2 make the success path atomic in the DB. There is no restart path.

**Fix.**
- Each protective order is written as an intent (with role `sl` or `target` and an ordertag derived from the position id) before it is sent.
- The fill handler is idempotent. It first adopts any working protective order whose ordertag matches, and only then places what is missing.
- The supervisor rule "open or pending-filled with no working SL" re-arms using the same adopt-first path.

### R05 — Critical — The reconciler closes rows the broker still holds; CNC overnight always ghost-closes

**Scenario A (CNC).**
1. Day 1: a CNC entry fills, and the SL and target are placed with `duration: "DAY"` (`src/broker/angel.ts:121, 167, 194`).
2. At the close of Day 1, both expire.
3. Day 2, 09:00: Angel's day-scoped order book no longer contains any of the row's ids, so the `stillLive` check is false (`src/execution/reconciler.ts:139-144`).
4. The row is closed `manual` with P&L NULL, and its capital is released (`:146-161`).
5. Result: the DB says flat, the broker holds the shares with **no stop**, and the symbol can be re-entered, doubling the position.

**Scenario B (MIS).** Angel rejects or cancels the SL, for example on a circuit limit or an RMS action, and also the target. The broker still holds the long. The reconciler closes the DB row anyway. Both the dashboard and the caps now believe the position is gone.

**Evidence.**
- The header comment says rows are closed only if "the broker no longer holds a position for the symbol" (`:128-131`). The code never fetches positions: `listOpenPositions` is unused (`:75-78`).
- Holdings (CNC after T+1) are not in `getPosition` at all. There is no holdings call anywhere.

**Fix.**
- The supervisor (§4.3) closes a row only after confirming the broker is flat for that symbol and product, from positions plus holdings. It books P&L from the trade book.
- If the broker is not flat, it re-arms protection instead.
- For CNC overnight, re-arm at the open or use Angel GTT. This is an open question in §7.

### R06 — Critical — A missed or interrupted protective exit leaves the sibling working

**Scenario.**
1. The SL fills while the core is down, or during a feed gap, or the core crashes between cancelling the sibling (`src/execution/orderManager.ts:293-299`) and the DB close (`:306-347`).
2. On restart, the target LIMIT SELL is still working, so `stillLive` is true and the reconciler leaves the row `open` forever (`src/execution/reconciler.ts:139-144`).
3. If the price later rallies to the target, the SELL executes against no position. In MIS, Angel lets that **open a fresh short**.
4. Meanwhile the row blocks re-entry (`position_exists`). The SL lockout is never written (`:344-346`), the realised loss is never booked, and the max-loss halt is never evaluated.

**Variant.** The sibling cancel succeeds, then the crash happens before the DB close. The reconciler then closes the row as `manual` with P&L NULL. The **stop-loss lockout is lost**, which breaks a locked rule, and the symbol can re-enter the same day.

**Fix.**
- The supervisor rule "a protective order is `complete`" means: book the exit at that order's average price, cancel the other protective order, write the lockout if it was the SL, and update P&L and the halt.
- Any working SELL (or BUY, once shorts land) for a symbol where the broker is flat is an **orphan order**: cancel it and alert.

### R07 — High — No live MIS square-off; RMS fallback books P&L NULL; no catch-up

**Scenario.** A live MIS long is open at 15:15. Nothing in the core acts on it:
- `index.ts` drives only `paper.runEodSquareOff` (`src/index.ts:119-123`).
- Angel's RMS squares it off at around 15:20+, with a per-order auto square-off charge.
- Whether Angel cancels our working SL and target first must be verified. If it does not, those legs can still trigger after the square-off (see R06).
- The reconciler then closes the row `eod` with P&L NULL (`src/execution/reconciler.ts:146-161`).

**Paper.**
- The square-off fires only on the 5-minute reconciler tick, so it can run up to 5 minutes late (`src/broker/paper.ts:306-327`).
- It skips symbols with no fresh LTP.
- After 00:00 IST it no-ops until 15:15 the next day, so a process that was down from 15:10 to the next morning carries a paper MIS position overnight.

**Fix.** §4.5: a dedicated square-off watchdog for live MIS, built on the order-type policy seam from Batch B, idempotent per date, with catch-up on boot.

### R08 — High — Alerts lost during downtime, a slow boot or a slow broker call

**Scenario.**
- **During a restart.** TradingView POSTs during a restart (`RestartSec=3` plus boot). Caddy's `reverse_proxy` has no retry window, so it answers 502 immediately. The alert is gone.
- **During boot.** The boot sequence (`src/index.ts:29-110`) does the following before `Bun.serve` binds :8080:
  1. Loads the scrip master: parses a 39 MB JSON, or downloads it with no timeout.
  2. Runs `await wired.reconcileOnce()`: a network call with no timeout.

  On 14 Nov the gap from start to listening was 5 s. If Angel hangs, the gap has no upper bound.
- **On a slow broker call.** The webhook responds only after the Angel placeOrder round trip (`src/server/webhook.ts:321-342`). TradingView cancels after **3 s** ([TradingView: About webhooks](https://www.tradingview.com/support/solutions/43000529348-about-webhooks)).
- **On a crash mid-process.** The idempotency key is inserted before anything else (`src/server/webhook.ts:219-225`), even before the session gate (`:231`). A crash after the key insert means any resend is skipped as `duplicate`.
- Third-party sources claim TradingView resends on a 5xx (except 504) up to 3 times, 5 s apart ([PickMyTrade](https://blog.pickmytrade.trade/why-your-tradingview-webhook-timeout-the-3-second-limit/)). This is **not in TradingView's official docs** and must be treated as unreliable.

**Fix.** §4.1 durable intake:
1. Check the secret and the source IP.
2. Write the alert to the inbox and commit.
3. Return 200 in under 5 ms.
4. Process it asynchronously.
5. Replay unprocessed rows on boot, subject to a staleness rule.

Also: listen first on boot; give Caddy a short `lb_try_duration`; restrict deploys to off-market hours.

### R09 — High — Session not auto-minted, not checked for "today", not re-minted on expiry

**Scenario A.** No one presses Generate Session before 09:15. Every alert is skipped as `no_session` (`src/server/webhook.ts:231-236`). The `index.ts` comment says minting "require[s] interactive TOTP input" (`src/index.ts:9-14`). It does not: the route derives the TOTP from `ANGEL_TOTP_SECRET` on its own (`src/bootstrap.ts` → `totp(cfg.angel.totpSecret)`).

**Scenario B.** Yesterday's session row is still present, because `angelSessionRepo.get` has no date check (`src/store/repositories.ts:943-956`). The session gate passes, the LTP feed is dead (expired token), and alerts are skipped as `outside_price_band`, which is a misleading reason. Any order call fails with an auth error and a 500.

**Scenario C.** A mid-day restart after a token expiry or a re-login. `index.ts:72-104` connects both WebSockets with whatever tokens are in the DB. A second Generate Session builds a **new** `LtpFeed` without closing the old one (`src/bootstrap.ts:177-195`). The old one keeps reconnecting with dead tokens every second (R17).

**Evidence of no expiry handling.** `SmartApiRest` surfaces the `errorcode` (`src/broker/smartApiRest.ts:38-46`), but nothing branches on session-expiry codes such as AG8001.

**Fix.** §4.4 SessionManager:
- Auto-mint at 08:45 IST.
- Treat a session as valid only if it was minted today (IST).
- Single-flight re-mint on any auth error code.
- Hot-swap tokens into both WebSocket clients.
- Send an alert if there is no session by 09:10.

### R10 — High — Silent failure: no alerting, shallow `/health`, and failures already being missed

**Live evidence.**
- `journalctl -u bastrade` shows `reconciler_loop_error … "Failed to parse JSON"` **every 5 minutes since 14 Nov**.
- The boot reconciler failed on 14 Nov and on 12 Sep with `null is not an object (evaluating 'envelope.status')`.
- Nobody was notified.

**Code.**
- `/health` returns `{ok:true}` unconditionally (`src/server/webhook.ts:399-401`).
- Errors go only to `audit_log`, stdout and an in-memory counter (`src/observability/metrics.ts`).
- Batch A already folds in the "skip cleanly with no session" fix (wave-1 plan, Batch A last bullet), but that only quietens the noise. It does not create a channel to tell anyone.

**Fix.** §4.6: a Telegram notifier, an alert catalogue, separate liveness and readiness probes, an on-VM watchdog, and an off-VM dead-man's switch.

### R11 — High — Caddy has `Restart=no` and a shared config

**Evidence.**
- `systemctl show caddy -p Restart` → `Restart=no`. This is the packaged unit with no override.
- `/etc/caddy/Caddyfile` imports `link-stack.caddy` and `brain.caddy`, which belong to other projects.
- The journal shows `Reload failed for caddy.service` on 26 Aug. A failed reload keeps the old config, which is safe. A failed restart takes everything down.

**Scenario.** Caddy crashes, or is OOM-killed on this busy box. TradingView gets connection-refused until a human notices. There is no alert (R10).

**Fix.**
- Add a systemd drop-in with `Restart=always`.
- Run `caddy validate` before every reload.
- Add an external probe of the public `/health`.
- Long-term, consider giving BasTrade its own site file and owner.

### R12 — High — Concurrent alerts race past the gates

**Scenario.** At a 15-minute bar close, TradingView fires alerts for several symbols at once, and it can also fire two alerts with different barTimes for the same symbol.
- Each webhook calls `decide()` against `positionsRepo.getActive` (`src/server/webhook.ts:302-304`), then awaits the broker, then inserts the `pending` row (`src/execution/orderManager.ts:91-115`).
- During that 100–500 ms await, a second alert for the **same symbol** passes `position_exists` (`src/engine/decide.ts:82-83`), which produces a duplicate entry.
- N alerts all pass `maxOpenPositions` (`:87`).
- Capital is checked against `deployedCapital`, which only increases on a **fill** (`src/execution/orderManager.ts:248-256`; `src/engine/decide.ts:106-110`), so pending entries consume no capital and the cap can be exceeded.

**Fix.** In the intake worker, make "decide + reserve" one synchronous step:
1. In a single DB transaction, insert the `pending` position and the entry intent, and reserve the notional capital as qty × LTP.
2. Only then make the broker call, outside the transaction and in parallel across symbols.

The reservation is released or adjusted when the fill or reject arrives.

### R13 — High — A global paper-mode flip re-routes a live position's protective orders

**Scenario.**
1. A live MIS entry is `pending`.
2. The operator turns global paper mode ON. There is no active-position guard (`src/server/dashboard.ts:115-122`); the per-symbol toggle has one (`:252-263`).
3. The entry fills. `RoutingBroker.placeStopLoss` and `placeTarget` re-resolve the lane at call time (`src/broker/routing.ts:85-87, 111-127`), so the SL and target go to the **paper** broker.
4. The live position is unprotected. The same applies to a flatten (`:107`) and to any future square-off.

**Fix.**
- Every order for an existing position routes by that position's persisted `mode`, never by the current settings.
- Refuse the global flip while any live position is active, or require an explicit confirmation.

### R14 — High — No backups, rollback journal, `busy_timeout=0`, disk 94 % full

**Live PRAGMAs** on `/home/prince/BasTrade/data/bastrade.db`, read with a read-only connection:
- `journal_mode=delete`
- `synchronous=2` (FULL)
- `busy_timeout=0`
- `integrity_check=ok`
- 21 pages (86 KB)

`openDb` sets no PRAGMAs (`src/store/db.ts:91-97`).

**Risks.**
1. **No copy exists anywhere.** Disk loss or corruption, a mistaken `rm`, or an agent overwriting `data/` loses every position, lockout and P&L record.
2. In rollback-journal mode, any reader holding a shared lock blocks the writer. Examples are a naive `sqlite3 .backup`, a dashboard read or a debugging session. With `busy_timeout=0`, the core's write then fails immediately with `SQLITE_BUSY`, and the webhook or fill handler throws.
3. Each hot-path `audit_log` insert is its own autocommit with several fsyncs: 3–5 per webhook today.
4. `/` is at 94 % (928 G of 991 G), shared with unrelated workloads, and journald uses 3.6 G. When the disk fills, `SQLITE_FULL` stops all trading writes.

**Fix.** §4.7: WAL, `synchronous=FULL`, `busy_timeout`, one transaction per webhook, on-change and nightly `VACUUM INTO` with integrity check and an offsite copy to Azure Blob (`az`, `azcopy` and `rclone` are already installed), restore drills, and disk alerts.

### R15 — High — The core runs from the dev checkout

**Evidence.** The live `bastrade.service` has `WorkingDirectory=/home/prince/BasTrade` and `ExecStart=bun run start` → `bun run src/index.ts`. That directory is the main git checkout, currently on `main` with untracked docs. The box has many interactive agent sessions (`uptime` shows 245 users) and several cron jobs from other projects.

**Scenario.**
1. Someone edits `src/` or switches branch in the main checkout.
2. The core crashes, or someone restarts it.
3. The half-edited code goes live in the middle of the session. If it does not compile, it crash-loops silently (R21).

**Related.** The dashboard runs from `.worktrees/tanstack-control-plane/web`; removing or pruning that worktree breaks the dashboard (R23).

**Fix.** §4.9: immutable release directories plus a `current` symlink, a deploy script with tests, a health gate, a market-hours guard, and one-step rollback.

### R16 — High — SIGTERM exits at once, with no drain

**Evidence.** `src/index.ts:130-137`: `shutdown()` stops the poller, the order-update client and the reconciler loop, then calls `process.exit(0)` synchronously. In-flight `placeEntry`, `onEntryFilled` and `onProtectiveFilled` awaits are killed mid-flight, which is exactly R03, R04 and R06. The LTP feed is not tracked, so it is not closed. On 14 Nov, systemd's stop completed in under 1 s, although `TimeoutStopSec` allows 90 s.

**Fix.** §4.8 graceful shutdown:
1. Stop accepting new alerts. Caddy holds the request (§4.9), and the inbox makes this safe.
2. Wait for in-flight critical sections, tracked by a counter, for up to 20 s.
3. Close the feeds, checkpoint the WAL, close the DB, then exit.

### R17 — Medium — LTP feed: no backoff, no auth or half-open detection, frozen subscriptions

**Evidence.** In `src/broker/feed.ts`:
- Reconnect is a fixed 1 s (`:25`, `:243-253`) with no exponential backoff, jitter or cap.
- An auth failure (an expired token) reconnects every second forever, hammering Angel from our registered IP.
- There is no pong or idle watchdog; `ping` is only sent (`:227-234`). A half-open TCP connection never raises `close`, so ticks just go stale.
- `getLtp` then throws "stale" (`:155-164`). Every alert is skipped as `outside_price_band` with no alarm.
- The token list is frozen at construction (`:82-85`). A symbol enabled in the middle of the day is never subscribed until the next Generate Session.

**Fix.** §4.4 FeedManager:
- Exponential backoff with jitter, capped at 30 s.
- Classify auth errors and hand them to the SessionManager.
- A no-tick watchdog during market hours.
- Live subscribe and unsubscribe on symbol changes.
- An alert when any enabled symbol is stale for more than 30 s during market hours.

### R18 — Medium — Order-update WebSocket: no catch-up, early terminal marking, unverified fields

**Evidence.**
- There is no catch-up on reconnect (`src/broker/orderUpdates.ts:184-202`).
- The 30 s idle timeout (`:42`, `:204-217`) with no client ping may churn the connection every 30 s on a quiet feed, and each churn is a gap.
- The terminal set is written before the handler succeeds (`:240-247`).
- The field names are best guesses (`:26-34`). **If `orderid`, `orderstatus` or `averageprice` are wrong in the live payload, every fill is silently ignored**, and R01 then applies to every trade.

**Fix.**
- Trigger a supervisor pass on every `open` event.
- Mark an id terminal only after the handler succeeds.
- Keep the order-book poll as a backstop.
- **Capture a real payload with `ANGEL_ORDER_UPDATE_DEBUG=1` on the first paper-live day and pin the field names before any symbol goes Live.**

### R19 — Medium — Scrip master never refreshed; boot depends on Angel's CDN

**Evidence.**
- `loadInstrumentResolver` runs once, at boot (`src/index.ts:29-32`). The live `data/scripmaster.json` mtime is 14 Nov 06:33, 14 days old, because the process has not restarted since.
- If the cache is more than 12 h old and the download fails, boot throws (`src/broker/instrumentMaster.ts:48-69`). This happened on 12 Sep 06:30 UTC (`ConnectionRefused`, journal, `instrumentMaster.ts:62`), and the core was down until systemd's retry worked.
- NSE tick-size revisions, new listings and symbol changes then cause off-tick SL rejects (followed by a flatten) or `unknown symbol` skips.

**Fix.**
- Refresh daily at 08:30 IST, with an atomic write (temp file plus rename) and a hot-swap of the resolver.
- On boot, fall back to a stale cache of up to 7 days with a loud warning rather than crash.
- Alert if the scrip master is older than 24 h on a trading day.

### R20 — Medium — Reconciler repairs leave P&L and halt accounting wrong

**Evidence.**
- `reconcileOpen` writes `pnl=NULL` and does not touch `realized_pnl` (`src/execution/reconciler.ts:150-161`). Any exit the reconciler books therefore escapes the `max_daily_loss` halt.
- An SL exit booked by the reconciler never writes the lockout (R06).
- CNC: `deployed_capital` is per date (`day_state`). A CNC position carried overnight is invisible to day 2's capital cap, and its exit decrements day 2's deployed capital, which can go negative. The reconciler clamps with `Math.max(0, …)`, which hides it.

**Fix.**
- The supervisor books P&L from the trade book or order-book average price, and re-evaluates the halt in the same transaction.
- Deployed capital is derived from active positions, not accumulated per day.

### R21 — Medium — systemd gaps

**Evidence.** From the live `systemctl show bastrade`:
- `RestartSec=3s`, `StartLimitIntervalUSec=10s`, `StartLimitBurst=5`. With 3 s between restarts, 5 starts within 10 s is impossible, so the limit never trips and a crash loop runs forever, silently.
- No `OnFailure=`.
- `WatchdogUSec=0`.
- `MemoryMax=infinity` and no `OOMScoreAdjust` on a box with 62 G of RAM, 26 G in use, and many other workloads.
- `ExecStart` goes through `bun run start`, which adds a wrapper process: the parent `bun` runs the child `bun`.

**Fix.** §4.8.

### R22 — Medium — Host maintenance

**Evidence.**
- `/var/run/reboot-required` exists, so a kernel reboot is pending, and the uptime is 114 days.
- `apt-daily-upgrade.timer` fires at 06:35 UTC, which is **12:05 IST, during the session**, and unattended-upgrades is enabled. needrestart may restart services after library upgrades.
- Azure platform maintenance can reboot or live-migrate the VM. Azure gives about 15 minutes' notice through Scheduled Events.

**Fix.**
- Move the apt timers to 16:30 IST (11:00 UTC) or weekends.
- Exclude `bastrade*` and `caddy` from needrestart auto-restarts.
- Do the pending reboot on a weekend, as a drill (§6).
- Optionally poll Azure Scheduled Events in the watchdog to warn early, and start a square-off if a reboot is scheduled during market hours.

### R23 — Medium — The morning ritual depends on the dashboard

**Scenario.** The dashboard is down: a crashed Node process, a broken build in the worktree, or a pruned worktree. Prince cannot press Generate Session, so every alert is skipped as `no_session`. Capital confirmation, a locked rule, also needs the dashboard.

**Fix.**
- Auto-mint the session (R09). That removes most of the dependency.
- Alert at 09:05 IST if capital is not confirmed.
- Relocate the dashboard to a release directory (§4.9).

### R24 — Low — Day keys use the UTC date

**Evidence.** `toISOString().slice(0,10)` is used in `src/execution/orderManager.ts:400`, `src/server/webhook.ts:265` and `src/execution/reconciler.ts:82`. It is correct from 05:30 to 24:00 IST, which covers market hours. A recovery or reconcile pass between 00:00 and 05:30 IST, such as a reboot overnight, writes to **yesterday's** `day_state`.

**Fix.** One IST trading-date helper used everywhere.

### R25 — Low — Paper square-off books as stop-loss

**Evidence.** `runEodSquareOff` force-fills open paper orders, including the SL order (`src/broker/paper.ts:306-320`). `onProtectiveFilled` then maps the SL order id to `stop_loss` and writes a lockout (`src/execution/orderManager.ts:282-283, 344-346`). Paper reports overstate stop-outs.

**Fix.** The square-off cancels the protective orders, then places the exit through the same watchdog path as live, with exit reason `eod`.

### R26 — Low — Crash forensics

**Evidence.** There is no `process.on("unhandledRejection" | "uncaughtException")` hook, so a crash leaves only Bun's stderr. `reconcileOpen` and `reconcilePending` stamp `closed_at` with `new Date()` rather than the injected clock (`src/execution/reconciler.ts:148, 200`), which makes tests time-fragile.

**Fix.** Log the error with its trace id and send a P1 alert before exit. Use the injected clock.

### R27 — Low — Webhook surface

**Evidence.**
- The shared secret in the body is the only gate.
- There is no IP allowlist.
- There is no body-size cap.
- On a placement failure, the broker's error text is echoed back to the caller (`src/server/webhook.ts:328`).
- The idempotency key is consumed before the secret is checked (`:219-225`, by design per the header comment). A forger who knows the key format can pre-burn tomorrow's keys, because the key is `symbol:BUY:barTime` and barTimes are predictable. That blocks real alerts.

**Fix.** §4.10.
- Allowlist TradingView's four IPs at Caddy ([TradingView: About webhooks](https://www.tradingview.com/support/solutions/43000529348-about-webhooks)).
- Cap the body at 16 KB.
- Check the secret, in constant time, **before** the inbox or key insert.
- Return generic errors.

### R28 — Low — DNS and TLS single points

**Evidence.** A single DNS name and a single Let's Encrypt certificate, auto-renewed by Caddy, which is fine provided Caddy is up (R11).

**Fix.**
- The external probe also checks the certificate's days to expiry.
- Note for later: Angel allows a **secondary static IP**. That is the hook for a future standby VM or cloud failover, which is out of scope here.

### Answers to the specific checks

| Check | Answer |
|---|---|
| Session survives restart? | **Persisted, yes** (`angel_session`). **Re-minted automatically, no.** Not validated for today (R09). |
| Scrip master survives restart? | Disk cache for 12 h, yes. Refreshed while the process runs, no. Boot hard-fails if the cache is stale and the CDN is down (R19). |
| LTP WebSocket reconnect and re-subscribe? | Re-subscribes on reconnect, yes. Backoff, jitter, auth handling, idle watchdog: no (R17). |
| Order-update WebSocket reconnect? | Exponential backoff, capped at 30 s, yes. Idle-timeout reconnect, yes. Catch-up of missed updates, **no** (R18). |
| Missed order updates recovered? | **No** in push mode (the default), for entries (R01) or exits (R06). The poller mode would replay entry fills after a restart, but it is off, and the reconciler does not cover the gap. |
| `Restart=always` with sensible limits? | Core and web: `Restart=always`, but the start limit never trips and there is no `OnFailure` (R21). **Caddy: `Restart=no`** (R11). All three are `enabled`, so they come back after a reboot. |
| Graceful shutdown on SIGTERM? | **No.** Immediate `process.exit(0)` (R16). |
| Startup order? | The webhook binds **after** the scrip master load and the boot reconcile. But it binds **before** the feeds and order updates are up, and it processes alerts immediately. Alerts that arrive during boot get a 502 (lost). Alerts just after binding are decided against a cold LTP and skipped (R08). |
| Caddy when the core is down? | Immediate `502 Bad Gateway` for `/webhook*` (no `lb_try_duration`). TradingView treats it as failed. A resend is unverified. |
| NTP? | Healthy: chrony is locked to the Azure PHC (stratum 1, offset about 0.4 µs). The VM clock is UTC. Batch A adds clock-health recording. |

---

## 4. Proposed design: a hardened single VM

Principles:
- Write ahead, then act.
- Every external effect carries a client tag, so it can be found again.
- One supervisor converges the DB with the broker, using idempotent rules.
- Anything abnormal pages Prince's phone.
- The pure engine stays pure. All of this lives in `src/execution`, `src/server`, `src/broker` and the ops artifacts.

This design depends on Batch A (the trace id) and Batch B (side-aware positions and the order-type policy seam), and reuses both.

### 4.1 Durable alert intake (the inbox)

- **New table `alert_inbox`.** Columns:
  - the trace id from Batch A, which doubles as the inbox id
  - the idempotency key, unique, with the same `symbol:action:barTime` format
  - received time in microseconds
  - source IP
  - the redacted raw body and the parsed fields
  - `state`
  - decision and reason
  - linked position id and entry order intent id
  - updated time

  `state` takes these values: `received`, `processing`, `placed`, `skipped`, `failed`, `expired`. The existing `idempotency` table folds into this one.
- **Handler order, all synchronous, target under 5 ms:**
  1. Read the body, capped at 16 KB.
  2. Check that the source IP is allowlisted (Caddy already enforces this; the core logs the IP).
  3. Check the secret in constant time.
  4. `INSERT OR IGNORE` the inbox row in its own transaction.
  5. Return 200 `{accepted, id}`, or 200 `{duplicate}`.
  6. Hand the id to the in-process worker queue.

  A crash after the 200 can no longer lose the alert, because it is on disk. A forged alert never reaches step 4, so it can no longer burn a real key (R27).
- **Worker.** A single in-process queue. "Decide + reserve" runs serially, in one synchronous DB transaction:
  - assemble the engine inputs, call `decide()`, and on PLACE insert the `pending` position plus the entry order intent, and reserve capital
  - then release the queue

  Broker calls run outside the lock and in parallel across symbols. This removes the R12 races without serialising the network latency.
- **Staleness rule**, applied when the worker picks up a row (live or replayed). An alert is processed only if all of these hold:
  - it is no older than `max_alert_age_s` since receipt; the proposed default is **60 s**, and the trader decides (§7)
  - TradingView's `firedAt` (added by Batch A) is no older than the same bound
  - it is inside the trading window
  - the LTP is fresh

  Otherwise the row is marked `expired` and a P2 alert is sent. The price-band guard already protects against a moved price. The age rule protects against acting on a stale intent.
- **Boot replay.** After recovery (§4.3), the worker drains `received` rows oldest first through the staleness rule.
  - A row in `processing` means the process crashed between the decision and the broker call. It is resolved through its order intent (§4.2), never re-decided blindly.
- **Response semantics.** TradingView ignores the body, so a 200 after the durable insert is correct. We stop returning broker errors to callers.

### 4.2 Write-ahead order intents with client tags

- **New table `orders`.** Columns:
  - intent id
  - position id
  - role: entry, sl, target, flatten or squareoff
  - side, qty and requested prices
  - lane (paper or live)
  - `ordertag`: at most 20 characters, deterministic. Angel limits it to 20 ([SmartAPI forum](https://smartapi.angelone.in/smartapi/forum/post/17334)). The format is in §4.2.1.
  - broker order id
  - `state`: `intent`, `sent`, `working`, `filled`, `cancelled`, `rejected` or `unknown`
  - average price and filled qty
  - timestamps
- **Send path:**
  1. Commit the intent row.
  2. Send placeOrder with the `ordertag`, under a **hard timeout** of 2.5 s (`AbortSignal.timeout` in `SmartApiRest`).
  3. On success, record the broker order id.
  4. On timeout or reset, mark the order `unknown`. The supervisor then resolves it through the order book by ordertag, or by symbol + side + qty + time window if the order book does not echo the tag (**verify on the first paper-live day**).
  5. **Never blind-retry a placeOrder.** Retry only after the order is proven absent.
- **Routing by the persisted lane.** The protective, flatten and square-off orders for a position route by that position's `mode` (R13), never by the current settings.
- The existing `positions.entry_order_id`, `sl_order_id` and `target_order_id` columns stay as denormalised pointers to the current working legs.

### 4.2.1 Assessment: tag-and-look-up instead of re-POST

**The pattern.** The landscape research found it in OpenAlgo's Angel adapter (`broker/angel/api/order_api.py`). It is reported here from that research; I did not read the OpenAlgo code myself. Every order carries a unique `ordertag`. When the placement outcome is ambiguous (a timeout, a dropped connection, or a crash between the POST and the record), the adapter finds the order in the order book by its tag and **never re-POSTs**.

**BasTrade today.** No `ordertag` is sent on any of the four order types (`src/broker/angel.ts:116-130, 136-150, 162-176, 189-203`). The `uniqueorderid` that Angel returns is typed (`:52, :66`) but never used. An order whose REST response is lost therefore cannot be told apart from a manual order on the same symbol. That is the root cause of R03 and R04, and part of R02.

**Verdict: adopt it.** It is the cheapest high-leverage fix in this audit, and it is the foundation R1 builds on. What it closes:

| Risk | How the tag closes it |
|---|---|
| **Duplicate entry** after a timeout or reset (R03 A) | The intent is committed before the POST. On an ambiguous outcome, look up by tag: found means adopt it, absent means fail the intent. There is no blind re-POST, so no second BUY. |
| **Ghost entry** after a crash between the POST and the record (R03 B) | Boot recovery scans today's order book for our prefix. Every tagged order maps back to an intent, and through it to the inbox row, the trace id and the idempotency key. |
| **Double stop-loss** on re-arm after a crash (R04) | The fill handler adopts a working order tagged for that position and role before placing anything. |
| **Fill before the row exists** (R02) | If the push update carries the tag, it matches the intent row, which exists before the POST, even before the broker order id is known. If it does not, the update waits in the unmatched buffer. |
| **Orphan order** detection (R06) | A working order with our prefix and no live intent is ours and stale, so cancel it. A working order without our prefix is manual, so alert only and never touch it. |
| **Recovery after DB loss or restore** (K22) | The tags encode the date and alert sequence, so after restoring an older backup the supervisor can still recognise our orders and rebuild or flag them. |

**Tag format** (20 characters maximum; alphanumeric only, because the allowed character set is undocumented):
- **Shape:** `B` + `YYMMDD` + role char + 6-char base36 alert sequence + 1-char attempt. That is 15 characters, which leaves headroom. Example: `B261128E00012F0`.
- **Role char:** `E` entry, `S` stop-loss, `T` target, `F` flatten, `Q` square-off.
- **Alert sequence:** the inbox row's integer id. The ULID trace id (26 characters) and the idempotency key (`SYMBOL:BUY:barTime`) are both too long to use directly. The tag maps to them through the `orders` → `alert_inbox` link.
- **Attempt char:** increments on each re-arm or re-price, so every physical order has a unique tag. A cancelled SL and its replacement are different orders.
- **Uniqueness:** enforced by a unique index on `orders.ordertag`.
- **Paper broker:** should store and echo tags too, so hermetic tests exercise the same lookup path.

**Lookup rules (the part that makes it safe):**
1. **Never treat "not found" as proven on the first read.** The order book is eventually consistent, and the SmartAPI forum has reports of open orders missing from the order book ([forum](https://smartapi.angelone.in/smartapi/forum/topic/4264/orders-placed-but-status-unknown/1)). Look up 3 times over about 5 s, within the order-book rate limit. Then cross-check the trade book and the net position for that symbol before declaring the order absent.
2. **Entries are never re-POSTed after an ambiguous outcome**, even if proven absent. By then the alert is seconds old, so mark it failed and send a P2 alert. This trades a rare missed entry for zero duplicate entries.
3. **Protective orders may be re-POSTed only after absence is proven** (rule 1), with the attempt char bumped. A position without a stop-loss is worse than a delayed one.
4. **Boot recovery** reads today's order book once:
   - Every order with our prefix is matched to its intent by tag.
   - An unmatched tagged order is an orphan.
   - An untagged order on a symbol we hold is a manual intervention, so alert only.

**Caveats to verify on the first paper-live day.** None of these block building the pattern; each has a fallback.
- **(a) Does getOrderBook return `ordertag`?** I found no documented example. If it does not, match on `uniqueorderid` from the place response, plus symbol + side + qty + a time window. That is weaker, and still better than nothing.
- **(b) Does the order-update WebSocket payload carry the tag?** Pin it together with the field-name capture (R18).
- **(c) Are tags preserved on modify**, which the square-off re-pricing needs? A forum thread suggests yes.
- **(d) The day-scoped order book.** CNC orders from earlier days (and GTT rules, §7 Q4) need their own lookup path.

This is task 1 of Batch R1. Everything else in R1 depends on it.

### 4.3 PositionSupervisor (reconciler v2) and full state recovery

**One component converges the desired state with the actual state.** Its inputs are:
- the DB's active positions plus their order intents
- Angel's order book, net positions and holdings (CNC)
- the trade book, for fill prices

It must be side-aware, because Batch B adds shorts. It replaces `reconciler.ts`, and its rules are idempotent:

| DB state | Broker reality | Action |
|---|---|---|
| inbox `processing`, entry intent `intent` or `unknown` | tag found | Adopt the order id and continue. |
| inbox `processing`, entry intent `intent` or `unknown` | tag absent after a grace period | Mark failed, release the reservation, P2 alert. |
| `pending` | entry `complete` | Run the fill handler (adopt-first protective placement) using `averageprice`. **Fixes R01, R02.** |
| `pending` | entry `rejected` or `cancelled` | Close as `unfilled`, release the reservation. |
| `open` | SL missing (absent, cancelled or rejected) and broker not flat | **Re-arm the SL** (adopt by tag first). P1 alert if the re-arm fails, then flatten. **Fixes R04, R05.** |
| `open` | an SL or target leg `complete` | Book the exit at that leg's average price, cancel the sibling, write the lockout if it was the SL, update P&L and the halt. **Fixes R06, R20.** |
| `open` | broker flat, both legs terminal, no leg fill | Book from the trade book (a manual or RMS exit), exit reason `manual` or `eod`. |
| (none) | broker net position for the symbol | **Orphan position:** P1 alert, then apply the orphan policy (protect or flatten, §7). **Fixes R03.** |
| (none) | working order carrying our tag prefix, or a SELL on a flat symbol | **Orphan order:** cancel it, P1 alert. |
| CNC `open` at the start of the day | holdings present, no working legs (DAY expiry) | Re-arm at the open, or verify the GTT (decision in §7). |

**When it runs:**
- at boot, before the inbox worker starts
- on every order-update `open` event (reconnect)
- every **15 s** during market hours (09:00–15:35 IST) and every 5 min otherwise
- once at 15:12, before the square-off

Each pass costs 2–3 REST calls, well within Angel's rate limits.

**Event handling becomes "event → supervisor rule".** The order-update push and a low-rate order-book poll (every 5 s during market hours) both feed the same idempotent handlers. The terminal guard marks an id only after the handler succeeds. Unmatched terminal updates are buffered for about 10 s and retried (R02).

**Boot sequence (recovery before processing, listening first):**
1. Open the DB (WAL), run migrations and the integrity check.
2. **Bind the HTTP listener.** The inbox accepts alerts now, while the worker is paused.
3. Load the scrip master. Use a stale cache if needed, and alert.
4. SessionManager: if today's session is missing, mint one (TOTP).
5. FeedManager: connect the LTP feed and the order-update feed.
6. Run a supervisor pass. Resolve `unknown` intents, pending entries, missing legs and orphans.
7. Square-off catch-up check (§4.5).
8. Mark the core ready. Start the inbox worker, which drains replays through the staleness rule.
9. Notify `core_started` (P2), with the recovery summary: what was adopted, re-armed or expired.

### 4.4 SessionManager and FeedManager

**SessionManager:**
- Auto-mints at **08:45 IST** on trading days, and retries with backoff until success. It sends a P1 alert if there is still no session at 09:10.
- A session is valid only if it was minted on today's IST date. The webhook gate and the boot sequence both use that check.
- Any authenticated REST call that returns a session error code (AG8001 and its relatives: **pin the list from live responses**) triggers a single-flight re-mint. The call is retried only if it is idempotent (reads, or a cancel). A placeOrder goes through §4.2 resolution instead.
- On a new session, it hot-swaps tokens into the FeedManager.
- Capital confirmation stays manual each morning, because it is a locked rule. There is a P1 nudge at 09:05 if capital is not confirmed.

**FeedManager:**
- Owns exactly one LTP feed and one order-update client, and closes the old ones on every swap (R09-C).
- Uses exponential backoff with full jitter, from 0.5 s up to a 30 s cap.
- A WebSocket handshake rejected with 401 or 403 is classified as an auth failure and sent to the SessionManager rather than retried in a loop.
- During market hours, a **no-tick watchdog** forces a reconnect if no tick arrives on any subscribed token for 15 s. It sends a P1 alert if any enabled symbol stays stale for more than 30 s.
- Live subscribe and unsubscribe follow symbol enable and disable (R17).
- The order-update client gets a client ping if Angel requires one (verify), marks an id terminal only after the handler succeeds, and triggers a supervisor pass on every reconnect.

**Scrip master:** refreshed daily at 08:30 IST, with an atomic write and a hot-swap of the resolver. On boot it falls back to a stale cache of up to 7 days. It alerts if the master is older than 24 h on a trading day (R19).

### 4.5 Our own live MIS square-off watchdog

- **Settings.** `squareoff_at`, default **15:15 IST**, which the trader confirms. It is separate from `trading_end`, which remains the entry cutoff. A per-date `eod_run` row makes the square-off idempotent across restarts: states `pending`, `running`, `done` or `partial`.
- **Procedure**, per open MIS position, live and paper, side-aware:
  1. Cancel the target, then the SL, and confirm both are terminal through the order book. If either filled in the meantime, book that exit and stop.
  2. Place the exit through **`OrderTypePolicy.squareOff(side, ltp, tick, attempt)`**. That is the Batch B seam. Today it returns MARKET. If the NSE algo market-order ban applies, the policy returns a marketable LIMIT (LTP ± k ticks) plus a re-price schedule, for example every 5 s, widening by k ticks, up to N attempts.
  3. Book `eod` at the real average fill price, through the normal exit path, with no lockout.

  The window between cancel-confirmed and exit-filled is seconds long. That is accepted, and the alternative is worse: leaving the SL working while selling risks a double sell, which opens a short.
- **Catch-up.** If, at boot or on any supervisor tick, the time is at or past `squareoff_at` but before 15:30 IST, and any live MIS position is open, the square-off runs immediately.
- **Escalation.** A P1 alert if any MIS position is still open at 15:18 IST. Angel's RMS auto square-off (around 15:20+, charged) remains the last-resort backstop, and the supervisor books its fills from the trade book.
- **Paper.** Paper uses the same watchdog in place of `runEodSquareOff` on the 5-minute reconciler tick (R25). It gets a minute-resolution timer and a catch-up that handles a process that was down overnight (closing at the last known LTP and flagged `eod_late`).

### 4.6 Health monitoring and alerting to Prince's phone

**Recommendation: a Telegram bot as the primary channel, plus Healthchecks.io as an off-VM dead-man's switch.**
- **Telegram:**
  - free and instant, with reliable push on Android and iOS
  - supports silent versus loud messages for P2 versus P1
  - two-way later (`/status`, `/flatten SYMBOL` behind confirmation)
  - a plain `fetch` to the Bot API, with no new dependency
  - the bot token lives in `.env`
- **Healthchecks.io** (free tier). The core pings it every 60 s during market hours, and a separate check is pinged by the on-VM watchdog. If pings stop, because the core is dead, the VM is dead or the network is dead, Healthchecks itself alerts through Telegram and email. **This is the only way to hear about a full VM outage without a second VM.**
- **Alternatives considered:**
  - ntfy.sh: the simplest option, but topics are public unless self-hosted or protected with an access token.
  - Pushover: a one-off fee and a good app, but not two-way.
  - Email: too slow for P1.

**Two levels of health endpoint:**
- `/health/live`: the process is up and a DB write probe succeeds. This one is public, behind Caddy, with a minimal body.
- `/health/ready`: loopback only. It reports session is today, LTP fresh, order-update connected, last supervisor pass under 60 s, inbox backlog, open positions without a working SL, disk free, last backup age, and NTP offset.

**On-VM watchdog.** A systemd timer every 15 s (`bastrade-watchdog`) checks `/health/live` and `/health/ready` and the Caddy public URL. It restarts the core after 3 consecutive liveness failures, and alerts on readiness failures during market hours. It works even when the core is dead.

**Alert catalogue.** All alerts are deduplicated and throttled per key (re-alert every 10 min while the condition holds, and send a "resolved" message when it clears).

| Level | Condition |
|---|---|
| P1 (loud) | Core down or crash loop (`OnFailure`, watchdog, dead-man). |
| P1 | Caddy or the public URL down. |
| P1 | **An open live position without a working SL for more than 5 s.** |
| P1 | Orphan broker position or orphan order. |
| P1 | Re-arm or flatten failure. |
| P1 | Square-off failure, or MIS still open at 15:18. |
| P1 | No session by 09:10. |
| P1 | Capital not confirmed by 09:05. |
| P1 | LTP feed stale for more than 30 s, or order-update feed down for more than 60 s, during market hours. |
| P1 | DB write error, or `SQLITE_BUSY` / `SQLITE_FULL`. |
| P1 | Disk under 10 % free. |
| P1 | An unknown order intent unresolved after 30 s. |
| P2 (silent) | Daily max-loss halt tripped. |
| P2 | Any order rejected. |
| P2 | Alert expired by the staleness rule. |
| P2 | Inbox backlog above 5. |
| P2 | SL lockout. |
| P2 | Supervisor mismatch repaired. |
| P2 | Scrip master stale. |
| P2 | Backup failed or older than 26 h. |
| P2 | NTP offset above 100 ms. |
| P2 | Rejected webhook IPs or bad secrets (rate summary). |
| P2 | `core_started`, with the recovery summary. |
| Digest | 15:45 IST every trading day: trades, P&L (live and paper), errors, expired alerts, repairs. |

Messages never include tokens, the secret, or the raw body.

### 4.7 SQLite durability and backups

**PRAGMAs set in `openDb`:**
- `journal_mode=WAL`. This is persistent, lets readers never block the writer, and makes commits cheaper.
- `synchronous=FULL`. One fsync of the WAL per commit, so a 200-OK'd alert survives a **power loss or VM reset**, not only a process crash. NORMAL would only cover process crashes. The latency cost is measured through the Batch A traces, and we fall back to NORMAL only if the numbers demand it.
- `busy_timeout=5000`.
- `foreign_keys=ON` (optional).
- `wal_autocheckpoint` left at its default.
- A WAL checkpoint (TRUNCATE) on graceful shutdown.

**Hot path.** One transaction per webhook (the inbox row plus its audit row) instead of 3–5 autocommits. Batch A's trace marks are already batched off the path.

**On-change backup.** Debounced 30 s after any money-state transaction (fill, exit, square-off, settlement), run `VACUUM INTO data/backups/bastrade-<ISO>.db`. The DB is tiny (86 KB), so this takes milliseconds.

**Nightly backup** at 16:00 IST and 08:30 IST, via a systemd timer:
1. `VACUUM INTO` a temp file.
2. Run `PRAGMA integrity_check` on the copy.
3. Compress and encrypt it (age or gpg; key custody is in §7).
4. Upload to **Azure Blob** through `azcopy`, which is already installed, with a write-only SAS token or a managed identity, soft-delete or immutability enabled, and a 90-day lifecycle.
5. Keep 14 days locally.

The dashboard's `web/data/auth.db` is backed up the same way.

**Restore drill**, monthly and after any schema change. A script:
1. Downloads the latest blob, decrypts it, and runs the integrity check.
2. Boots the core against it in a scratch directory with the mock broker.
3. Compares row counts and today's `day_state` against production.
4. Reports the result to Telegram.

There is a written runbook for a real restore: stop the core, swap the file, start the core; the supervisor then reconciles the DB against the broker.

**Disk.**
- Alert below 15 % free and page below 10 %.
- Cap journald (`SystemMaxUse=1G`).
- The DB stays on the OS disk, which is a managed disk and survives reboots. The offsite copy covers loss of the disk or VM.

### 4.8 systemd hardening and graceful shutdown

**Core unit:**
- `ExecStart` runs the absolute bun binary directly on the release path, with no `bun run` wrapper.
- `Restart=always`, `RestartSec=2`.
- `StartLimitIntervalSec=300`, `StartLimitBurst=10`. After 10 failures in 5 minutes the unit enters the failed state and **`OnFailure=bastrade-alert@%n.service`** sends a P1.
- `TimeoutStopSec=30`.
- `KillMode=mixed`: SIGTERM to the main process, SIGKILL to the rest at timeout.
- `OOMScoreAdjust=-800`, `CPUWeight=1000` and `Nice=-5`. The box is shared, so trading gets priority.
- `ExecStartPre` runs a config validation that refuses to start without the secrets or with an unreadable DB path. The validation result is alerted.
- **Watchdog.** The primary is the external `bastrade-watchdog` timer (§4.6), which detects HTTP-level hangs and needs no library. An optional extra: `Type=notify`, `NotifyAccess=all` and `WatchdogSec=30`, with the core spawning `systemd-notify WATCHDOG=1` from the event loop every 10 s. A blocked event loop then gets killed. Bun has no native `sd_notify`, so this uses the spawn approach. The cost is negligible at 10 s.

**Web unit.** `After=bastrade.service` and `Wants=bastrade.service`; the dashboard is useless without the core. Same `OnFailure`. Runs from a release directory (§4.9).

**Caddy.** A drop-in at `/etc/systemd/system/caddy.service.d/restart.conf` with `Restart=always` and `RestartSec=2`. A wrapper or alias for reloads that runs `caddy validate` first (R11).

**Reboot survival.** All three units are already `enabled`. Keep `After=network-online.target`. Boot no longer hard-fails on the scrip master (§4.4). Verify with the weekend reboot drill.

**Host.**
- Move `apt-daily-upgrade` to 11:00 UTC (16:30 IST) on weekdays, or to weekends.
- needrestart: never auto-restart `bastrade*` or `caddy`.
- Do the pending reboot on a weekend.

**Graceful shutdown on SIGTERM:**
1. Close the HTTP listener to new connections. Caddy holds and retries for up to 2 s (§4.9). Inbox writes already committed stay safe.
2. Pause the inbox worker.
3. Wait up to 20 s for critical sections to finish (placing, fill handling, exit booking, square-off), tracked by an in-flight counter.
4. Stop the timers, close the feeds, checkpoint the WAL, close the DB.
5. Exit 0.

A deploy during a square-off waits for it to finish (§4.9).

### 4.9 Minimal-downtime deploys for the core

- **Release layout.** `/opt/bastrade/releases/<git-sha>/` holds a checkout plus `bun install --frozen-lockfile`. A `current` symlink points at the active release. `data/` and `.env` live outside the releases. The dev checkout is **never** the runtime (R15). The dashboard moves to the same pattern.
- **Deploy script** (`deploy-core`):
  1. Run tests and typecheck against the release directory.
  2. **Market-hours guard:** refuse between 08:40 and 15:40 IST on trading days unless `--force` **and** there are no active live positions, no `processing` inbox rows and no `unknown` intents.
  3. Flip the symlink and `systemctl restart`.
  4. Wait for `/health/ready` (60 s).
  5. Smoke-check, and send a P2 `deployed <sha>`.

  Rollback is a symlink flip plus a restart.
- **Restart window.** With listen-first boot, the core accepts alerts again within about 300 ms of start. Add `lb_try_duration 2s` and `lb_try_interval 100ms` on Caddy's `@core` route. A dial failure during the restart is then held and retried inside TradingView's 3 s budget instead of getting a 502. **Verify in the drill that Caddy replays a POST body on a dial-failure retry.** If it does not, add request buffering on that route.
- **Why not blue/green.** Two cores running at once would both consume order updates and both re-arm or cancel, which risks duplicate protective orders. That is unsafe without a lease or leader lock.
- **Stretch option**, only if the drills show the restart window still matters: split a tiny, rarely changed `bastrade-intake` service that owns `/webhook` and the inbox, so core deploys never touch alert intake. The core would consume the inbox from SQLite (WAL lets the two processes coexist), with a loopback "new alert" notification.

### 4.10 Webhook allowlisting

- **At Caddy.** A matcher on `/webhook*` with `remote_ip 52.89.214.238 34.212.75.30 54.218.53.128 52.32.178.7` proxies to the core. Anything else on `/webhook*` gets 403, logged. Add a `request_body max_size 16KB` cap.
- TradingView sends over IPv4 only, so this covers all traffic ([TradingView: About webhooks](https://www.tradingview.com/support/solutions/43000529348-about-webhooks)).
- Keep the shared secret as a second factor. The core also logs `X-Forwarded-For` / the remote IP onto the inbox row.
- **Watch for TradingView changing its IPs.** A P2 alert if 403s on `/webhook` exceed 3 in 10 minutes during market hours, plus a monthly check of the TradingView page.
- **Drills.** A drill IP can be added through a separate Caddy snippet that is included only during a drill window, never permanently.

---

## 5. Build order (batches of 2–5 tasks, TDD and hermetic, per house rules)

**Gate: no symbol is promoted to Live until R1–R3 are merged and drills K1–K18 pass.** Batch R0 is operator work that needs no code; Prince runs it, because each step is a production change.

### Batch R0 — Immediate ops fixes (Prince, about 1 hour, no code)
1. Caddy drop-in with `Restart=always`, plus a validate-before-reload habit.
2. A nightly `VACUUM INTO` backup to a local directory, plus a manual first copy to Azure Blob.
3. Move the apt-daily-upgrade timer out of market hours. Exclude `bastrade*` and `caddy` from needrestart.
4. Do the pending reboot on a weekend, and confirm all three services come back.
5. A free external uptime probe on `https://bastrade.princem.si/health` with phone alerts.

**Done when:** all five steps are verified with `systemctl show` and a test alert reaches the phone.

### Batch R1 — Never naked (Critical: R01–R06, R13)
1. The `orders` write-ahead intent table, `ordertag` generation, REST hard timeout, and the `unknown` state with resolution through the order book.
2. An idempotent, adopt-first fill handler for both entry and protective fills. The terminal guard marks an id only after success. An unmatched-update buffer.
3. The PositionSupervisor with the rules table in §4.3: positions, holdings and trade book, side-aware. It replaces `reconciler.ts`. It runs at boot, on every reconnect and every 15 s during market hours. The order-book poll backstop.
4. Orphan position and orphan order detection, with the policy hook (§7 Q2).
5. Route the protective, flatten and square-off orders by the position's persisted lane. Guard the global paper flip.

**Done when:** hermetic tests reproduce R01–R06 and R13 as failing tests first, then pass. Drills K3–K12 pass. Invariants I1–I6 (§6) hold after every drill.

### Batch R2 — Durable intake and recovery boot (R08, R12, R16, R14 (DB part), R27 (core part))
1. The `alert_inbox` with its state machine. Secret check before the insert. 200 after the durable commit. Generic error bodies. Body-size cap.
2. The serial "decide + reserve" worker, with a capital reservation for pending entries, and a staleness rule driven by `max_alert_age_s`.
3. The listen-first boot sequence (§4.3), with boot replay and resolution of `processing` rows.
4. Graceful SIGTERM drain with the in-flight counter, and a WAL checkpoint.
5. `openDb` PRAGMAs (WAL, FULL, `busy_timeout`) and one transaction per webhook. A latency check through the Batch A traces.

**Done when:** K1, K2, K19 and K24 pass. 10 concurrent alerts cannot breach the caps. The latency budget on the webhook path is unchanged or better.

### Batch R3 — Session, feeds, square-off (R07, R09, R17–R19, R24, R25)
1. SessionManager: 08:45 auto-mint, a today-only validity check, single-flight re-mint on auth error codes.
2. FeedManager: one owner, token hot-swap, jittered backoff, auth classification, no-tick watchdog, live re-subscribe. The order-update ping and catch-up trigger.
3. Daily scrip-master refresh with an atomic swap, plus the stale-cache boot fallback.
4. The live and paper square-off watchdog, built on `OrderTypePolicy.squareOff` (depends on the Batch B seam), with the `eod_run` idempotency row and catch-up. Paper books `eod`. CNC overnight re-arm or GTT, according to §7 Q4.
5. An IST trading-date helper everywhere.

**Done when:** K13–K18 pass. A full simulated day against the mock (mint, trade, a feed drop, an expiry and re-mint, the 15:15 square-off) completes with no human action.

### Batch R4 — Tell Prince (R10, R21, R26)
1. A Telegram notifier with dedupe, throttle and resolved messages, plus the full alert catalogue (§4.6) wired to the supervisor, session, feeds, square-off, DB and disk.
2. `/health/live` (public, minimal) and `/health/ready` (loopback, rich). Healthchecks.io heartbeats.
3. The `bastrade-watchdog` timer and the `OnFailure` alert unit. Unhandled-rejection and crash logging with a P1.
4. The 15:45 IST daily digest.

**Done when:** each P1 condition is triggered in a drill and reaches the phone within 60 s. Killing the VM's network trips Healthchecks within 3 minutes.

### Batch R5 — Ops hardening (R11, R14 (backups), R15, R21, R22, R27 (Caddy))
1. Release-directory deploy script with tests, the market-hours guard, health gate and rollback. The core and the dashboard move off the dev checkout and the worktree.
2. New core and web unit files (§4.8) and the Caddy changes: allowlist, `lb_try_duration`, body cap.
3. On-change and nightly encrypted backups to Azure Blob, a restore-drill script, a monthly timer, and a runbook.
4. journald cap and disk alerts. Optional Azure Scheduled Events polling in the watchdog.

**Done when:** a deploy during the drill window drops zero alerts (K20). The restore drill passes from Blob. A forced crash loop produces an `OnFailure` P1.

The order is R0 (now), then R1, R2, R3, R4 and R5. R4 can run in parallel with R3 if two implementers are available, because the notifier interface is small. **R1 and R2 both touch `orderManager.ts` and `webhook.ts`, so they must run in sequence, not in parallel.**

---

## 6. Restart and chaos drill plan

**Harness, hermetic, in CI:**
- Spawn the real core with `Bun.spawn`, against the existing mock SmartAPI REST and WebSocket servers (from `tests/e2e`) and a **file-backed** SQLite in a temp directory.
- Fault injection: a test-only environment variable `BASTRADE_FAULT=<point>` makes the process SIGKILL itself at a named point. The hook compiles to a no-op unless `NODE_ENV=test`.
- The mock gains controls for:
  - accept the order, then drop the connection
  - delay the response
  - push the fill before the REST response
  - stop sending ticks while keeping the TCP connection open
  - return auth-expired errors
  - simulate an RMS square-off
- Each drill restarts the core, then asserts the invariants.

**Invariants checked after every drill:**
- **I1** Every broker net position has exactly one DB `open` row, and it has a working SL at the broker (or the broker is flat).
- **I2** Every working broker order with our tag maps to a DB intent. There are no orphan working orders.
- **I3** Every inbox row is terminal, or `received` and still within its staleness window.
- **I4** Today's `realized_pnl` equals the sum of today's closed live P&L. Deployed capital equals the sum of active positions.
- **I5** At most one entry order exists per accepted alert, and at most one working SL and one target per position.
- **I6** Every SL exit has a lockout row.
- **I7** Every anomaly produced the expected notifier call (a mocked Telegram).

| # | Drill (kill or fault point) | Expected recovery |
|---|---|---|
| K1 | Kill after the inbox commit, before the 200 is sent | TradingView sees a failure; the row is replayed on boot if fresh. A resend is a 200 duplicate. |
| K2 | Kill after the 200, before decide | Replayed on boot within `max_alert_age_s`, otherwise `expired` with a P2. |
| K3 | Kill after the entry intent commit, before placeOrder is sent | Supervisor: tag absent → intent failed, reservation released. |
| K4 | Mock accepts placeOrder, then drops the connection | `unknown` → resolved by tag → adopted. The fill is protected. |
| K5 | placeOrder response delayed 10 s (timeout) | Same as K4, with no duplicate order. |
| K6 | Entry fills while the core is down | Supervisor places the SL and target at boot. |
| K7 | Fill pushed before the placeOrder response | Buffer or adopt. Protected within 1 s. |
| K8 | Kill after the SL is placed, before the target | Boot: adopt the SL by tag, place the target. Exactly one SL. |
| K9 | Kill after both legs, before the DB commit | Adopt both, no duplicates. |
| K10 | SL fills while the core is down (target still working) | Book the SL exit, cancel the target, lockout, P&L. |
| K11 | Kill after receiving the SL fill, before the sibling cancel | Same as K10. |
| K12 | Kill after the sibling cancel, before the DB close | Book from the order book. Lockout present. |
| K13 | Kill at 15:14:59, restart 15:17 | Catch-up square-off, booked `eod` at the real price. |
| K14 | Kill between the protective cancel and the square-off exit | `eod_run` resumes, exits, with no double sell. |
| K15 | Core down 15:10–15:40, mock RMS squares off | Booked `eod` from the trade book. P1 sent at 15:18. |
| K16 | Mock returns session-expired mid-day | Single re-mint, the feeds swap tokens, nothing lost. |
| K17 | LTP socket goes half-open (no ticks, TCP alive) | Watchdog reconnects within 15 s. P1 if stale for more than 30 s. |
| K18 | Order-update WebSocket down 2 minutes with fills in between | Supervisor on reconnect catches up. All protected. |
| K19 | SIGTERM with an in-flight placement and fill handling | The drain completes them, with no orphan. |
| K20 | Deploy (symlink flip plus restart) under a 1 alert/s synthetic load | Zero lost alerts (Caddy retry plus listen-first). |
| K21 | Disk full (small tmpfs for `data/`) | Webhook returns 503, P1, no partial state, recovery when space is freed. |
| K22 | DB deleted or corrupted | Restore-from-Blob runbook. Supervisor reconciles against the mock broker. |
| K23 | Caddy stopped | External probe and watchdog P1 within 2 minutes. systemd restarts Caddy. |
| K24 | 10 alerts in 50 ms (3 for the same symbol) | One entry per symbol; max-open and capital caps hold. |

**Live drills on the production VM.** Weekends or after 16:00 IST only, in paper mode, announced in Telegram first:
- (a) `systemctl restart bastrade` while sending TradingView test alerts from an allowlisted drill window (depends on the off-hours replay mode from the testing research)
- (b) kill -9 the core
- (c) stop Caddy
- (d) the **real VM reboot** (the pending one)
- (e) pull the network for 2 minutes with `iptables` drop rules on egress to Angel
- (f) the restore drill from Blob

Record the time to recovery and the time to notify for each. Repeat (a), (b) and (d) after every R-batch merge.

---

## 7. Open questions for Prince (and the trader, where marked)

1. **Alert age limit (trader).** After a restart, how old can an alert be and still be acted on: 30 s, 60 s (proposed) or 120 s? Or should replays after a crash always be dropped and Prince notified?
2. **Orphan position policy.** If the broker shows a position BasTrade did not record, should it (a) place an SL at the symbol's SL% from the current LTP and alert (recommended), (b) flatten it immediately, or (c) alert only?
3. **Square-off time and order type (trader + the NSE decision).** Is 15:15 right, or 15:10 to leave room for re-pricing? If MARKET is banned for algo orders, what limit offset and re-price schedule is acceptable?
4. **CNC overnight protection.** Angel GTT orders, re-arming the SL and target at 09:15 each day (a gap-risk window), or keep CNC out of Live until this is built?
5. **Auto-minting the session at 08:45 with no click.** OK? (Check that this still fits Angel's current API terms.) Capital confirmation stays a manual click: confirm.
6. **Alert channel.** Telegram plus Healthchecks.io: OK? Should the trader also receive P1 alerts, or only Prince?
7. **Deploy window.** Hard-block core deploys between 08:40 and 15:40 IST on trading days, with `--force` only when flat?
8. **Backups.** Which Azure storage account and container? Who holds the encryption key? Should `.env` secrets be backed up (recommended: in a password manager or Key Vault, never in the same blob)?
9. **Go-live gate.** Agree that no symbol goes Live until R1–R3 are merged and drills K1–K18 pass?
10. **The shared box.** The trading daemon shares the VM with dev agents, cron jobs and other sites. Accept this for now with the systemd priority settings? Or later move the core to a small dedicated VM? (Angel's secondary static IP would allow that, and a warm standby, without re-registering.)
11. **The pending kernel reboot.** Which weekend slot? It doubles as drill (d).

---

Sources consulted for the external facts:
- [TradingView: About webhooks](https://www.tradingview.com/support/solutions/43000529348-about-webhooks): the 3 s timeout, the four source IPs, IPv4 only.
- [PickMyTrade: the 3-second limit](https://blog.pickmytrade.trade/why-your-tradingview-webhook-timeout-the-3-second-limit/): the 5xx-resend claim. Third-party and unverified.
- [SmartAPI forum: ordertag length](https://smartapi.angelone.in/smartapi/forum/post/17334): ordertag is accepted on placeOrder, up to 20 characters. Whether the order book echoes it is unverified.
- [SmartAPI forum: orders placed but status unknown](https://smartapi.angelone.in/smartapi/forum/topic/4264/orders-placed-but-status-unknown/1): reports of open orders missing from the order book, which is why §4.2.1 requires a grace window before concluding an order is absent.
- OpenAlgo `broker/angel/api/order_api.py`: the tag-and-look-up pattern, as reported by the landscape research. Not read directly for this audit.
