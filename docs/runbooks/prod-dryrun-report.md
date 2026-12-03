# Production DB dry run on the new code (3 Dec 2026)

**Question:** does production's real database survive Saturday's upgrade (5 Dec), from `23a91b2`
(tag `prod-v2-20261203`) to `feat/v2`, and can the code still be rolled back on it?

**Verdict: PASS for the upgrade. PASS, with one hazard, for the code-only rollback.**

- The new code migrates production's DB cleanly:
  - additive only;
  - `integrity_check` ok;
  - the result is identical to a fresh new-code schema;
  - no setting changes value.
- The new core boots on it and every check is green. The only P1 is `calendar_coverage_low`, which
  production already raises today.
- The old code reopens the migrated DB, reads it and boots on it normally.
- **The hazard:** the old code **cannot run while a v3 no-target position is open**. It throws on the
  row, the alert worker retries every alert forever, so no entry is placed on any symbol, and
  `/api/status` returns 500. The runbook's "switch code only when FLAT" rule avoids this, but the
  runbook does not say how bad it is (§7.1).
- **The surprise:** production's DB has **never been configured**:
  - no symbols;
  - an empty webhook secret;
  - the kill switch disarmed;
  - global paper ON;
  - capital 0;
  - no position, order or alert ever processed.

  So today the migration has almost nothing to carry. Monday's "first live trade" (runbook M7) needs
  all of that set up first (§7.4).

**Follow-ups (3 Dec).**
- **Re-run on `feat/v2` 8bd966d** (after MCX M8), with `run.sh` as committed: the same results. MCX
  M8's 5 settings columns (`mcx_enabled`, `mcx_entry_start`, `mcx_last_entry`, `mcx_max_basis_pct`,
  `mcx_margin_budget`) are added, all NULL. The schema is still identical to a fresh DB.
- **§7 is applied to the move runbook, revision 4:**
  - the `flatcheck` and how to close positions by hand;
  - M7's "configure production" checklist;
  - M8's dated holiday to-do;
  - the column list;
  - step 4's dry run on the quiet copies.

| What | Code | Ran on | Result |
|---|---|---|---|
| Test target | new code: `feat/v2` 9b0da2a (branch `feat/v2-prod-dryrun`) | | |
| Production | `23a91b2`, running since 3 Dec 11:40 UTC | | |
| Core DB | `/home/prince/BasTrade/data/bastrade.db`, confirmed through the running core's open file descriptors | | |
| Auth DB | `/home/prince/BasTrade/.worktrees/tanstack-control-plane/web/data/auth.db` (`AUTH_DB_PATH` in `.worktrees/prod/web/.env`), confirmed the same way | | |

## 1. Safety: how it was done

- **Copies were read-only.** Each source was opened only with `new Database(path, { readonly: true })`,
  then `VACUUM INTO` a private dir: `mkdir -m 700`, `umask 077`, files mode 600.
  - There is **no** read-write fallback. The repo's `snapshot-db.ts` has one; `copy-ro.ts` does not.
  - The production files' mtimes did not change.
- **No network beyond loopback.** Each core ran with:
  - the repo's angel-sim on OS-picked loopback ports;
  - `BASTRADE_INSTANCE=test` and a built env with fake credentials;
  - no Telegram or Healthchecks.

  The sim-clock guard (`src/sim/guard.ts`) refuses any Angel URL, production URL or production port.
  Nothing contacted Angel, `bastrade.princem.si`, 20.219.30.202, or ports 8080, 3000 or 8787.
- **No secrets printed.**
  - The webhook secret shows only as set or `<EMPTY>`.
  - The Angel session tokens were never printed.
  - Each core log was checked in memory for production's JWT and feed token: **absent**.
  - Only `AUTH_DB_PATH` was read from the web `.env`.
- **Cleanup.** Every copy, the private dirs and the temporary `23a91b2` worktree were deleted:
  `ls /tmp/prod-dryrun-*` finds nothing, and `git worktree list` has no `/tmp` entry. No systemctl,
  no sudo.

