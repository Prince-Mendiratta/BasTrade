# Runbook: deploying BasTrade (release folders)

Wave 2 R5 (audit 05: R11, R15, R21, R22, R27). The code is `scripts/ops/`; the templates are `deploy/`.

> **Status:** these are the operating steps for AFTER the first migration. Until Prince and the lead
> run [`first-migration.md`](first-migration.md), production still runs from the dev checkout and the
> old units.

## 1. The layout

```
/home/prince/bastrade/
  releases/
    20261203T104507Z-86da032ab1c2/   one immutable release: the commit's tree, its own node_modules
                                     (core + web), web/dist, runtime/bun + runtime/node (copies of
                                     the pinned binaries), RELEASE.json. Read-only (chmod a-w).
      .env      -> ../../shared/.env
      data      -> ../../shared/data
      web/.env  -> ../../../shared/web.env
      web/data  -> ../../../shared/web-data
  current -> releases/<name>         what systemd runs (flipped atomically by rename(2))
  shared/
    .env  web.env  ops.env           secrets and config (mode 600)
    data/          bastrade.db (+ -wal/-shm), scripmaster.json, recordings/
    web-data/      auth.db (the dashboard login)
    backups/       store/ (encrypted copies), ledger.jsonl, predeploy/<release>/, prerestore/
    keys/          backup-recipient.pub (Prince's PUBLIC key only)
    ops-state/     disk-check state
  logs/            deploy.log, history.jsonl, backup.log, ops-check.log
```

