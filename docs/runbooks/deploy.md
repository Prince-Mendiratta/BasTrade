# Runbook: deploying BasTrade (release folders)

Wave 2 R5 (audit 05: R15). The code is `scripts/ops/`. The systemd units are templates,
`deploy/systemd/*.service.in`, rendered for one root and one user (§9); never hand-edit a unit.

**`$R` below is the release root:** `$BASTRADE_ROOT`, else `~/bastrade` of the user production runs as,
for example `/home/prince-dev/bastrade`. Every tool resolves it the same way: `--root`, else
`$BASTRADE_ROOT`, else `~/bastrade` (`scripts/ops/lib/root.ts`). Every unit sets `BASTRADE_ROOT`.

```bash
R=${BASTRADE_ROOT:-$HOME/bastrade}       # as the production user
```

**Scope (Prince, 3 Dec 2026).** Release-folder deploys, the quiet-window guard, a DB snapshot before
the switch, the health gate, automatic rollback, `rollback.ts`, the maintenance flag and the
disk-free alert. There are no backups (Azure backs up the VM disk) and no unit hardening for now.

> **Status:** these are the operating steps for AFTER the first migration. Until Prince and the lead
> run [`first-migration.md`](first-migration.md), production still runs from the dev checkout and the
> old units.

## 1. The layout

```
$R/                                  BASTRADE_ROOT (default ~/bastrade of the production user)
  releases/
    20261203T104507Z-86da032ab1c2/   one immutable release: the commit's tree, its own node_modules
                                     (core + web), web/dist, runtime/bun + runtime/node (copies of
                                     the pinned binaries), units/ (its systemd units rendered for
                                     $R and the user, §9), RELEASE.json. Read-only (chmod a-w).
      .env      -> ../../shared/.env
      data      -> ../../shared/data
      web/.env  -> ../../../shared/web.env
      web/data  -> ../../../shared/web-data
  current -> releases/<name>         what systemd runs (flipped atomically by rename(2))
  shared/
    .env  web.env  ops.env           secrets and config (mode 600; ops.env is optional)
    data/          bastrade.db (+ -wal/-shm), scripmaster.json, recordings/
    web-data/      auth.db (the dashboard login)
    backups/       predeploy/<release>/ (the DB snapshot taken before each switch), prerestore/
    ops-state/     disk-check state
    MAINTENANCE    present only during a deploy / rollback / planned stop (R4's watchdog stands down)
  logs/            deploy.log, history.jsonl, ops-check.log
```