## 2. What production's DB holds (read-only copy, 3 Dec ~16:00 UTC)

| Table | Rows | Notes |
|---|---|---|
| `settings` | 1 | All defaults: `kill_switch` 0 (disarmed), `max_open_positions` 5, `max_daily_loss` 0, `total_capital` 0, `trading_start` 09:15, `trading_end` 15:15, **`webhook_secret` EMPTY**, **`global_paper_mode` 1**, `paper_total_capital` 0, `last_entry_time` 14:55, `square_off_time` 15:00, `fut_square_off_time` 15:10. Every futures and watchdog setting is NULL |
| `symbols` | **0** | |
| `positions` / `orders` / `paper_orders` / `alert_inbox` / `day_lockout` | 0 | |
| `day_state` | 4 | 14, 15 and 16 Jun, and 3 Dec. All zero; capital never confirmed |
| `eod_run` | 4 | 3 Dec, "nothing open" |
| `audit_log` | 9 | See below |
| `angel_session` | 1 | Generated 3 Dec 11:51 UTC; tokens not printed |
| `idempotency` | 1 | |
| `trace_events` | 11 | |

The 9 audit rows:
- **14 Jun:** one webhook and a `no_session` skip.
- **3 Dec:**
  - P1 `calendar_coverage_low` at boot;
  - one webhook refused `bad_secret`;
  - the session mint;
  - both feeds connected;
  - `live_entries_not_ready: tag_sequence_unverified`.

Size: 176,128 bytes after `VACUUM INTO`. The auth DB is 57,344 bytes.

## 3. Step 2: the migration (the new code's `openDb`)

| Check | Result |
|---|---|
| First open (migrates) | 103–136 ms. A second open is a no-op (3–6 ms) |
| `PRAGMA integrity_check` / `foreign_key_check` | `ok` / none |
| Migrated schema vs a fresh new-code DB | **Identical**: column names, types, defaults and indexes (`fresh.ts`, compared order-insensitively) |
| Indexes | 17 before, 17 after; nothing added, nothing dropped |
| Journal mode | `wal` (as production already is) |

**New columns:** all nullable, all NULL on production's data.

| Table | New columns |
|---|---|
| `settings` | `eq_order_policy`, `eq_entry_buffer_pct`, `eq_exit_buffer_pct`, `eq_stop_limit_gap_pct`, `xw_eq_entry_ttl_s`, **and the MCX M6 four: `mcx_entry_limit_buffer_pct`, `mcx_exit_limit_buffer_pct`, `mcx_stop_limit_gap_pct`, `xw_mcx_entry_ttl_s`** |
| `symbols` | `signal_mode`, `target_mode` |
| `positions` | `target_mode`, `exit_signal`, `inst_qty_unit`, `inst_point_value`, `order_policy` |
| `alert_inbox` | `exchange` |

**New tables:** `notify_state`, `notify_sent`, `health_probe`, `segment_halt`. All empty.

**Settings before and after:** the stored values are byte-identical. The only differences are the new
NULL columns. Read through the new code's repositories:
- **`settingsRepo`:** paper mode ON, kill switch off, caps, `trading_end` 15:15 and the EOD times are
  unchanged. Their meaning for NSE and NFO is unchanged: `decide()` still gates on
  `tradingStart..tradingEnd`.
- **`orderSettingsRepo`:** nothing stored → **effective `limit_sll`**, with entry buffer 0.2%, exit
  buffer 0.2%, SL-L gap 0.5% and entry TTL 30 s.
- **`futuresSettingsRepo`:** `{}` (futures not configured: off).
- **`symbolsRepo`:** `[]`.

**What changed meaning:**
- **`eq_order_policy` NULL → `limit_sll`.** From Saturday, every equity entry is a marketable LIMIT
  with an SL-L stop, with nobody touching a setting. This is the intended default (runbook M0.7 and
  M4). Switching is `PUT /api/order-settings {"orderPolicy":"market_slm"}`.