**Why read-only releases.** This week something deleted every `node_modules` on the VM, and the
dashboard crash-looped for 33 h after an unknown restart. A release folder needs nothing outside
itself (not `~/.bun`, not `fnm`'s Node, not a worktree), and its files cannot be deleted by a stray
`rm -rf` running as `prince`. The disk-check timer also raises **P1 `release_damaged`** within 10 min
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

- **The file:** `deploy/ops-schedule.json` in the release. It holds `quietWindows` (each with
  `days`: `nse-trading` | `weekdays` | `daily`, and `from`–`to` in IST, `24:00` allowed),
  `specialSessions` (block, lead, trail), `backupTimes` and `restoreDrill`.
- **Overrides:** `OPS_QUIET_WINDOWS`, `OPS_BACKUP_TIMES` and `OPS_RESTORE_DRILL` in `shared/ops.env`
  win over the file. Example: `OPS_QUIET_WINDOWS=nse-trading@08:40-15:40,weekdays@08:40-24:00`.
- **Check it:** `bun scripts/ops/schedule.ts` prints the effective schedule and whether deploys are
  blocked right now.
- **With MCX** the windows grow to about **08:40–23:59 on weekdays**, NSE holidays included (MCX opens
  an evening session on many of them). That leaves deploys only 00:00–08:40. The MCX audit proposes a
  narrower rule: keep the NSE window as the hard block, and in MCX hours allow a deploy only when MCX
  is flat. **That is Prince's call, and it is not built.**
- **The same windows** also gate `rollback.ts` and the nightly backup's skip.

The deploy checks the window twice: before building and again just before the switch. Override:
`--emergency --reason "<why>"`, logged in `logs/deploy.log` (`emergency_override`) and in
`logs/history.jsonl`. The same rule applies to `rollback.ts`.

> **Flag for Prince:** after 7 Dec 2026, F&O trades until 15:45 (`nfoCloseTime`). The default window
> still ends at 15:40, as decided. Index futures are intraday-only and square off at
> `fut_square_off_time` (15:10 default), so nothing BasTrade holds should be open then. If you want
> 15:50, set `OPS_QUIET_WINDOWS=nse-trading@08:40-15:50`.

## 3. A normal deploy

The deploy **tool** runs from the current release (known good, always present). The **source** is
the clean worktree `/home/prince/bastrade/src`, created by the first migration; its `origin` is the
real remote. The commit must be pushed first:

```bash
cd /home/prince/BasTrade && git tag -a v2.0.1 -m "…" && git push origin v2.0.1   # from wherever you develop
sudo -v                                       # the deploy runs `sudo -n systemctl …`
R=/home/prince/bastrade
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --repo $R/src --ref v2.0.1
```

The deploy runs `git fetch --tags origin` in the source itself; the source's checked-out commit does
not matter, only that it has no tracked changes. Never edit files in `$R/src`.

What happens (each line is a `deploy.log` event):

1. `deploy_start`. Takes `/home/prince/bastrade/.deploy.lock` (one deploy or rollback at a time).
2. Window check (the ops schedule: 08:40–15:40 on NSE trading days by default).
3. **Source.** `--ref` must be a tag on origin (pointing at the same commit there), or a commit
   contained in an `origin/*` branch. Tracked changes in the checkout are refused; untracked files only
   warn. The release is the commit's tree (`git archive`), never a copy of the working directory.
4. **Build** into `releases/.build-<name>/`:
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
9. **Switch.** `current` flips; `systemctl restart bastrade`, then `bastrade-web`. Each restart must
   show a new MainPID and `active`.
10. **Health gate** (120 s, `--health-timeout`):
    - the core must be READY: `/health/ready` (R4), or `/health` with `service:"bastrade"` and
      `ready:true` (the alert worker has started, so recovery is done);
    - the dashboard must serve `/login` as 200 HTML (following its same-origin 307 to
      `/login?redirect=%2F`).
11. **Pass:** `DEPLOYED`. The newest 5 releases are kept (`--keep`), never the current one or its
    rollback target, and the newest 10 pre-deploy snapshots.
12. **Fail:** the release is marked `FAILED`, P1 `deploy_failed` is raised, `current` flips back to
    the previous release, both services restart, and health is re-checked: `ROLLED_BACK` (exit 4).
    If THAT also fails: P1 `rollback_failed` and `ACT NOW` (exit 1).

Exit codes: 0 deployed · 1 failed · 2 usage · 3 refused · 4 rolled back.

**The restart window.** During `systemctl restart bastrade` the core drains (≤ 20 s,
`SHUTDOWN_DRAIN_MS`). The listener keeps accepting alerts into the inbox while it drains, and the new
core listens first (~300 ms after start). Caddy holds a TradingView POST and retries the dial for 2 s
(`lb_try_duration`). Deploys are outside market hours anyway; this matters only for `--emergency`.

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
- Expect a ~1–3 s gap on `/webhook`. Caddy's 2 s retry covers most of it, and TradingView resends on
  a 5xx.
- `--skip-tests` is possible, with `--tests-reason`. Avoid it if you can; a broken emergency deploy
  rolls back on its own, but only if it fails health.

## 5. Rollback

```bash
R=/home/prince/bastrade
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --list     # releases; CURRENT / FAILED / ROLLED_BACK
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
- Inside the window: `--emergency --reason "…"`.

## 6. Where to look

| What | Where |
|---|---|
| Deploy / rollback events | `/home/prince/bastrade/logs/deploy.log` (JSON lines) |
| Every switch | `/home/prince/bastrade/logs/history.jsonl` |
| What a release is | `/home/prince/bastrade/current/RELEASE.json` (sha, ref, runtimes, ABI, lockfile hashes, pre-flight) |
| Service logs | `journalctl -u bastrade -u bastrade-web` |
| Health | `curl -s http://127.0.0.1:8080/health` · `curl -sI http://127.0.0.1:3000/login` |
| Hardening score | `systemd-analyze security bastrade` (the template scores 1.6 "OK"; the live unit today 9.0 "UNSAFE") |

## 7. Caddy

Template: `deploy/caddy/bastrade.caddy`. It is installed as `/etc/caddy/bastrade.caddy` and imported
from the shared Caddyfile ([first-migration.md](first-migration.md), step 9). It was checked with
`caddy adapt` on the VM's Caddy 2.6.2.

- `POST /webhook` is proxied **only from TradingView's 4 IPv4 addresses**: 52.89.214.238,
  34.212.75.30, 54.218.53.128, 52.32.178.7 (source:
  [TradingView, "About webhooks"](https://www.tradingview.com/support/solutions/43000529348-about-webhooks/),
  fetched 2026-12-03; IPv6 is not used; TradingView gives up after 3 s). Everything else on
  `/webhook` gets 403. The shared secret stays as the second factor.
- Body cap 16 KB at Caddy (the core also caps at `WEBHOOK_MAX_BODY_BYTES`). The upstream dial times
  out at 500 ms and the response headers at 2.5 s. `lb_try_duration 2s` + `buffer_requests` hold and
  replay the alert across a core restart. On Caddy ≥ 2.7, write `request_buffers 16KB` instead.
- `/health` and `/health/live` are public. Any other `/health/*` (R4's `/health/ready`) is 404 from
  outside.
- Security headers: HSTS, nosniff, `X-Frame-Options DENY`, Referrer-Policy, Permissions-Policy, COOP;
  the `Server` header is removed.
- **If TradingView changes its IPs,** alerts get 403 here. Check the TradingView page monthly.
- Always run `sudo caddy validate --config /etc/caddy/Caddyfile` before `sudo systemctl reload caddy`.
  The Caddyfile is shared with link-stack and brain. A failed reload keeps the old config; a failed
  restart takes every site down.

### Caddy: TradingView client certificate (optional)

TradingView sends a client certificate with every HTTPS webhook. Subject:
`CN=webhook-server@tradingview.com, O=TradingView, Inc., L=Westerville, ST=Ohio, C=US`
([TradingView, "Webhook authentication"](https://www.tradingview.com/support/solutions/43000680459-webhook-authentication/)).
Verifying it is a documented option, commented out at the bottom of the template:

1. Client auth is per TLS host, and asking for a certificate on `bastrade.princem.si` would make
   browsers prompt on the dashboard. So use a **dedicated host**: a new DNS A record
   `hook.bastrade.princem.si → 20.219.30.202` (DNS-only).
2. **Capture TradingView's certificate once.** On the hook host, temporarily:
   - use `tls { client_auth { mode request } }`;
   - add `request_header +X-Client-Cert {http.request.tls.client.certificate_pem}`;
   - add an access log (`log { output file /var/log/caddy/hook.log }`).

   Then:
   1. Fire one TradingView test alert.
   2. Take the PEM from the log.
   3. Read its issuer and AIA: `openssl x509 -noout -issuer -ext authorityInfoAccess`.
   4. Download the issuing CA chain from the AIA URL.
   5. Check it: `openssl verify -CAfile ca.pem leaf.pem`.
   6. Save the chain as `/etc/caddy/tradingview-webhook-ca.pem`.
3. Uncomment the `hook.bastrade.princem.si` block. It uses `mode require_and_verify` +
   `trusted_ca_cert_file` + the subject match. Validate, reload, and point the TradingView alerts at
   `https://hook.bastrade.princem.si/webhook`.
4. Never match on the subject without the CA check: anyone can mint a self-signed certificate with
   that subject.

## 8. Notes carried from the R2 review

- **No long write transactions from other tools during market hours.** bun:sqlite blocks the core's
  event loop for up to `busy_timeout` (5 s) while another connection holds the write lock. Every R5
  tool only reads the live DB (`VACUUM INTO` is a read transaction under WAL), except one short
  autocommit INSERT when an ops job raises a P1. Do not open the live DB in a `sqlite3` shell and leave
  a transaction open; use `scripts/ops/snapshot-db.ts` to get a copy instead.
- The SIGTERM drain stops accepting NEW connections and does not wait for requests already in flight
  on keep-alive connections. One cut off before its inbox commit is a Caddy 502, which TradingView
  resends. The comment in `src/server/lifecycle.ts` now says so.

## 9. Host maintenance (audit R22) — templates in `deploy/host/`

- **apt.** `apt-daily-upgrade.timer` fires at 06:00 UTC ± 60 min (10:30–12:30 IST, inside the
  session). The override moves it to weekends at 11:00 UTC.
- **needrestart.** Never auto-restart `bastrade*` or `caddy`.
- **Caddy restart drop-in.** Already installed on 2026-11-28 (R0).
- **journald cap** (`deploy/journald/50-bastrade.conf`). `SystemMaxUse=2G`, `SystemKeepFree=20G`. This
  is **system-wide**: it affects every project's logs on the VM. Today the journal is ~3.4 GB.
- **The pending kernel reboot.** Do it on a weekend, as a drill: all units are `enabled`. Check
  `/health`, the dashboard login and `systemctl list-timers 'bastrade*'` afterwards.