**Why read-only releases.** This week something deleted every `node_modules` on the VM, and the
dashboard crash-looped for 33 h after an unknown restart. A release folder needs nothing outside
itself (not `~/.bun`, not `fnm`'s Node, not a worktree), and its files cannot be deleted by a stray
`rm -rf` running as the production user. The disk-check timer also raises **P1 `release_damaged`** within 10 min
if `current` ever loses `node_modules`, its runtime, its build or a shared link.

## 2. The quiet windows (Prince's decision; configurable for MCX)

**Default: no deploys 08:40–15:40 IST on NSE trading days.** The guard uses the core's NSE calendar
(`src/util/calendar.ts`) plus `NSE_HOLIDAYS` from `shared/.env`:

| Day | Default window |
|---|---|
| Mon–Fri, not an NSE holiday | blocked 08:40–15:40 |
| NSE holiday, ordinary weekend | open all day |
| Weekend special session (budget day, muhurat) | blocked from 35 min before its open to 10 min after its close (muhurat 2026-11-08: 13:45–15:40) |
| A weekday past the calendar's coverage (2027 list not published yet) | treated as a trading day |

**The windows are config, not code** (`scripts/ops/lib/schedule.ts`), because MCX trades until
23:30 / 23:55 IST (`docs/research/2026-12-03-mcx/03-mcx-code-impact.md` §3.6):

- **A broken schedule never blocks you.** If the file or `OPS_QUIET_WINDOWS` is invalid, deploy and
  rollback warn and fall back to the NSE default (08:40–15:40). An `--emergency` rollback therefore
  always works. `schedule.ts` reports the error itself.
- **The file:** `deploy/ops-schedule.json` in the release. It holds `quietWindows` (each with
  `days`: `nse-trading` | `weekdays` | `daily`, and `from`–`to` in IST, `24:00` allowed),
  and `specialSessions` (block, lead, trail).
- **Override:** `OPS_QUIET_WINDOWS` in `shared/ops.env` wins over the file. Example:
  `OPS_QUIET_WINDOWS=nse-trading@08:40-15:40,weekdays@08:40-24:00`.
- **Check it:** `bun scripts/ops/schedule.ts` prints the effective schedule and whether deploys are
  blocked right now.
- **With MCX** the windows grow to about **08:40–23:59 on weekdays**, NSE holidays included (MCX opens
  an evening session on many of them). That leaves deploys only 00:00–08:40. The MCX audit proposes a
  narrower rule: keep the NSE window as the hard block, and in MCX hours allow a deploy only when MCX
  is flat. **That is Prince's call, and it is not built.**
- **The same windows** also gate `rollback.ts`.

The deploy checks the window twice: before building and again just before the switch. Override:
`--emergency --reason "<why>"`, logged in `logs/deploy.log` (`emergency_override`) and in
`logs/history.jsonl`. The same rule applies to `rollback.ts`.

> **Flag for Prince:** after 7 Dec 2026, F&O trades until 15:45 (`nfoCloseTime`). The default window
> still ends at 15:40, as decided. Index futures are intraday-only and square off at
> `fut_square_off_time` (15:10 default), so nothing BasTrade holds should be open then. If you want
> 15:50, set `OPS_QUIET_WINDOWS=nse-trading@08:40-15:50`.

## 3. A normal deploy

The deploy **tool** runs from the current release (known good, always present), as the production
user. The **source** is the clean worktree `$R/src`, created by the first migration; its `origin` is
the real remote. The commit must be pushed first:

```bash
git tag -a v2.0.1 -m "…" && git push origin v2.0.1   # from wherever you develop
tmux new -s deploy                            # ALWAYS in tmux: an SSH drop must not kill a deploy midway
sudo -v                                       # the deploy runs `sudo -n systemctl …`
R=${BASTRADE_ROOT:-$HOME/bastrade}
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --repo $R/src --ref v2.0.1
```

Before building, the deploy refuses if a release is already running and the core DB file (`DB_PATH`
from `shared/.env`) does not exist. A typo there would start the new core on an EMPTY DB, with no
positions and no lockouts.

The deploy runs `git fetch --tags origin` in the source itself; the source's checked-out commit does
not matter, only that it has no tracked changes. Never edit files in `$R/src`.

What happens (each line is a `deploy.log` event):

1. `deploy_start`. Takes `$R/.deploy.lock` (one deploy or rollback at a time).
2. Window check (the ops schedule: 08:40–15:40 on NSE trading days by default).
3. **Source.** `--ref` must be a tag on origin (pointing at the same commit there), or a commit
   contained in an `origin/*` branch. Tracked changes in the checkout are refused; untracked files only
   warn. The release is the commit's tree (`git archive`), never a copy of the working directory.
4. **Build** into `releases/.build-<name>/`:
   - `units/`: the release's own systemd templates rendered for `$R` and the user (`--unit-user`,
     else `$BASTRADE_USER`, else whoever runs the deploy); first, so a bad user or root fails at
     once. RELEASE.json records both (`build.units`). Never installed by the deploy (§9);
   - `runtime/bun`, `runtime/node`: copies of this bun and `which node` (or `--bun` / `--node`);
   - `bun install --frozen-lockfile --backend copyfile`;
   - `npm ci` run by the pinned node;
   - the better-sqlite3 load check under that node (ABI recorded);
   - `npm run build`.
5. **Pre-flight**, with no shared state linked in yet: `bun test` and `bun run typecheck` in the release.
   Options: `--with-sims` (both simulated days), `--with-web-tests` (vitest).
   `--skip-tests --tests-reason "…"` is logged.
