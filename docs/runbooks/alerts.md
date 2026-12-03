# Runbook: alerts to Prince's phone (Telegram + Healthchecks.io)

Wave 2 R4 (audit 05 R10, R21, R26 and §4.6). This runbook covers how BasTrade tells Prince that
something needs attention, how to switch alerting on, and what to do about each alert.

**The Angel login stays manual (`AUTO_MINT_SESSION=0`).** That makes the 09:10 `no_session` page the
most important message in this system: if nobody presses Generate Session, every alert that day is
skipped.

## 1. What is in place

| Channel | What it is for | How it reaches the phone |
|---|---|---|
| **Telegram P1** | Every `alert:P1:<kind>` the core raises (session, feeds, square-off, exit watchdog, supervisor, …) | A loud Telegram message from the core |
| **Telegram INFO** | "Core started", "backlog cleared", "database writable again", the daily digest | A silent Telegram message |
| **P2** | Lesser notes (`alert:P2:<kind>`): stale alerts, manual orders, feed subscription problems, … | **Never sent on its own.** It is listed in the 15:45 digest. |
| **Daily digest** | 15:45 IST on trading days: trades, P&L, skips by reason, P2s, P1s, open positions, tomorrow's checklist | A silent Telegram message |
| **Healthchecks.io** | A dead-man's switch: the core pings it every minute while healthy | If the pings **stop** (core, VM or network dead) or turn to `/fail`, Healthchecks.io alerts through its own integrations (set it up with Telegram and email) |
| **On-VM watchdog** (template) | `bastrade-watchdog.timer` checks `/health/live` and `/health/ready` every 15 s | It restarts a hung core and sends its own Telegram message; this works even when the core is dead |
| **OnFailure** (template) | systemd gave up restarting a unit (a crash loop) | `bastrade-alert@.service` sends one Telegram message |

Every alert is also an audit row, and the dashboard's Activity log shows it in the same words
(web/app/lib/trader-labels.ts). A Telegram message is a pointer to that row: it carries the audit id
(`#1234`) and a short trace id (`t:9X2KQ7ZP`).

### How a message is built

```
ACT BY HAND · BasTrade P1                  ← ACT BY HAND / URGENT / WARNING / NOTE ([dev] on a non-prod box)
Square-off gave up                         ← the trader label
RELIANCE · position 7                      ← symbol / contract / position (· paper)
The square-off failed 3 times. …           ← what it means
Do this: Close it by hand in the Angel …   ← what to do
attempts: 3                                ← a few safe details
squareoff_gave_up · #1234 · t:9X2KQ7ZP · 14:58 IST
```

