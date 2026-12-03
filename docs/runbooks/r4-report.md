# Wave 2 R4 report: telling Prince (Telegram alerts + Healthchecks.io)

Branch `feat/v2-r4`, from `feat/v2` 86da032, with `feat/v2` 23a91b2 (the sim's inert FUTIDX row)
merged in at **4a7eb41**. Not pushed.

Scope: audit 05 R10, R21 and R26, plus the R2 review's mandatory monitoring notes. Operator guide:
[`docs/runbooks/alerts.md`](alerts.md).

## 1. Results

| Check | Result |
|---|---|
| `bunx tsc --noEmit` | clean |
| `bun test` from the root, run 1 (after the merge) | **2511 pass, 0 fail** |
| `bun test` from the root, run 2 (after the merge) | **2511 pass, 0 fail** |
| Equity golden day `bun scripts/sim-run.ts` (after the merge) | **PASS**. All 20 sections pass. P1s raised: `order_updates_down` ×1 and `squareoff_cancel_unproven` ×1, both injected by their scenarios. Unexplained P1s: none. Required P1s that never fired: none. R4 raised no P1s of its own. |
| The sim guard | Still refuses every `TELEGRAM_*` and `HEALTHCHECKS*` variable. Its test now names R4's exact variables. |

Before the merge, `feat/v2` 86da032 already failed the golden day and `tests/sim/simRun.e2e.test.ts`
on one `scrip_master_refresh_failed` P1 (the sim master had no FUTIDX rows). That is fixed by
23a91b2, which is merged here.

Safety: the work never contacted Telegram, Healthchecks.io, Angel, production or ports
:8080 / :3000 / :8787. The tests use local mock servers on OS-picked ports, and the network guard now
blocks `*.telegram.org`, `hc-ping.com` and `*.healthchecks.io`. No real token is in the repo, and
`.env`, systemd and Caddy were not touched. The scripts that would reach real services
(`notify-test`, `notify-unit-failed`, `health-watchdog`) were never run.

### 1.1 Webhook latency A/B (tests/e2e/alerting.e2e.test.ts)

Setup: the production wiring (`wireApp` + `startAlerting`) on a file DB with WAL and
`synchronous=FULL`. Webhook→200 is measured in process, 150 alerts per run.

- **A:** alerting off.
- **B:** alerting on, with the mock Telegram slow (300 ms) **and** failing (500), a 300-alert backlog
  being collapsed and retried, and the same P1 trickle as A (one P1 every 50 ms).

| Run | A: p50 | A: p95 | B: p50 | B: p95 |
|---|---|---|---|---|
| 1 | 3.59 ms | 5.91 ms | 3.47 ms | 6.92 ms |
| 2 | 3.66 ms | 7.55 ms | 3.44 ms | 8.15 ms |
| 3 | 3.49 ms | 6.36 ms | 3.50 ms | 7.26 ms |
| 4 (final code) | 3.62 ms | 7.31 ms | 3.75 ms | 7.34 ms |

Webhook→200 latency is unchanged. The differences are within the VM's disk noise; the intake fsync
dominates.

## 2. What was built

| Area | Files | Notes |
|---|---|---|
| Central notifier | `src/notify/notifier.ts`, `telegram.ts`, `format.ts`, `labels.ts`, `store.ts` | See the rules below. |
| Audit tail | `src/notify/auditTail.ts` | See below. |
| Health model + endpoints | `src/notify/health.ts` (mounted in `src/bootstrap.ts`) | See below. |
| Healthchecks.io | `src/notify/healthchecks.ts` | See below. |
| Health monitor | `src/notify/monitor.ts` | The pages no existing emitter raised. |
| Daily digest | `src/notify/digest.ts` | 15:45 IST on trading days. |
| Wiring | `src/notify/wiring.ts`, R4 blocks in `src/index.ts` | See below. |
| Journal hygiene | `src/observability/logSampler.ts`, `src/server/webhook.ts` | See below. |
| Optional sd_notify | `src/notify/sdNotify.ts` | See below. |
| Operator scripts | `scripts/notify-test.ts`, `scripts/notify-unit-failed.ts`, `scripts/health-watchdog.ts`; logic in `src/notify/oneShot.ts` and `watchdogCheck.ts` | Never run by the build. |
| systemd templates (for R5) | `deploy/systemd/bastrade-alert@.service`, `bastrade-watchdog.service`, `bastrade-watchdog.timer`, `bastrade.service.d/r4-alerting.conf`, `bastrade-web.service.d/r4-alerting.conf` | Never installed. |
| Labels | `web/app/lib/trader-labels.ts` (+6 entries) | One source of truth for the dashboard and Telegram. |
| Schema | `src/store/schema.sql` | New tables: `notify_state`, `notify_sent`, `health_probe` (created on old DBs by `CREATE TABLE IF NOT EXISTS`). |
| Docs | `docs/runbooks/alerts.md` | The operator guide. |

**Notifier rules:**
- A P1 is sent loud, once per kind + symbol + position per 10 minutes.
- The day-level kinds go once a day, even across a restart: `no_session`, `calendar_coverage_low`,
  `capital_not_confirmed`, `session_mint_attempts_exhausted` and `session_remint_exhausted`.
- A P2 is never sent on its own; it goes into the digest. INFO messages are silent.
- When more than 5 messages are waiting, the non-urgent P1s collapse into one summary. ACT BY HAND
  messages are never collapsed and go first.
- Global rate cap: one message per 1.1 s.
- Retries back off from 1 s to 60 s and honour a 429's `retry_after`. A configuration error
  (bad token, blocked bot, unknown chat) is retried every 5 min. An HTML parse error is resent once as
  plain text.
- The buffer is bounded at 200. A full buffer collapses the burst before dropping anything, and the
  next delivered message says how many were dropped.
- `notify()` is synchronous and O(1)-ish; all sending happens on the notifier's own timers.

**Message:** the label, the subject, the meaning and "Do this:" come from the trader labels. Then a
few safe payload fields (escaped, token-shaped strings scrubbed). Then `kind · #auditId · t:<last 8 of
trace id> · HH:MM IST`. A non-production box adds a `[dev]` tag.

**Audit tail:** every `alert:P1|P2:<kind>` row, from any emitter and any process (index.ts `p1`, the
bootstrap sink, the watchdogs, the supervisor, `p1Once`, direct appends, R5's ops scripts).
- It polls every 2 s by PK range, at most 2000 ids per poll.
- Its cursor is persisted below any message not yet delivered, so a restart re-reads exactly what
  was still owed.
- The cursor is written only when alert rows were handed over or a delivery moved it, else once a
  minute.
- First boot ever: it starts at the newest row (no history blast). Rows more than 6 h old at a
  catch-up are skipped, with one message saying how many.
- It runs only when Telegram is configured.

**Health endpoints:**
- `/health` is unchanged.
- `/health/live` is public and returns only `{ok}`.
- `/health/ready` is for a loopback caller with no proxy headers, or a dashboard session; anyone else
  gets 403. It returns 200 when ready and 503 when not. `ready` flips back to false on:
  `draining`, `worker_not_started`, `inbox_backlog`, `inbox_processing_stuck`, `db_unreadable`,
  `db_unwritable`, and in market hours `no_session` and `feed_stale`.
- It also reports these warnings: `order_updates_down`, `scrip_master_stale`, `calendar_coverage_low`.
- Its checks: worker, inbox counts and oldest ages, session, feeds, the DB probe, scrip-master age,
  calendar coverage, and the margin cache.

**Healthchecks.io:**
- `POST <url>/start` at boot.
- Every 60 s: `<url>` when healthy, or `<url>/fail` with the reasons as the body.
- Healthy in market hours means fully ready. Outside market hours it means liveness only.
- During a drain it sends nothing, so a planned restart does not page.

**Health monitor:**
- `inbox_backlog_stale`: the oldest 'received' row is older than 120 s, or the oldest 'processing'
  row older than 300 s. Paged once per episode, re-paged every 10 min while it lasts, and a silent
  "backlog cleared" when it ends.
- `capital_not_confirmed` at 09:10 IST.
- `db_unwritable`: the write probe runs once a minute; this page goes directly to the notifier,
  because no audit row can be written.

**Daily digest:** trades and P&L (live and paper apart), skips by reason (coalesced reject rows
counted in full), the day's P2s and P1s, anything still open, and tomorrow's checklist. Sent once a
day.

**Wiring:**
- `startAlerting()` starts before the listener, so `boot_not_ready` and `scrip_master_stale` page too.
- The drain stops the monitor, digest and pinger first, then does a final tail poll and a bounded
  3 s Telegram flush.
- R26: `uncaughtException` / `unhandledRejection` page `process_crash`, then run the bounded drain
  and exit 1.
- A fatal boot pages `boot_fatal` before the exit; it is deduped across restarts.
- A silent "core started" when the worker starts.

**Journal hygiene:** the unauthenticated reject log lines are capped at 5 per reason per minute,
then one `log_sampled` summary. Metrics and the coalesced reject audit rows still count every
request.

**Optional sd_notify:** active only under systemd with `NOTIFY_SOCKET`. `READY=1` is sent after the
listener is up; `WATCHDOG=1` every `WatchdogSec/2` from the event loop, via `systemd-notify`.

## 3. Required pages: where each is proven

| Page | Emitter | Proven by |
|---|---|---|
| `no_session` at 09:10 IST | the real SessionManager inside `wireApp` | notify.pages, alerting.e2e |
| `boot_not_ready` | the real `listenFirstBoot` timer | notify.pages |
| `scrip_master_stale` | the real `loadInstrumentResolver` stale-cache fallback | notify.pages |
| `fired_at_skew` | the real alert worker (3 webhooks with an old `firedAt`) | notify.pages |
| inbox backlog age | the real HealthMonitor | notify.pages, notify.monitor |
| `calendar_coverage_low` (daily, a restart included) | the real SquareOffWatchdog | notify.pages |
| `squareoff_gave_up`, `stop_gap_flatten_exhausted`, `exit_reprice_exhausted` (ACT BY HAND) | rows exactly as their sinks write them | notify.pages |
| feed watchdogs: `ltp_no_ticks`, `ltp_symbol_stale`, `order_updates_down`, `feed_handshake_rejected` | rows as the bootstrap alert sink writes them | notify.pages |
| `fut_margin_unavailable`, `margin_refresh_failed` | rows as their emitters write them | notify.pages |
| `capital_not_confirmed` | the real HealthMonitor | notify.pages |
| a label for every emitted kind | a scan of `src/` | notify.catalogue |

## 4. Test table (R4's tests; all pass)

| File | Tests | What it proves |
|---|---|---|
| `tests/unit/networkGuard.test.ts` (extended) | 81 | Telegram and Healthchecks hosts are blocked in tests |
| `tests/unit/alertingConfig.test.ts` | 8 | env parsing; a half-set or malformed config is a problem, never silent; the token is never echoed |
| `tests/integration/notify.telegram.test.ts` | 8 | sendMessage shape; retry (5xx, 429 + retry_after, refused, timeout); parse error; config error (401/403/chat not found); the token never leaks; clipped at 4096 |
| `tests/unit/notify.notifier.test.ts` | 18 | dedupe + repeat count; merge while pending; daily kinds; persisted delivered-at survives a restart; P2 never sent; INFO silent; burst summary with ACT BY HAND first; rate cap; retry; config error; parse error; bounded buffer + drop note; collapse before drop; disabled = no-op; notify() < 50 µs |
| `tests/unit/notify.format.test.ts` | 15 | escaping; ACT BY HAND kinds; layout; `[dev]` tag; safe details + scrubbing; subjects, dedupe keys and windows; summaries |
| `tests/integration/notify.auditTail.test.ts` | 9 | first boot at the newest row; P1/P2 hand-over; trace id; bad payload; restart re-reads undelivered rows; lookback skip + info; bounded batches; restored-DB re-anchor; cursor writes throttled; `notify_sent` store |
| `tests/integration/health.ready.test.ts` | 18 | ready reflects reality (worker, backlog, processing, drain, market-hours session/feed + grace, DB probe); heartbeat; HTTP live/ready; proxy refused unless authed; `/health` unchanged |
| `tests/integration/notify.healthchecks.test.ts` | 5 | `/start`, success, `/fail` with reasons, silent during a drain, failures survived, never blocks |
| `tests/integration/notify.monitor.test.ts` | 5 | backlog episode / re-page / resolved; processing stuck; capital page (and when silent); DB probe once a minute, direct P1 + recovery |
| `tests/integration/notify.digest.test.ts` | 7 | content in trader words; auto-login variant; escaping; tagged once; 15:45 once + late-boot catch-up; holidays; no second send after a restart |
| `tests/unit/notify.catalogue.test.ts` | 4 | every emitted kind has a label; the required pages have labels and actions |
| `tests/integration/notify.pages.test.ts` | 16 | every required page reaches the mock Telegram (§3) |
| `tests/integration/webhook.junkLogSampling.test.ts` | 3 | the sampler; a flood of 500 → a handful of log lines, metrics + audit count all |
| `tests/e2e/alerting.e2e.test.ts` | 1 | a core P1 → exactly one request; a repeat deduped; a 500 retried; latency A/B (§1.1) |
| `tests/unit/notify.ops.test.ts` | 7 | test message refused on prod without `--i-mean-it` and when unconfigured; the OnFailure text; watchdog restart / cooldown / page / recovery |
| `tests/unit/notify.templates.test.ts` | 5 | templates run existing scripts; OnFailure wiring; sd_notify stays opt-in; 15 s timer; no secrets |
| `tests/integration/notify.wiring.test.ts` | 3 | alerting off (no tail, the monitor still writes P1 rows); misconfiguration raises its P1; flush sends the last rows |
| `tests/sim/guard.test.ts` (extended), `tests/unit/db.test.ts` (updated) | 13 / 5 | R4's env names refused in the sim; the three new tables |

## 5. Commits (R4 only; TDD: each `test(r4)` commit precedes its `feat`/`fix`)

| Commit | Subject |
|---|---|
| `1224154` | test(r4): the network guard blocks Telegram and Healthchecks.io (failing) |
| `b8c9363` | fix(r4): block api.telegram.org, hc-ping.com and healthchecks.io in tests |
| `55bc292` | test(r4): alerting settings from the env (failing) |
| `9f92afd` | feat(r4): alertingConfigFromEnv |
| `1dac25e` | test(r4): Telegram sender, central Notifier and message format (failing) |
| `d7d2dd2` | test(r4): the audit tail with a restart-safe cursor (failing) |
| `e4aa572` | feat(r4): central Notifier + Telegram sender + audit tail |
| `3be0bbf` | test(r4): health endpoints, Healthchecks pinger, health monitor, digest (failing) |
| `ec246c5` | feat(r4): health model + routes, Healthchecks.io, health monitor, daily digest |
| `1cc0b77` | test(r4): every required page reaches the mock Telegram; the alert catalogue (failing) |
| `859a322` | feat(r4): wire alerting (bootstrap health routes, index.ts startAlerting, crash hooks, sd_notify, labels) |
| `560ac05` | test(r4): junk flood log sampling (failing) |
| `585ec19` | fix(r4): sample the unauthenticated webhook reject log lines |
| `45ff97c` | test(r4): e2e: one message per P1, dedupe, retry after a 500, latency A/B |
| `6b2ae4c` | test(r4): a burst larger than the buffer collapses instead of dropping (failing) |
| `388bf29` | fix(r4): collapse before dropping; the in-flight message is never collapsed or dropped |
| `32e6d25` | test(r4): test message, OnFailure page, watchdog decision; the sim guard covers R4's env names (failing) |
| `7eff093` | feat(r4): operator scripts (notify-test, notify-unit-failed, health-watchdog) |
| `480830b` | feat(r4): systemd templates for R5 (never installed) |
| `15d9a56` | docs(r4): runbooks/alerts.md |
| `2a5e4e2` | test(r4): schema tables; capital page at 09:10; probe once a minute; startAlerting (failing) |
| `53e94df` | fix(r4): capital page at 09:10, probe once a minute, no tail without Telegram, crash hooks after the drain, scrip-master age |
| `27e2032` | test(r4): digest tagged once; tail cursor writes throttled (failing) |
| `4381f63` | fix(r4): digest tagged once; tail cursor writes throttled; `boot_fatal` paged before the exit |
| `4a7eb41` | Merge branch 'feat/v2' into feat/v2-r4 (23a91b2: the sim's inert FUTIDX row) |

## 6. Env vars (all optional; nothing is sent until the Telegram pair is set)

| Variable | Default | Meaning |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | unset | Bot token from @BotFather. Needed together with the chat id. A malformed or half-set value raises P1 `alerting_misconfigured` (dashboard). |
| `TELEGRAM_CHAT_ID` | unset | A numeric chat id (negative for a group) or `@channel`. |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | For tests and mocks only. |
| `HEALTHCHECKS_PING_URL` | unset | `https://hc-ping.com/<uuid>`. https only (http only to a loopback mock). |
| `HEALTHCHECKS_INTERVAL_S` | 60 | Seconds between pings (minimum 30). Must match the check's Period. |
| `NOTIFY_DEDUPE_MIN` | 10 | The same kind + symbol + position at most once per window. |
| `NOTIFY_BURST` | 5 | More messages waiting than this → one summary. |
| `NOTIFY_QUEUE_MAX` | 200 | The bounded buffer while Telegram is unreachable. |
| `NOTIFY_MIN_INTERVAL_MS` | 1100 | The global rate cap. |
| `NOTIFY_POLL_MS` | 2000 | The audit tail's poll period. |
| `INBOX_BACKLOG_ALERT_S` | 120 | Oldest 'received' row older than this → P1 + `/health/ready` fails. Keep it above `MAX_ALERT_AGE_S` (60). |
| `INBOX_PROCESSING_ALERT_S` | 300 | The same for the oldest 'processing' row. |
| `HEALTH_FEED_FRESH_S` | 60 | In market hours the newest tick must be younger than this (checked from 2 min after the open). |
| `DIGEST_AT` | 15:45 | IST time of the daily digest (trading days only). |
| `CAPITAL_ALERT_AT` | 09:10 | IST time of the capital P1. |
| `CAPITAL_ALERT_UNTIL` | 15:30 | No capital P1 at or after this IST time (the NSE close). |
| `HEALTH_FEED_GRACE_S` | 120 | No feed-freshness check until this long after the session open. |
| `TRACE_PRUNE_AT` | 16:00 | IST time of the daily trace-retention prune. |
| `TRACE_PRUNE_BLOCKED_IST` | 09:00-16:00 | IST window in which a boot does not prune (start < end). |

Every exchange-hour constant R4 uses is one of these settings: the digest time, the capital window,
the feed grace and the trace prune schedule. The digest's checklist times come from
`NO_SESSION_ALERT_AT`, `CAPITAL_ALERT_AT` and `AUTO_MINT_AT`, and market hours come from the core's
trading window (the watchdog reads the core's own `marketHours`). The values above are the NSE
defaults; a longer session (MCX) passes its own.

## 7. Healthchecks.io check settings

Create one check named **"BasTrade core"**:

| Setting | Value | Why |
|---|---|---|
| **Schedule** | **Simple** (not Cron) | The core pings all day, every day: full readiness in market hours, liveness outside them. A fixed period is right, so no timezone applies. |
| **Period** | **1 minute** | Matches `HEALTHCHECKS_INTERVAL_S=60`. |
| **Grace** | **2 minutes** | Down within 3 min of the last ping (Period + Grace). A restart still fits: drain ≤ ~25 s, `/start` at boot, the first check 10 s later. |
| **Integrations** | Healthchecks.io's **Telegram** integration (pick Prince's chat) **and email** | This channel still works when the VM, the core or the network is dead. |

If a Cron schedule is ever preferred, `* * * * *` with timezone **Asia/Kolkata** and the same 2-minute
grace is equivalent.

Behaviour:
- The check goes **down** 1 + 2 minutes after the last ping, and **at once** on `/fail`.
- `/fail` happens only in market hours (09:15–15:30 on NSE trading days). Its body lists the reasons,
  e.g. `no_session`, `feed_stale`, `inbox_backlog`, `worker_not_started`, `db_unwritable`.

## 8. Prince's switch-on steps

Do these outside market hours; a core restart is needed. The detail is in `alerts.md` §2.

1. **Bot.** In Telegram, open **@BotFather**, send `/newbot`, and pick a name and a username ending in
   `bot`. Copy the token (`123456789:AA…`).
2. **Chat id.** Open a chat with the new bot and send `/start`. For a group, add the bot to it and
   send a message there. Then, in a browser on the laptop, open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and read `result[…].message.chat.id`. It is
   positive for a private chat and `-100…` for a group.
3. **Healthchecks.io.** Create the check exactly as in §7 and copy its ping URL.
4. **`.env`.** Add these to the core's env file (the `.env` in the core's working directory today;
   `<root>/shared/.env` after R5):
   ```
   TELEGRAM_BOT_TOKEN=123456789:AA…
   TELEGRAM_CHAT_ID=987654321
   HEALTHCHECKS_PING_URL=https://hc-ping.com/<uuid>
   ```
5. **Restart the core** outside market hours.
   - `journalctl -u bastrade | grep alerting_started` should show `{"telegram":true,"healthchecks":true}`.
   - A silent "BasTrade core started" message should arrive.
   - The Healthchecks.io check should turn green within a minute.
6. **Test message**, run from the core's working directory:
   ```
   bun scripts/notify-test.ts --i-mean-it --healthchecks
   ```
   It sends exactly one Telegram message and one Healthchecks.io success ping. On the production
   instance it is refused without `--i-mean-it`.

## 9. Decisions and deferred items

**Decisions taken (the lead may revisit):**
- **The capital P1 fires at 09:10, not the audit's 09:05.** At 09:05 it raced the morning confirm made
  at 09:05 itself (the golden day confirms at 09:05:02). 09:10 is also the moment of `no_session`, so
  there is one morning check. `CAPITAL_ALERT_AT` overrides it.
- **`/health` is unchanged**, including the `ready` that never flips back. The reality-tracking
  `ready` lives on `/health/ready`.
- **P2s never ping.** They are only listed in the daily digest.
- **An unhandled rejection or uncaught exception now pages `process_crash`, then drains and exits 1.**
  Bun already exited 1 on these; the page and the bounded drain are new.

**Deferred / not done:**
- **The web Vitest suite was not run.** `web/` dependencies are not installed in this worktree. The
  only web change is 6 added entries in `trader-labels.ts`.
- **The systemd templates are not installed** (R5's job). R5 needs:
  - a core unit whose start limit can trip (`StartLimitIntervalSec=300`, `StartLimitBurst=10`,
    `Restart=always`, `RestartSec=2`), or OnFailure never fires;
  - the template paths, now set to R5's final layout: `/home/prince/bastrade/{current,shared}`, the
    release's `runtime/bun`, `User=prince`, with R5's sandbox basics (agreed with R5; R5's runbook
    installs the drop-in and the sudoers line);
  - the sudoers rule for `systemctl restart bastrade.service` (the watchdog uses `sudo -n`).
  These answers were sent to R5.
- **R5's ops alert kinds need labels** in `web/app/lib/trader-labels.ts`. The audit tail already
  sends their rows, but without labels the phone shows raw codes. The catalogue test scans only
  `src/`.
- **The sd_notify watchdog is off by default.** `Type=notify`, `NotifyAccess=all` and `WatchdogSec=60`
  are commented out in the drop-in. It is untested under real systemd; only the spawn logic exists.
- **The operator scripts were never run** (`notify-test`, `notify-unit-failed`, `health-watchdog`),
  because each touches a real service. Their logic is tested through `oneShot.ts` and
  `watchdogCheck.ts`.
- **Not built:**
  - a second Healthchecks.io check pinged by the on-VM watchdog (audit §4.6 option);
  - two-way Telegram (`/status`, `/flatten`);
  - Azure Scheduled Events polling;
  - disk and backup alerts (R5).

## 10. Review round 1 (FIX_REQUIRED at 4a7eb41)

Fixed in `82302ac` (tests) and `4e3fd27` (fixes). Results: `bun test` 2548 pass / 0 fail; typecheck
clean; golden day PASS (20/20, P1s `order_updates_down` + `squareoff_cancel_unproven`, both expected;
none unexplained).

### Sweep of log-only failure paths in `src/` (HIGH-1)

**Converted to P1:**

| Path | Now |
|---|---|
| `index.ts` `reconciler_error` | `supervisor_failing`: 3 in a row or > 60 s without a good pass, market hours, once per episode, re-paged every 10 min |
| hung or failing pass | `supervisor_stale` (monitor P1, `/health/ready` and the heartbeat), market hours with a session |
| `bootstrap` `squareoff_error` / `exit_watchdog_error` / `paper_day_lapse_error` | P1 at most once per 10 min per kind |
| `lifecycle` `boot_optional_step_failed` | P1 |
| `lifecycle` drain worker / background timeout | `drain_timeout`, raised before the final flush |
| `orderPoller` `order_poller_error` | `order_poller_failing` (the same pager) |
| `webhook` `webhook_inbox_unavailable` / `webhook_settings_missing` | a direct, sampled P1 `webhook_inbox_unavailable` |

**Left as they are (already covered):**

| Path | Covered by |
|---|---|
| alertWorker `inbox_resolve_error`, `inbox_read_error`, `inbox_process_error`, `inbox_finish_error` | `inbox_backlog_stale` and `db_unwritable` |
| `webhook_place_failed` | the audit outcome rows, plus the supervisor's `entry_unresolved*` P1s |
| `session_mint_failed` | its own P1 |
| `session_swap_failed`, `boot_ltp_feed_failed`, `boot_order_updates_failed`, the `feed_*` warnings | the feed watchdog P1s and `feed_down` |
| `scrip_master_cache_write_failed`, `reject_tally_flush_failed`, `trace_flush_error` | the DB write probe, and R5's `disk_low` |
| `drain_step_error`, `drain_server_timeout` | not pages: shutdown housekeeping |
| `clock_*` | `fired_at_skew` covers the effect; an NTP P2 is deferred |
| recorder warnings | the recorders are optional and not on the trading path |

### Other findings

| Finding | Fix |
|---|---|
| MED-2 | The dedupe key falls back to lane / segment / stream / step / position ids, and uses `intentId` / `ordertag` / `brokerOrderId`. The subject lists the position symbols and ids; `deadline` is shown. |
| MED-3 | The watchdog acts only when the unit is active / activating / reloading, and does nothing while `/home/prince/bastrade/shared/MAINTENANCE` exists (path sent to R5). |
| LOW-1 | Day-level kinds key on the event's IST date. |
| LOW-2 | Windows compare event times (30 s slack). |
| LOW-3 | New reason `feed_down`: market hours, a session, symbols enabled, the feed not open and no fresh tick, past the grace. |
| LOW-4 | Healthchecks grace is 2 min; the first check is ≤ 10 s after `/start`. |
| LOW-5 | `INBOX_BACKLOG_ALERT_S` ≤ `MAX_ALERT_AGE_S` raises a problem and uses 2 × `MAX_ALERT_AGE_S`. |
| nit: catalogue | The scan also matches `this.alert("P1", …)`. |
| nit: labels | `capital_not_confirmed` / `db_unwritable` wording fixed; 7 new labels. |
| nit: bursts | `no_session` and `capital_not_confirmed` are never folded into a summary. |
| nit: crash loops | `core_started` is deduped (30 min, persisted). |
| nit: crash hook | e2e test on the real core (`tests/e2e/crashHook.e2e.test.ts`). |

New setting: `SUPERVISOR_STALE_S` (default 60).

## 11. Review round 2 (config gaps)

A well-formed wrong value silently switched a page off. Each now falls back to the default and
raises `alerting_misconfigured`:

| Setting | Check | Fallback |
|---|---|---|
| `CAPITAL_ALERT_UNTIL` | must be after `CAPITAL_ALERT_AT` | 09:10–15:30 |
| `NO_SESSION_ALERT_AT` | must not be after the 09:15 open (so also never past the 15:30 day end); checked in BOTH the session config and the alerting problems | 09:10 |
| `INBOX_BACKLOG_ALERT_S`, `HEALTH_FEED_FRESH_S`, `SUPERVISOR_STALE_S` | ≤ 900 s | the default |
| `HEALTH_FEED_GRACE_S`, `INBOX_PROCESSING_ALERT_S` | ≤ 1800 s | the default |
| `TRACE_PRUNE_AT` | must be outside the no-prune window | 16:00, or the window's end |

Also:
- `maintenance.ts` defers a prune that fires inside the window to the window's end.
- `/health/ready`'s error body omits `marketHours`, so the watchdog falls back to the calendar.

R5 agreed the maintenance flag path, `/home/prince/bastrade/shared/MAINTENANCE`
(`BASTRADE_MAINTENANCE_FILE` overrides it). R5's deploy and rollback scripts create it and remove it
in a `finally`.
- **`supervisor_stale` refined.** A pass still in flight that started less than the threshold ago is
  progressing, not stale. A pass running past the threshold (hung), or no good pass while idle
  (failing or stopped), is stale. The first golden-day run of this round paged it falsely: at 100×
  warp, 60 s of sim time is 600 ms of wall time, and a slow pass took that long.

## 12. Review round 2, follow-ups

| Finding | Fix |
|---|---|
| F1 | `NO_SESSION_ALERT_AT` also has a floor of max(`AUTO_MINT_AT`, 08:00); earlier → 09:10 + a problem. |
| F2 | The supervisor's staleness age counts from the latest of: the last good pass, when today's session became valid, today's open, and the process start. A manual login at 09:40 is not stale before its first pass is due. |
| L1 | In market hours, a worker still inside the boot grace (`BOOT_NOT_READY_MS`) sends no Healthchecks ping; `boot_not_ready` covers it. |
| L3 | A pass in progress is "progressing" for up to 10 min (a long 15:00 square-off round); after that it is hung. A completed-pass gap still pages after 60 s. |
| L2 / maintenance flag | The watchdog parses R5's `key=value` flag (`reason=`, `pid=`, `started=`, `host=`). A flag whose pid is dead on this host is ignored and logged. A flag on for more than 30 min (`BASTRADE_MAINTENANCE_MAX_MIN`, alias `MAINTENANCE_MAX_MIN`) pages `maintenance_stale` (labelled), re-paged every 10 min, and is still honoured. A manual bare-reason flag gets its age from its mtime. |