6. Shared links, `RELEASE.json`, rename to `releases/<name>/`, `chmod -R a-w`.
7. Window check again.
8. **DB.** A `VACUUM INTO` snapshot of both DBs goes to `shared/backups/predeploy/<name>/`. This is a
   read transaction and blocks nothing. Then the NEW release's bun and `openDb` open a **copy** of
   that snapshot (its migrations run there) and integrity-check it. If that fails, the deploy stops
   with nothing switched.
9. **Switch.** The maintenance flag is raised (§7), `current` flips, and `systemctl restart bastrade`
   runs, then `bastrade-web`. Each restart must show a new MainPID and `active`.
10. **Health gate** (120 s, `--health-timeout`):
    - the core must be READY: `/health/ready` (R4), or `/health` with `service:"bastrade"` and
      `ready:true` (the alert worker has started, so recovery is done);
    - the dashboard must serve `/login` as 200 HTML (following its same-origin 307 to
      `/login?redirect=%2F`);
    - then the **stability window** (`--stability-s`, 30 s): both services must stay healthy with the
      SAME MainPID and an unchanged NRestarts. A release that crashes right after the gate, and that
      systemd restarts, fails here.
11. **Pass:** `DEPLOYED`. The newest 5 releases are kept (`--keep`), never the current one or its
    rollback target, and the newest 10 pre-deploy snapshots.
12. **Fail:** the release is marked `FAILED`, P1 `deploy_failed` is raised, `current` flips back to
    the previous release, both services restart, and health is re-checked: `ROLLED_BACK` (exit 4).
    If THAT also fails: P1 `rollback_failed` and `ACT NOW` (exit 1). The flag is removed at the end
    either way.

Exit codes: 0 deployed · 1 failed · 2 usage · 3 refused · 4 rolled back.

**An interrupted deploy.** A Ctrl-C, an SSH drop, a `kill -9` or an OOM kill between the switch and
the end of the health gate would leave `current` on an UNVERIFIED release. To prevent that:
- just before the switch, the deploy writes `logs/inflight.json` (the release, the previous one, its
  pid);
- it removes the file once the outcome is settled;
- the next `deploy.ts` or `rollback.ts` finds a left-behind file (whose pid is dead) and **finishes
  the job first**:
  1. It **restarts both units** (the killed run may have died after the flip but before the restart,
     with the OLD processes still answering), holding the maintenance flag.
  2. It re-runs the health gate and stability window on the code that now runs.
  3. It keeps `current` if healthy. Otherwise it marks it FAILED and rolls back to the previous release
     (P1 `deploy_failed` / `rollback_failed`).
- **Recovery obeys the quiet windows,** because it restarts services. Inside a window it changes
  nothing: the deploy or rollback is refused with exit 3, and the message says to run
  `deploy.ts --recover --emergency --reason "<why>"` now, or `deploy.ts --recover` after the window.
- To do only the recovery: `deploy.ts --recover`.
- Pruning never deletes a release that a running core / web process was started from, even if it is
  no longer `current`.
- The pre-flight runs `bun test --timeout 20000`. On a busy shared VM a test can still time out; run
  the deploy again.

**The restart window.** During `systemctl restart bastrade` the core drains (≤ 20 s,
`SHUTDOWN_DRAIN_MS`). The listener keeps accepting alerts into the inbox while it drains, and the new
core listens first (~300 ms after start). An alert that hits the ~1–3 s gap gets a 502 from Caddy.
**Treat that alert as possibly LOST:** TradingView's retry behaviour is not reliably documented. That
is why deploys run only outside the quiet windows, when no alerts are expected. After an
`--emergency` deploy, check the dashboard's inbox for any alert you expected in that minute.

**Pre-building.** `deploy.ts --repo $R/src --ref v2.0.1 --build-only` builds, tests and finalizes the release and
stops there: no DB step, no switch, no restart. It is still subject to the window, because the tests
load the shared VM.

## 4. An emergency deploy (inside the window)

Only when not deploying is worse: for example, a fix for a position left without a stop.