**ACT BY HAND** means the system has stopped trying, and only a person can fix it now. These kinds
are never folded into a summary. They are `squareoff_gave_up`, `stop_gap_flatten_exhausted` and
`exit_reprice_exhausted` (the dashboard's "act by hand" protection state), plus every urgent label
whose action says to close the position by hand or place your own stop.

Messages never contain tokens, the webhook secret or a raw alert body. Only a short list of
detail fields is shown, every value is HTML-escaped, and anything shaped like a token is removed.

### Dedupe, bursts, retries

- **Dedupe.** One message per kind + symbol + position every 10 minutes (`NOTIFY_DEDUPE_MIN`). A
  repeat inside that window is counted, and the next message for the same key says
  "repeated N× since the last message".
- **Once a day.** `no_session`, `calendar_coverage_low`, `capital_not_confirmed`,
  `session_mint_attempts_exhausted` and `session_remint_exhausted` go out at most once a day. This
  holds across restarts, because what was delivered is stored in the `notify_sent` table.
- **Bursts.** When more than 5 messages are waiting (`NOTIFY_BURST`), the non-urgent P1s are
  collapsed into one summary. ACT BY HAND messages still go out one by one, first.
- **Rate cap.** At most one message every 1.1 s (`NOTIFY_MIN_INTERVAL_MS`). Telegram allows about one
  message per second per chat.
- **Telegram down.** Messages are retried with backoff (1 s up to 60 s; a 429's `retry_after` is
  honoured). Up to 200 messages are buffered (`NOTIFY_QUEUE_MAX`). A full buffer first collapses the
  burst into a summary; only then is the oldest non-urgent message dropped. The next delivered
  message says how many were dropped. **Trading is never blocked or slowed.** Measured: webhook→200
  stayed at p50 ≈3.5 ms while Telegram was slow and failing with a 300-alert backlog
  (tests/e2e/alerting.e2e.test.ts).
- **A restart.** The audit-log cursor is stored (`notify_state`), and it stays below any message not
  yet delivered, so a crash loses nothing. Rows older than 6 h at catch-up are skipped, and one
  message says how many.
- **Bad token, blocked bot, unknown chat.** The core logs `notify_telegram_config_error` and
  retries every 5 minutes, so it recovers by itself once the problem is fixed. A half-set config at
  boot raises P1 `alerting_misconfigured`, which shows in the dashboard.

## 2. Switching it on (Prince)

Do this outside market hours. A core restart is needed.

### 2.1 Telegram bot and chat id

1. In Telegram, open **@BotFather** → `/newbot` → pick a name (e.g. "BasTrade Alerts") and a
   username ending in `bot`. BotFather replies with the **bot token** (`123456789:AA…`). Treat it
   like a password.
2. Open a chat with your new bot and send it `/start`. A bot cannot message you until you do this.
   If the trader should get the alerts too, either have him do the same and use a group (step 3),
   or create a group, add the bot and both of you, and send a message in the group.
3. Get the **chat id**. In a browser on your laptop (not in a script on the VM), open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and read `result[…].message.chat.id`. It is a
   positive number for a private chat, or a negative one (`-100…`) for a group.

### 2.2 Healthchecks.io (the dead-man's switch)

1. Sign up at https://healthchecks.io (the free tier is enough) and create a check named
   **"BasTrade core"**.
2. **Schedule: Simple**, **Period = 1 minute** (matches `HEALTHCHECKS_INTERVAL_S=60`), **Grace = 2
   minutes**. The core pings all day, not only in market hours (liveness only outside them), so a
   simple period is right. A dead core or VM is detected within 3 minutes. Two minutes of grace still
   absorbs a restart: the drain is at most about 25 s, the core sends `/start` at boot and its first
   check 10 s later.
3. **Integrations:** add **Telegram** (Healthchecks.io's own bot; follow its link and pick your chat)
   and **email**. This is the channel that still works when the VM itself is dead.
4. Copy the check's **ping URL** (`https://hc-ping.com/<uuid>`). It is a capability: anyone with it
   can ping the check. Keep it in `.env` only.

What Healthchecks.io sees:

| When | Ping |
|---|---|
| Boot | `POST <url>/start` with body `core boot · prod` |
| Every minute, market hours (09:15–15:30 on NSE trading days) | `<url>` when ready; `<url>/fail` with the reasons (`no_session`, `feed_down`, `feed_stale`, `supervisor_stale`, `inbox_backlog`, `worker_not_started`, `db_unwritable`, …) when not |
| Every minute, outside market hours | `<url>` while the process answers and the DB takes writes (liveness only) |
| During a drain (deploy / SIGTERM) | nothing (a planned restart must not page; the grace covers it) |

Healthchecks.io goes **down** (and alerts) after 1 + 2 minutes without a ping, and at once on a
`/fail`.

### 2.3 .env and restart

Add the following to the core's env file (today the `.env` in the core's working directory, i.e.
the unit's `WorkingDirectory`; after R5, `<root>/shared/.env`), then restart the core **outside
market hours**:

```
TELEGRAM_BOT_TOKEN=123456789:AA…            # from @BotFather
TELEGRAM_CHAT_ID=987654321                  # from getUpdates
HEALTHCHECKS_PING_URL=https://hc-ping.com/<uuid>
```

The journal should then show `alerting_started {"telegram":true,"healthchecks":true}`, and within a
few seconds a silent "BasTrade core started" message arrives.

### 2.4 Test it (one message)

```
cd <the core's working directory>   # the directory whose .env has the TELEGRAM_* values
bun scripts/notify-test.ts --i-mean-it --healthchecks
```

This sends exactly one Telegram message ("BasTrade test message") and one Healthchecks.io success
ping. On the production instance (`BASTRADE_INSTANCE` unset counts as prod) it is **refused
without `--i-mean-it`**. Development tooling never runs it.

## 3. Settings (env)

| Variable | Default | Meaning |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | unset | Bot token from @BotFather. Telegram is on only with BOTH this and the chat id. |
| `TELEGRAM_CHAT_ID` | unset | Numeric chat id (negative for a group) or `@channel`. |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Only for tests and mocks. |
| `HEALTHCHECKS_PING_URL` | unset | `https://hc-ping.com/<uuid>`. https only. |
| `HEALTHCHECKS_INTERVAL_S` | 60 | Seconds between pings (minimum 30). Match the check's Period. |
| `NOTIFY_DEDUPE_MIN` | 10 | The same kind + symbol at most once per window. |
| `NOTIFY_BURST` | 5 | More messages waiting than this → one summary. |
| `NOTIFY_QUEUE_MAX` | 200 | The bounded buffer while Telegram is unreachable. |
| `NOTIFY_MIN_INTERVAL_MS` | 1100 | The global rate cap. |
| `NOTIFY_POLL_MS` | 2000 | How often new alert rows are picked up. |
| `INBOX_BACKLOG_ALERT_S` | 120 | Oldest `received` inbox row older than this → P1 `inbox_backlog_stale`, and `/health/ready` fails. Keep it above `MAX_ALERT_AGE_S` (60). |
| `INBOX_PROCESSING_ALERT_S` | 300 | The same for the oldest `processing` row. |
| `HEALTH_FEED_FRESH_S` | 60 | In market hours the newest tick must be younger than this (checked from 2 min after the open). |
| `DIGEST_AT` | 15:45 | IST time of the daily digest (trading days only). |
| `CAPITAL_ALERT_AT` | 09:10 | IST time of the P1 when today's capital is still unconfirmed (with `no_session`: one morning moment; 09:05 would race a confirm made at 09:05). |
| `CAPITAL_ALERT_UNTIL` | 15:30 | No capital P1 at or after this IST time (the NSE close). |
| `HEALTH_FEED_GRACE_S` | 120 | No feed-freshness check until this long after the session open. |
| `SUPERVISOR_STALE_S` | 60 | In market hours with a session, no good supervisor pass for this long → P1 `supervisor_stale`, and `/health/ready` and Healthchecks fail. |
| `TRACE_PRUNE_AT` | 16:00 | IST time of the daily trace-retention prune. |
| `TRACE_PRUNE_BLOCKED_IST` | 09:00-16:00 | IST window in which a boot does not prune (start < end). |

Every exchange-hour constant R4 uses is one of these settings: the digest time, the capital window,
the feed grace and the trace prune schedule. The digest's checklist times come from
`NO_SESSION_ALERT_AT`, `CAPITAL_ALERT_AT` and `AUTO_MINT_AT`, and market hours come from the core's
trading window (the watchdog reads the core's own `marketHours`). The values above are the NSE
defaults; a longer session (MCX) passes its own.

**Validation.** A well-formed but wrong value never silently switches a page off. It falls back to the
default and raises `alerting_misconfigured`, which shows in the dashboard:
- `CAPITAL_ALERT_UNTIL` ≤ `CAPITAL_ALERT_AT` → 09:10–15:30.
- `NO_SESSION_ALERT_AT` after the 09:15 open, or before max(`AUTO_MINT_AT`, 08:00) → 09:10. An early
  page would come at night and use up the day's no-session page.
- Caps: `INBOX_BACKLOG_ALERT_S`, `HEALTH_FEED_FRESH_S` and `SUPERVISOR_STALE_S` ≤ 900 s;
  `HEALTH_FEED_GRACE_S` and `INBOX_PROCESSING_ALERT_S` ≤ 1800 s.
- `INBOX_BACKLOG_ALERT_S` must be above `MAX_ALERT_AGE_S`.
- `TRACE_PRUNE_AT` inside the no-prune window → 16:00, or the window's end when the window contains
  16:00. A prune that would still fire inside the window is deferred to the window's end.

The sim guard (src/sim/guard.ts) refuses every `TELEGRAM_*` and `HEALTHCHECKS*` variable, so a
practice session can never page. The test suite's network guard blocks api.telegram.org,
hc-ping.com and healthchecks.io.

## 4. Alerts and what to do

The words and the "what to do" for **every** kind live in ONE place,
[`web/app/lib/trader-labels.ts`](../../web/app/lib/trader-labels.ts) (`ALERT_LABELS`). Telegram
and the dashboard both read that file, and the catalogue test fails if a kind the core emits has no
label there. The required pages:

| Kind | When | Do this |
|---|---|---|
| `no_session` | 09:10 IST on a trading day, no Angel session today | **Press Generate Session on Setup now.** Until then every alert is skipped. |
| `capital_not_confirmed` | 09:10 IST, an enabled symbol, capital not confirmed | Confirm today's capital on Setup. |
| `boot_not_ready` | The core is taking alerts but has not started deciding them 60 s after boot | Tell Prince (check `journalctl -u bastrade`). |
| `scrip_master_stale` | The instrument list did not download; yesterday's copy is in use | Usually harmless for equity; tell Prince. |
| `fired_at_skew` | Three alerts in a row looked late only by TradingView's time stamp | The clock or TradingView's queue is off; tell Prince. |
| `inbox_backlog_stale` | Alerts waiting in the inbox longer than 120 s (or one `processing` > 300 s) | Check Home → System health; if it does not clear in minutes, tell Prince. A silent "backlog cleared" follows. |
| `squareoff_gave_up` | **ACT BY HAND.** The square-off failed 3 times | Close it by hand in the Angel app before Angel's cut-off. |
| `stop_gap_flatten_exhausted` | **ACT BY HAND.** The price jumped past the stop and every exit failed | Close by hand / place your own stop. |
| `exit_reprice_exhausted` | **ACT BY HAND.** An exit was repriced the maximum times and is still not filled | Close by hand before the cut-off (equity 15:10, F&O 15:20). |
| `calendar_coverage_low` | The NSE holiday list ends within 30 days (once a day) | Add next year's holidays to `NSE_HOLIDAYS`, set `NSE_CALENDAR_COMPLETE_UNTIL`, restart. |
| `ltp_no_ticks` / `ltp_symbol_stale` / `order_updates_down` / `feed_handshake_rejected` | The feed watchdogs | Watch Home → System health; tell Prince if it does not recover. |
| `fut_margin_unavailable` / `margin_refresh_failed` | No usable Angel margin figure for a futures contract | Futures skip until it returns; check Home → System health (margin). |
| `process_crash` | An uncaught error or rejection; the core drains and restarts | Wait for "core started"; tell Prince. |
| `boot_fatal` | The boot could not finish (e.g. no instrument list at all); the core exits and systemd restarts it. Deduped across restarts, so a crash loop does not flood | Check positions in the Angel app; tell Prince. |
| `db_unwritable` | The DB stopped taking writes (sent directly, since no audit row can be written) | Check positions in the Angel app; tell Prince. |
| `alerting_misconfigured` | A half-set or malformed `TELEGRAM_*` / `HEALTHCHECKS_PING_URL` at boot (dashboard only) | Fix `.env` and restart. |

Watchdog and systemd messages (sent without the core):

| Message | Meaning | Do this |
|---|---|---|
| `maintenance_stale` (watchdog) | The maintenance flag (`$R/shared/MAINTENANCE`, the release root's; `deploy.md` §7) has been on for more than `BASTRADE_MAINTENANCE_MAX_MIN` / `MAINTENANCE_MAX_MIN` (default 30) min; re-paged every 10 min. A flag whose `pid=` is dead on this host (kill -9, OOM, SSH drop) is ignored instead | If no deploy or migration is running, remove the flag. |
| `core_unresponsive` (watchdog) | `/health/live` failed 3× in a row; the watchdog restarted the core (at most every 5 min) | Watch for "core started"; check open positions in the Angel app if it repeats. |
| `core_not_ready` (watchdog) | In market hours `/health/ready` fails (the reasons are listed) | As for the reason (e.g. `no_session` → Generate Session). |
| `unit_failed` (OnFailure) | systemd stopped restarting `bastrade.service` (crash loop) | Check positions in the Angel app; tell Prince (`journalctl -u bastrade -n 200`). |

## 5. Health endpoints

| Endpoint | Who | Answer |
|---|---|---|
| `/health` | Caddy, the dashboard, tv-emulate, current monitors | **Unchanged.** Always 200; `ready` = the worker started once (it never flips back). |
| `/health/live` | Public (through Caddy) | 200 `{"ok":true}` when the process answers, the DB reads and the last write probe succeeded; otherwise 503 `{"ok":false}`. No details. |
| `/health/ready` | Loopback only (a loopback peer with no `X-Forwarded-For`; Caddy always adds one), or a dashboard session cookie; 403 otherwise | The full report; **`ready` reflects reality**. 200 when ready, 503 when not. Reasons: `draining`, `worker_not_started`, `inbox_backlog`, `inbox_processing_stuck`, `db_unreadable`, `db_unwritable`; in market hours `no_session` and `feed_stale`. Warnings (no flip, each pages on its own): `order_updates_down`, `scrip_master_stale`, `calendar_coverage_low`. Checks: worker, inbox (counts + oldest ages), session, feeds (newest tick age, order updates), DB probe, scrip master age, calendar coverage, margin cache. |

```
curl -s http://127.0.0.1:8080/health/ready | jq        # on the VM
```

R5's deploy health gate already reads `/health/ready` this way: 200 = ready, 503 = not ready.

## 6. Daily digest (15:45 IST)

Sent silently on NSE trading days only (the shared calendar), once a day, even across a restart.
It contains: live and paper trades with P&L (target/stop counts), the halt flags, whether capital was
confirmed, the reasons alerts were not traded (coalesced reject rows counted in full), the day's
P2 notes and P1 alerts, anything still open, and tomorrow's checklist (the next trading day, "Press
Generate Session before 09:10", "Confirm the capital before 09:10", overnight positions, and
calendar coverage).

## 7. Journal hygiene

The unauthenticated webhook reject lines (`webhook_invalid_json`, `webhook_payload_too_large`,
`webhook_invalid_strategy_id`, and the bad-secret `webhook_decision`) are sampled: the first 5 per
reason per minute, then one `log_sampled {key, suppressed}` line. A junk flood cannot fill the
journal. The metrics counters and the coalesced reject audit rows still count every request.

## 8. systemd templates (for R5 to install; R4 installs nothing)

The `.service` files are rendered from `deploy/systemd/*.service.in` for the production user and
root: each release carries them in `$R/releases/<name>/units/` (`deploy.md` §9). Install those, never
the templates.

| File | Install to | Purpose |
|---|---|---|
| `units/bastrade-alert@.service` (template `deploy/systemd/bastrade-alert@.service.in`) | `/etc/systemd/system/` | OnFailure handler: `scripts/notify-unit-failed.ts %i` |
| `units/bastrade.service.d/r4-alerting.conf` (copied from `deploy/systemd/`) | `/etc/systemd/system/bastrade.service.d/` | `OnFailure=bastrade-alert@%n.service`; the opt-in sd_notify watchdog (commented out) |
| `units/bastrade-web.service.d/r4-alerting.conf` (copied from `deploy/systemd/`) | `/etc/systemd/system/bastrade-web.service.d/` | `OnFailure=` for the dashboard |
| `units/bastrade-watchdog.service` + `.timer` (template `deploy/systemd/bastrade-watchdog.service.in`) | `/etc/systemd/system/`; `systemctl enable --now bastrade-watchdog.timer` | The 15 s on-VM watchdog (`scripts/health-watchdog.ts`) |

Notes for R5:
- The templates use R5's final layout: `@ROOT@/current` (the pinned `runtime/bun` inside each
  release), `@ROOT@/shared/.env`, `User=@USER@`, `Environment=BASTRADE_ROOT=@ROOT@` and
  `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`; `scripts/ops/render-units.ts` fills in the root and user.
  The watchdog finds the maintenance flag through `BASTRADE_ROOT`, the same root and the same
  function as the deploy tools (`scripts/ops/lib/root.ts`); `health-watchdog.ts
  --print-maintenance-file` prints the file it obeys. The alert unit is sandboxed like R5's units
  (`ProtectSystem=strict`, `ProtectHome=read-only`, `NoNewPrivileges`). The watchdog keeps sudo
  working, so it has no `NoNewPrivileges` and no `ProtectSystem=strict`.
- R5's runbook installs `bastrade.service.d/r4-alerting.conf` for `OnFailure=`; R5's unit keeps its
  own OnFailure commented out, so there is one source.
- **OnFailure only fires when the start limit can trip.** The core unit needs
  `StartLimitIntervalSec=300`, `StartLimitBurst=10`, `Restart=always` and `RestartSec=2`
  (audit 05 §4.8). Today's `RestartSec=3s` with 5 starts per 10 s never trips.
- The watchdog runs as the production user (`User=`) and restarts through
  `sudo -n systemctl restart bastrade.service`, the same sudoers rule as the deployer.
- The optional sd_notify watchdog: uncomment `Type=notify`, `NotifyAccess=all` and `WatchdogSec=60`
  together. The core then sends `READY=1` once it listens and `WATCHDOG=1` every 30 s from its event
  loop (src/notify/sdNotify.ts, via `systemd-notify`; systemd 255 on this VM). With none of them
  set, nothing changes.
- R5's ops alerts (`auditAlertSink`) write `alert:P1:<kind>` rows, which R4's audit tail sends
  automatically. Give their kinds labels in web/app/lib/trader-labels.ts so the phone shows words,
  not codes.

## 9. Troubleshooting

| Symptom | Check |
|---|---|
| No "core started" after a restart | `journalctl -u bastrade | grep alerting_` shows `telegram:false` → the env vars are missing or malformed (also P1 `alerting_misconfigured` in the dashboard). |
| `notify_telegram_config_error 401` | Wrong bot token. |
| `… 403 bot was blocked` / `chat not found` | Send `/start` to the bot again (or re-add it to the group); the core retries every 5 min. |
| `notify_send_failed` repeating | Telegram unreachable from the VM; messages are buffered and retried. |
| Healthchecks.io "down" but the core looks fine | `curl -s 127.0.0.1:8080/health/ready` for the reasons (in market hours a missing session or a stale feed counts as unhealthy); `healthchecks_ping_failed` in the journal means the VM cannot reach hc-ping.com. |