- **`signal_mode` NULL → v2.** No symbols, so nothing to change.
- **`positions.order_policy` backfill ('market_slm' on legacy equity rows):** no positions, a no-op.
- **`capital_charge` backfill and the `FUT:` lockout rename:** no rows, no-ops.

## 4. Step 3: the new core boots on the migrated copy

The real `src/index.ts` (unmodified) runs through the repo's `CoreProcess` and clock preload, as the
golden days do. The angel-sim's master has two NSE rows plus the inert NFO FUTIDX and MCX FUTCOM rows
that Angel's real master always carries. `sim-run.ts` has no DB override, hence the small
`boot-new.ts` driver.

| Check | Monday 7 Dec, 09:12 → 09:20:30 (sim, 10×) | Saturday 5 Dec, 11:00 → 11:10 (sim, 10×) |
|---|---|---|
| Boot | Ready in ~170 ms wall; exit 0 on SIGTERM (drain 20 ms, clean) | Same |
| `/health/live` | 200 `{ok:true}` (before the open and after) | 200 |
| `/health/ready` | 200 `ready:true`, no reasons. Warning `calendar_coverage_low`. In market hours: session `valid`, order updates `open` | 200 `ready:true`, `marketHours:false`, session `stale`. No mint at the weekend, as designed |
| `/api/status` | 200: `sessionValid`, capital not confirmed, kill switch off, 0 open, `marketOpen` true at 09:20 | 200 |
| `/api/order-settings` | 200 `settings:{}`, `effective.orderPolicy:"limit_sll"` | Same |
| `/api/symbols` · `/api/settings` · `/api/futures-settings` · `/api/positions` | 200 · `[]` · `webhookSecretSet:false`, `globalPaperMode:true` · `{}` · `{active:[],closed:[]}` | Same |
| Webhook, wrong secret | **401** `unauthorized` | 401 |
| Webhook, empty-string secret | **401**: an empty stored secret refuses all | 401 |
| P1 / P2 | Only `calendar_coverage_low`: `completeUntil` 2026-12-31, 24 days left. **Production raises the same P1 today** (audit row 4, 3 Dec) | Same, 26 days left |
| Other log lines | `reconciler_skipped: stale_session` at boot (production's 3 Dec session row), then `session_minted: auto` | `reconciler_skipped: stale_session`; no mint |

**Extra: exercised on a second migrated copy.** Through the new dashboard API, I:
1. set a webhook secret and turned the global paper mode off;
2. confirmed ₹1,00,000;
3. armed the kill switch;
4. added a v2 symbol (SIMEQ, 1%/2%) and a v3 no-target symbol (SIMEQB, 10-point stop);
5. promoted both to live;
6. sent one correctly signed BUY each.

Result, in the sim's order book:
- **SIMEQ (v2):**
  - entry: LIMIT 1002 on an LTP of 1000;
  - stop: `STOPLOSS_LIMIT` (variety `STOPLOSS`), trigger 990.05, limit 985.05;
  - target: LIMIT 1020.05.
- **SIMEQB (v3):**
  - entry: LIMIT 501;
  - stop only: SL-L, trigger 490.05;
  - no target.
- Both rows recorded `order_policy = 'limit_sll'`.
- No P1 other than the calendar one.
- Two notes:
  - New symbols start on **paper** and need `POST /api/symbols/:s/mode`.
  - Without an armed kill switch, alerts SKIP `kill_switch_off` (production is disarmed).

## 5. Step 4: the code-only rollback (23a91b2 on the migrated DB)

A temporary `git worktree add --detach … 23a91b2` under the private dir, with `node_modules` linked.
The dependencies are unchanged between the two SHAs; only scripts were added to `package.json`.

| Test | Result |
|---|---|
| Old `openDb` on the migrated **and booted** production copy | 5–9 ms. Its own migrations find their columns and skip them. `integrity_check` ok |
| Old repositories read settings, symbols, active positions and `day_state` | The same values as before the upgrade (§2) |
| **Full old core boot** on that copy (sim 8 Dec, 09:14 → 09:18) | `/health` ready. `/api/status` 200, `/api/positions` 200. A signed BUY was processed normally (SKIP `symbol_not_allowed`: no symbols). No errors. Exit 0 |
| Old code on the **exercised** copy (new-code rows: `limit_sll`, v3, no-target) | Reads settings and symbols (SIMEQB shows as v2, 1%/2%). It inserts and closes its own positions, closes a new-code `limit_sll` row, and upserts a v2 symbol. New columns stay NULL. `integrity_check` ok |
| **Old code with an open v3 no-target row** (target_price NULL) | **`positionsRepo.getActive` throws** `open position id=2 has null target_price (corrupt row)`. See below |
| Roll forward: the new `openDb` on the copy the old code wrote | Ok. Old-written symbols read as v2. The old-written open row has `order_policy` NULL, so it uses the current setting (`limit_sll`), as the runbook already says. `integrity_check` ok |

**The no-target hazard, booted for real on the old core** (same day, the row still open):
- **`/api/status` → 500**, with the error above.
- **A signed BUY for a different symbol** (SIMEQ) is accepted (200), then the worker logs
  **`inbox_process_error` every second**, with the same error. **No order is placed.**
  - The cause is that `src/execution/alertWorker.ts:639` (at 23a91b2) calls `getActive` for every
    alert.
  - Every entry, on every symbol, is blocked until that row closes.
- **Overnight** (sim 8 Dec, the broker flat): the old supervisor closed the row as `eod`, with P1
  `mis_overnight_eod_unpriced`. Trading then resumed.

  With the position really held at Angel, the row would stay open and the block would stay.
- **A v3 row with `targetMode: fixed`** has a `target_price`, so it does not trip this.
- **A CNC v3 no-target long** carried overnight would block a rollback until it is closed.

## 6. Step 5: the web auth DB

- **The web code does not change between the two SHAs.**
  - `git diff 23a91b2 feat/v2` is empty for `web/app/lib/auth`, `web/server.mjs`,
    `web/app/routes/api`, `web/package.json` and `web/bun.lock`.
  - The lockfile pins `better-auth` 1.6.18 and `better-sqlite3` 12.10.1. Production's
    `web/node_modules` has 1.6.18.
- **The auth schema is migrated by `applyAuthSchema`** (`better-auth` `getMigrations`), run only by
  `web/scripts/seed-operator.ts`.
- **On the copy,** `getMigrations` reports **`toBeCreated: []`, `toBeAdded: []`**. `runMigrations`
  changes nothing (tables, columns and row counts are identical). `integrity_check` ok.
- **Contents:** user 2, account 2, session 8, verification 0.
- **Ran under production's web runtime:** node 24.16.0 with production's `web/node_modules`.

## 7. What the runbook must change (`2026-12-05-move-to-prince-dev.md`)

1. **Rolling the code back:** add after "Switch code (either way) only when FLAT":
   > **An open v3 no-target position stops the old code from trading.** 23a91b2 cannot read a row
   > with `target_mode 'none'` (no target price): `getActive` throws. While such a row is open:
   > - every alert fails in the worker (`inbox_process_error` each second): **no entry on any symbol**;
   > - `/api/status` returns 500.
   >
   > This clears only when the row closes. Before a code rollback:
   > - close every v3 no-target position: MIS is flat after the square-off; a **CNC v3 long must be
   >   closed by hand**;
   > - check: `SELECT id, symbol FROM positions WHERE status IN ('open','pending') AND target_mode = 'none'`
   >   returns nothing.
   >
   > (Checked on production's migrated DB, 3 Dec: `docs/runbooks/prod-dryrun-report.md` §5.)
2. **"What the migration does":** add the four MCX M6 settings columns (`mcx_entry_limit_buffer_pct`,
   `mcx_exit_limit_buffer_pct`, `mcx_stop_limit_gap_pct`, `xw_mcx_entry_ttl_s`): nullable, no default.
   They merged after the runbook's c0c0b5b round trip.
3. **M7 "Telegram is quiet: no P1 since Saturday" will not hold.** `calendar_coverage_low` fires at
   every boot:
   - the built-in NSE list ends 2026-12-31;
   - it fires within 30 days, so it has fired since 1 Dec;
   - after Saturday, R4 also sends it to Telegram once a day (`DAILY_KINDS`).

   Write "no P1 except the daily `calendar_coverage_low`". The fix, when NSE publishes its 2027
   holidays:
   - add them to `NSE_HOLIDAYS` in `$R/shared/.env`;
   - set `NSE_CALENDAR_COMPLETE_UNTIL=2027-12-31`;
   - restart.

   Step 3 already counts `NSE_HOLIDAYS` lines. This must happen before 31 Dec.
4. **Monday M7 assumes a configured production; it is not.**

   With today's DB, every TradingView alert is refused 401: the stored secret is empty. Even with a
   secret set, alerts are refused `kill_switch_off`, and they trade **paper** (global paper ON;
   new symbols start on paper).

   For a first live equity trade on Monday, someone, with Prince or the trader, must:
   - set the webhook secret, and paste it into every TradingView alert;
   - add the symbols;
   - promote each symbol to live (`/api/symbols/:s/mode`);
   - turn the global paper mode off;
   - arm the kill switch;
   - confirm the capital.

   Decide who, and when: Saturday after M4, or Monday before 09:15.
5. **Re-run this dry run on Saturday** if production's DB changes before the cutover (anything
   configured after 3 Dec). Run it on step 4's quiet copies, before step 6 boots the new core
   (about 2 minutes; §8). It also catches a freeze SHA that differs from 9b0da2a in `src/store`.

## 8. The exact commands

The kit is committed in `docs/runbooks/prod-dryrun/`.
- Every script takes explicit paths, prints no secret, and is outside `tsconfig`'s `include`.
- `run.sh` does steps 1 to 5 in one go and deletes everything on exit (a trap).

As committed (exit 0, 3 Dec), with output as in §3 to §6:

```bash
cd /home/prince/BasTrade/.worktrees/v2-prod-dryrun
NODE=/home/prince/.local/share/fnm/node-versions/v24.16.0/installation/bin/node \
WEB_NODE_MODULES=/home/prince/BasTrade/.worktrees/prod/web/node_modules \
  docs/runbooks/prod-dryrun/run.sh /home/prince/BasTrade/data/bastrade.db \
    /home/prince/BasTrade/.worktrees/tanstack-control-plane/web/data/auth.db   # old ref: prod-v2-20261203
```

**Saturday, as [prince], on the quiet copies.** Point `NEW_REPO` at a checkout of `$TAG` with
`bun install` done:

```bash
NEW_REPO=<checkout of $TAG> NODE=<web node> WEB_NODE_MODULES=$WEB/node_modules \
  docs/runbooks/prod-dryrun/run.sh $MOVE/core-stopped.db $MOVE/auth-stopped.db
```

**The individual steps, as run by hand.** `$D` is the private dir and `$NEW` this worktree. Run them
from a cwd with no `.env`: Bun loads one from the cwd. I ran them from `$D/tools`; the committed
copies differ only in header comments, and `auth-migrate.mjs` no longer prints a session count.

```bash
umask 077; D=/tmp/prod-dryrun-$$; mkdir -m 700 $D $D/data
bun copy-ro.ts /home/prince/BasTrade/data/bastrade.db $D/data/core-orig.db              # step 1
bun copy-ro.ts <AUTH_DB_PATH> $D/data/auth-orig.db
bun dump-state.ts $D/data/core-orig.db > $D/data/before.json                           # step 2
cp $D/data/core-orig.db $D/data/core-mig.db && bun migrate-new.ts $NEW $D/data/core-mig.db
bun dump-state.ts $D/data/core-mig.db > $D/data/after.json
diff <(jq -S 'del(.schema)' $D/data/before.json) <(jq -S 'del(.schema)' $D/data/after.json)
bun fresh.ts $NEW $D/data/fresh.db                                                       # schema == fresh
bun boot-new.ts $NEW $D/data/core-mig.db $D/run-observe observe                          # step 3 (Monday)
DRY_DATE=2026-12-05 DRY_START=11:00:00 DRY_END=11:10:00 bun boot-new.ts $NEW $D/data/core-sat.db $D/run-sat observe
bun boot-new.ts $NEW $D/data/core-ex.db $D/run-exercise exercise                         # extra (§4)
bun audit-new.ts <db> <last audit id before boot> $D/data/core-orig.db <run dir>/core.log
git worktree add --detach $D/old 23a91b2 && ln -s $NEW/node_modules $D/old/node_modules  # step 4
bun roundtrip-old.ts $D/old $D/data/core-mig.db                                          # reads
bun roundtrip-old.ts $D/old $D/data/core-ex.db --write                                   # writes, no-target throw
DRY_DATE=2026-12-08 DRY_START=09:14:00 DRY_ALERT_AT=09:16:00 DRY_CHECK_AT=09:18:00 DRY_BAR=03:50:00 \
  bun boot-old.ts $D/old <copy of core-mig.db> $D/run-mig-oldboot                         # old core boot
# The no-target block: a copy of core-ex.db with the OLDSYM row closed, same day, 1x:
DRY_DATE=2026-12-07 DRY_START=09:20:00 DRY_SPEED=1 DRY_ALERT_AT=09:20:03 DRY_CHECK_AT=09:20:12 DRY_BAR=03:50:00 \
  bun boot-old.ts $D/old $D/data/core-oldboot2.db $D/run-oldboot2
bun rollforward-new.ts $NEW $D/data/core-ex.db                                           # roll forward
(cd <dir with node_modules -> prod web node_modules> && node auth-migrate.mjs $D/data/auth-mig.db)   # step 5
git worktree remove --force $D/old && git worktree prune && rm -rf $D                    # cleanup
```

## 9. For the trader, before Saturday

- **From Saturday, equity orders change type by themselves.** The entry is a LIMIT a little above the
  price (0.2%), the stop is a stop-limit (SL-L) and the target a LIMIT. Nothing to set: production
  stores no choice, so the new default applies. The fallback is one switch back to MARKET / SL-M
  (`market_slm`), at no restart.
- **v3 (GO LONG / GO SHORT / EXIT) is off until a symbol is switched to it.** Every symbol starts as
  today's rules.
- **If the code must be rolled back:**
  - v3 symbols go back to today's rules. They use the % stop and target that the v3 editor hides,
    1% / 2% unless set before;
  - EXIT alerts are refused.
  - **A v3 position with no target that is still open stops all new trades on the old code** until it
    is closed. So a rollback waits until every position is closed (CNC included).
- **Production is not set up yet:** no symbols, no webhook secret, trading switch off, paper mode on.
  Alerts sent to it today are all refused. Setting it up for live trading is a separate step (§7.4).
- **The holiday calendar warning:** a daily "holiday calendar running out" alert until 2027's NSE
  holidays are added. It does not stop trading in December.

## 10. Minor observations (existing behaviour, not caused by the upgrade)

- **`/api/status` `marketOpen` is `true` on Saturday at 11:10.** It compares only HH:MM with
  `trading_start` / `trading_end`, not the trading calendar. `/health/ready` `marketHours` is correct
  (`false`). Cosmetic.
- **`/api/status` `sessionValid` is `true` with a stale session** from an earlier day: it means "a
  session row exists". `/health/ready` says `stale`. Cosmetic.
- **The boot reconciler skips with the stale stored session** (`reconciler_skipped: stale_session`).
  On a trading day the morning mint follows. With nothing open, this is harmless.
- **The auth DB lives in the `tanstack-control-plane` worktree, not under `$WEB`.** The runbook reads
  the path from `$WEB/.env`, which is correct. The worktree moves with the dev checkout in M5, so a
  rollback after M5 must undo M5 first (the runbook already says so).