```bash
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --repo $R/src --ref v2.0.2 --emergency --reason "fix: stop not re-armed after partial fill"
```

Before you run it:
- Look at the dashboard: open positions, and anything `processing` in the inbox. The drain waits for
  in-flight work, but a restart in the middle of a session is still a restart.
- Expect a ~1–3 s gap on `/webhook`. An alert in that gap gets a 502 and may be LOST; afterwards,
  check the inbox for every alert you expected (compare with TradingView's alert log).
- Run it in tmux.
- `--skip-tests` is possible, with `--tests-reason`. Avoid it if you can; a broken emergency deploy
  rolls back on its own, but only if it fails health.

## 5. Rollback

```bash
R=${BASTRADE_ROOT:-$HOME/bastrade}
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --list     # releases; CURRENT / FAILED / ROLLED_BACK
tmux new -s rollback                                                  # in tmux, like a deploy
sudo -v
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts            # → the newest healthy release older than current
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --to 20261203T104507Z-86da032ab1c2
```

- You must type `ROLLBACK` (`--yes` skips the prompt). The summary names both releases.
- The release you leave is marked `ROLLED_BACK`. A second rollback goes further back in time; it never
  "undoes" the first.
- **The DB is kept as it is** by default. Migrations are additive (`src/store/db.ts`), and older code
  ignores new columns and tables.
- `--restore-db` ALSO puts back `shared/backups/predeploy/<current>/core.db`, the DB as it was just
  before the current release went live. **Everything written since then is removed from the live DB:
  trades, fills, P&L, capital confirms.** Use it only when the new code damaged data, and only with the
  market closed. You type `RESTORE`. The core is stopped first. The live DB is snapshotted to
  `shared/backups/prerestore/<stamp>/core.db`. Then the restored file replaces it, after its `-wal`
  and `-shm` are removed (a stale WAL replayed onto the restored file would corrupt it). The
  supervisor reconciles against the broker at boot. The auth DB is not touched.
- **Which snapshot:**
  - by default, the one taken before the CURRENT release went live;
  - **right after an automatic rollback**, the one taken before the FAILED release went live, i.e.
    the DB just before that deploy touched it. A plain `predeploy/<current>` would be older still;
  - `--restore-from <release>` picks any release's snapshot (it implies `--restore-db`).

  The confirmation names the snapshot and why. The restored DB file is mode 600.
- **If `--restore-db` fails after the services were stopped** (for example the snapshot cannot be
  copied), the services are restarted on the release that was running, with the DB **not** restored,
  and P1 `rollback_failed` says so. Production is never left stopped silently.
- Inside the window: `--emergency --reason "…"`.

## 6. Where to look

| What | Where |
|---|---|
| Deploy / rollback events | `$R/logs/deploy.log` (JSON lines) |
| Every switch | `$R/logs/history.jsonl` |
| What a release is | `$R/current/RELEASE.json` (sha, ref, runtimes, ABI, lockfile hashes, pre-flight, the user and root its units were rendered for) |
| The units a release would install | `$R/current/units/` (§9) |
| Service logs | `journalctl -u bastrade -u bastrade-web` |
| Health | `curl -s http://127.0.0.1:8080/health` · `curl -sI http://127.0.0.1:3000/login` |
| The quiet windows in effect | `bun scripts/ops/schedule.ts` |
| Is the watchdog standing down? | `cat $R/shared/MAINTENANCE` (present = yes) |

## 7. The maintenance flag (agreed with R4)

While `$R/shared/MAINTENANCE` exists, R4's watchdog (`scripts/health-watchdog.ts`) does nothing: it
does not restart the core and does not page.

The path has **one source**. The watchdog and the deploy tools resolve it with the same function
(`scripts/ops/lib/root.ts`) from the same root: the watchdog's unit sets `BASTRADE_ROOT=$R`, and
deploy / rollback use `--root` or `$BASTRADE_ROOT`. To move the flag, set `BASTRADE_MAINTENANCE_FILE`
in `shared/.env`, the file R4's watchdog loads. The ops tools read it from there only, and ignore
`ops.env` and the shell, so the flag can never split in two. **Never set `BASTRADE_ROOT` in
`shared/.env`:** systemd lets it override the unit's value; deploy and rollback refuse to run when it
names another root.

Check which file the watchdog obeys (it exits at once; it probes and restarts nothing):

```bash
BASTRADE_ROOT=$R $R/current/runtime/bun $R/current/scripts/health-watchdog.ts --print-maintenance-file
```

- `deploy.ts` and `rollback.ts` create the flag just before they stop or restart a service. Its
  `key=value` lines are `reason=`, `pid=`, `started=` (ISO), `host=`, `user=` and `token=`.
- They remove it in a `finally` block once the health gate, the stability window or the automatic
  rollback is done, and also on exit and on `^C` / SIGTERM / **SIGHUP** (an SSH drop).
- A `kill -9` or an OOM kill cannot be caught. For that, R4's watchdog applies these rules (confirmed
  by R4 and implemented on its side; see its `docs/runbooks/alerts.md`):
  - **a flag whose `pid=` is dead is ignored**, with a log line. This applies only when `host=` is
    absent or names this host; EPERM counts as alive;
  - **any flag older than 30 min pages P1 `maintenance_stale`.** The age comes from `started=`, or
    the file's mtime. The limit is `BASTRADE_MAINTENANCE_MAX_MIN` (alias `MAINTENANCE_MAX_MIN`). It
    re-pages every 10 min, and the flag stays honoured while it pages;
  - a manual flag (no `pid=`, even a bare `echo reason > MAINTENANCE`) gets only the age page;
  - an unreadable flag that is present is honoured, without a page.
- Run deploys and rollbacks in **tmux**, so an SSH drop does not interrupt them at all.
- A flag that already exists belongs to someone else, for example an operator's planned stop. The
  tools leave it exactly as it is: they never take it over and never delete it.
- **A planned stop by hand** (it has no `pid=`, so only the 30-min page applies to it):
  ```bash
  printf 'reason=planned stop: %s\nstarted=%s\nuser=%s\n' "<why>" "$(date -u +%FT%TZ)" "$USER" > $R/shared/MAINTENANCE
  ```
  Then stop, work, start, and check `/health`. Then:
  ```bash
  rm $R/shared/MAINTENANCE
  ```
  Never leave it behind: while it exists, a crashed core is not restarted.
- R4's watchdog also never restarts a unit that is `inactive` (stopped on purpose); a `failed` one is
  left to `OnFailure`.

**No start limit, by design.** The units keep today's `Restart=always` with no start limit. A start
limit would leave a crash-looping core STOPPED, which is worse for us than one that keeps retrying.
So systemd's `OnFailure` does not fire for a crash loop: the unit never reaches `failed`. R4 pages
crash loops instead: `process_crash`, the deduped `core_started` and the watchdog's not-ready page.

## 8. Notes carried from the R2 review

- **No long write transactions from other tools during market hours.** bun:sqlite blocks the core's
  event loop for up to `busy_timeout` (5 s) while another connection holds the write lock. The R5
  tools only read the live DB (the pre-deploy snapshot is `VACUUM INTO`, a read transaction under
  WAL). The exception is one short autocommit INSERT when an ops job raises a P1. Do not open the live
  DB in a `sqlite3` shell and leave a transaction open; use `scripts/ops/snapshot-db.ts` to get a copy
  instead.
- The SIGTERM drain stops accepting NEW connections and does not wait for requests already in flight
  on keep-alive connections. One cut off before its inbox commit is a Caddy 502. Treat it as possibly
  LOST (TradingView's retries are not reliably documented). The comment in `src/server/lifecycle.ts`
  says so.
- **Restart window.** Today's Caddy config has no retry on `/webhook`. An alert that arrives during the
  ~1–3 s core restart gets a 502 and may be lost. So deploy only outside the quiet windows, never in
  alert-heavy times.

## 9. The systemd units: rendered, never hand-edited

The units are **templates** in `deploy/systemd/`, with two placeholders: `@USER@` (`User=`) and
`@ROOT@` (the release root). They are the only source: no rendered unit is committed, and an
installed unit is never edited by hand (re-render instead). Every unit sets
`Environment=BASTRADE_ROOT=<root>`, so the core, the dashboard, the watchdog, the alert handler and
the disk check all agree on the root, and so on the maintenance flag (§7).

| Template | What it runs |
|---|---|
| `bastrade.service.in` | the core |
| `bastrade-web.service.in` | the dashboard |
| `bastrade-watchdog.service.in` + `bastrade-watchdog.timer` | R4's watchdog (every 15 s) |
| `bastrade-alert@.service.in` | R4's `OnFailure` handler (one Telegram P1) |
| `bastrade-disk-check.service.in` + `bastrade-disk-check.timer` | the disk-free / release check (it also gets `--root <root>`; a root with no `shared/` fails the unit) |
| `bastrade.service.d/r4-alerting.conf`, `bastrade-web.service.d/r4-alerting.conf` | the `OnFailure=` drop-ins (copied as they are) |

**Every release carries its own rendered units** in `releases/<name>/units/`, rendered at build time
from that release's own templates for `$R` and the user: `deploy.ts --unit-user <login>`, else
`$BASTRADE_USER`, else the user running the deploy. `RELEASE.json` records both under `build.units`.
A deploy never installs them: it restarts the units already installed, which run `current`, so the
installed units only change when the templates, the user or the root change. (A release built from a
commit older than the templates has no `units/`; the build log says `units_not_rendered`.)

**Render by hand** (for another user or root, or before any release exists):

```bash
bun scripts/ops/render-units.ts --user <login> --root <absolute root> --out "$(mktemp -d)"
```

It refuses (exit 2):

- a user that is not a safe login name, or `root`;
- a root that is not a clean absolute path (spaces, quotes, `%`, `$`, `\`, `@`, `..`, a trailing `/`);
- a root that is not under that user's home (`getent passwd <user>`), or a user unknown to this host,
  unless `--allow-foreign-root` is given. `deploy.ts --unit-user` applies the same check, with the same
  flag;
- a non-empty `--out`. It
refuses (exit 1) a template with an unreplaced `@PLACEHOLDER@`, a `/home/prince/` left over when the
root is elsewhere, a service whose `User=` is not the given user or that lacks `BASTRADE_ROOT`.

**Install or update** (an operator step, with Prince; nothing in `scripts/ops/` runs it). Use the
units of the release that is (or is about to be) `current`, rendered for the right user:

```bash
UNITS=$R/current/units                # or a render-units.ts --out directory
cd $UNITS
grep -h '^User=' *.service | sort -u                       # exactly one line: User=<the production user>
systemd-analyze verify --man=no *.service *.timer && echo VERIFIED
#   silent + VERIFIED = fine. It checks that runtime/bun and runtime/node exist under the root, so
#   run it once the release is in place. Any line it prints is a problem: stop.
for f in *.service *.timer; do diff -u /etc/systemd/system/$f $f; done     # what changes (expect paths, User=, comments)
sudo install -m 0644 -t /etc/systemd/system bastrade.service bastrade-web.service \
  bastrade-watchdog.service bastrade-watchdog.timer bastrade-alert@.service \
  bastrade-disk-check.service bastrade-disk-check.timer
sudo install -D -m 0644 bastrade.service.d/r4-alerting.conf     /etc/systemd/system/bastrade.service.d/r4-alerting.conf
sudo install -D -m 0644 bastrade-web.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf
sudo systemctl daemon-reload
systemctl show -p User -p WorkingDirectory -p Environment bastrade bastrade-web   # the new user, $R/current…, BASTRADE_ROOT=$R
```

Install only the units you run (the first migration adds them step by step). A changed unit takes
effect when that service next starts: for the core and the dashboard, restart them like a planned
stop (§7: the flag, outside the quiet windows). The sudoers rule (first-migration step 10) names the
production user; update it when the user changes.
