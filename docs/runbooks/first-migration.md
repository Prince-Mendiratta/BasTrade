# Runbook: the FIRST migration to the release layout (one time)

Wave 2 R5. **Not executed by the build batch. The lead runs it with Prince.** It starts from the
production layout **as of 3 Dec 2026**: v2 deployed by hand, tag `prod-v2-20261203` = `23a91b2`.

| | Today (3 Dec 2026) | After |
|---|---|---|
| core code | `/home/prince/BasTrade`: the dev checkout, branch `main` @ 23a91b2, `bun run start` | `/home/prince/bastrade/current` → an immutable release |
| core env | `/home/prince/BasTrade/.env` (has `RECORDER_ENABLED=1`) | `/home/prince/bastrade/shared/.env` |
| core DB | `/home/prince/BasTrade/data/bastrade.db` (WAL mode) | `/home/prince/bastrade/shared/data/bastrade.db` |
| recordings, scrip cache | `/home/prince/BasTrade/data/recordings/`, `data/scripmaster.json` | `/home/prince/bastrade/shared/data/` |
| dashboard code | the detached worktree `/home/prince/BasTrade/.worktrees/prod/web`, built in place (`dist/`, `node_modules`) | `/home/prince/bastrade/current/web` |
| dashboard env | `/home/prince/BasTrade/.worktrees/prod/web/.env` | `/home/prince/bastrade/shared/web.env` |
| dashboard auth DB | `AUTH_DB_PATH` → the OLD worktree's `/home/prince/BasTrade/.worktrees/tanstack-control-plane/web/data/auth.db` | `/home/prince/bastrade/shared/web-data/auth.db` |
| units | `bastrade.service` (June, no drop-in); `bastrade-web.service` + drop-in `bastrade-web.service.d/20-prod-v2.conf` (WorkingDirectory + EnvironmentFile → `.worktrees/prod/web`). Score 9.0 "UNSAFE". | `deploy/systemd/*` (score 1.6 "OK"), R4's alerting drop-ins, and the backup / drill / disk timers |
| Caddy | an inline site block in the shared `/etc/caddy/Caddyfile` | `/etc/caddy/bastrade.caddy`, imported |
| manual backups | `/home/prince/bastrade-backups/` (mode 700) | **untouched**. A different path from the new root `/home/prince/bastrade` |

**When:** a weekend, or a weekday after 15:40 IST, with no open positions. About 1 hour; the
downtime (steps 4–7) is about 10 minutes.

**Nothing is deleted.** The checkout, both worktrees, the `.env` files, the old units and the drop-in
are all left in place (the drop-in is renamed, not deleted), so every step can be undone. Each step
has its own **Rollback**. The **Full rollback** at the end undoes everything.

**Who types what:** commands starting with `sudo` change the system. Prince runs them, or approves
them one by one. Everything else is ordinary user work.

Conventions:

```bash
export R=/home/prince/bastrade                         # the new root
export OLD=/home/prince/BasTrade                       # the dev checkout (today's core runtime)
export WEB=$OLD/.worktrees/prod/web                    # today's dashboard runtime
export AUTHDB=$(sed -n 's/^AUTH_DB_PATH=//p' $WEB/.env); echo $AUTHDB   # today: …/tanstack-control-plane/web/data/auth.db
export BUN=/home/prince/.bun/bin/bun
export PRE=$R/shared/backups/pre-migration             # this migration's own rollback copies
```

---

## Step 0 — Decide what goes live (before the day)

The first release is a **pushed tag** of a commit that contains R5 (`scripts/ops/`, `deploy/`). It
should also contain R4 (alerting) if R4 has merged. `prod-v2-20261203` predates R5, so tag the
merged `feat/v2`:

```bash
cd $OLD && git fetch origin && git log --oneline -1 origin/feat/v2
git tag -a prod-v2.1-YYYYMMDD -m "first release-layout deploy" origin/feat/v2 && git push origin prod-v2.1-YYYYMMDD
export TAG=prod-v2.1-YYYYMMDD
```

- **Rollback:** `git push origin :refs/tags/$TAG && git tag -d $TAG`.
- **Gate:** the pre-live checks in `docs/plans/2026-11-28-v2-wave2.md` still apply. This runbook moves
  the layout; it does not put any symbol live. Do not change `global_paper_mode`.

## Step 1 — Create the root (no impact)

```bash
mkdir -p $R/releases $R/logs $R/shared/{data,web-data,backups,keys,ops-state} $PRE/etc
chmod 700 $R/shared $R/shared/backups $R/shared/keys
```

- **Rollback:** `rm -rf $R` (nothing uses it yet).

## Step 2 — Build the first release, without switching (no impact on the running system)

The deploy SOURCE is a clean, dedicated worktree at `$R/src`. Its `origin` is the real remote, so the
"pushed to origin" check is real.

`--build-only` builds, runs the tests and finalizes the release. It does not touch the DB, the units
or the running services. It is refused inside the quiet windows (default 08:40–15:40 IST on NSE trading days), because the test run loads
the shared VM.

```bash
git -C $OLD fetch origin --tags
git -C $OLD worktree add --detach $R/src $TAG          # the deploy source (only ever used for builds)
cd $R/src
$BUN scripts/ops/deploy.ts --ref $TAG --root $R --repo $R/src --build-only
export REL=$(ls $R/releases | grep -v '^\.' | tail -1); echo $REL
head -40 $R/releases/$REL/RELEASE.json   # sha, runtimes (bun, node + ABI), lockfile hashes, pre-flight
```

The ops scripts need no `node_modules` of their own; the release gets its own during the build.

- **Rollback:**
  ```bash
  chmod -R u+w $R/releases/$REL && rm -rf $R/releases/$REL
  git -C $OLD worktree remove $R/src
  ```

## Step 3 — Copy today's state and config aside (no impact; the rollback point)

The DB copies are read-only snapshots (`VACUUM INTO`); they never lock the writer. The unit files and
the Caddyfile are world-readable, so they are copied without sudo.

```bash
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $OLD/data/bastrade.db $PRE/core.db
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $AUTHDB               $PRE/auth.db
cp -p /etc/systemd/system/bastrade.service /etc/systemd/system/bastrade-web.service $PRE/etc/
cp -p /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf $PRE/etc/
cp -p /etc/caddy/Caddyfile $PRE/etc/Caddyfile
du -sh $OLD/data/recordings 2>/dev/null       # how much the recorder holds (moved in step 5)
```

Each snapshot prints `integrity_check ok` and its row counts. Note the counts.

- **Rollback:** nothing to undo (copies only). `/home/prince/bastrade-backups/` is not touched.

## Step 4 — Stop the services (DOWNTIME STARTS)

```bash
sudo systemctl stop bastrade-web
sudo systemctl stop bastrade            # the core drains (≤ 20 s), flushes the recorder, checkpoints the WAL
systemctl is-active bastrade bastrade-web   # → inactive inactive
```

- **Rollback:**
  ```bash
  sudo systemctl start bastrade && sudo systemctl start bastrade-web
  ```

## Step 5 — Move the state into `shared/`

The core is stopped, so the DB is quiet. The copy is still made with `VACUUM INTO`: one
self-contained file, never a half-copied WAL.

```bash
# env files (mode 600). Copies — the originals stay where they are.
install -m 600 $OLD/.env $R/shared/.env
install -m 600 $WEB/.env $R/shared/web.env

# the core DB and the auth DB (snapshots of the now-quiet files)
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $OLD/data/bastrade.db $R/shared/data/bastrade.db
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $AUTHDB               $R/shared/web-data/auth.db
chmod 644 $R/shared/data/bastrade.db

# the scrip-master cache (optional: the core re-downloads it)
cp -p $OLD/data/scripmaster.json $R/shared/data/ 2>/dev/null || true

# recordings (RECORDER_ENABLED=1 today). Same disk, so this is an instant rename, not a copy.
[ -d $OLD/data/recordings ] && mv $OLD/data/recordings $R/shared/data/recordings
```

**Edit `$R/shared/.env`** so every path is absolute and points into `shared/`. Add or replace these
lines:

```
DB_PATH=/home/prince/bastrade/shared/data/bastrade.db
ANGEL_INSTRUMENT_MASTER_CACHE_PATH=/home/prince/bastrade/shared/data/scripmaster.json
RECORDER_DIR=/home/prince/bastrade/shared/data/recordings
```

Also check, without changing them: `PORT` is 8080, `BIND_HOST` is 127.0.0.1, `RECORDER_ENABLED=1`
and `NSE_HOLIDAYS` are present, and R4's `TELEGRAM_*` / `HEALTHCHECKS_*` are there if alerting is on.

**Edit `$R/shared/web.env`:**
- `AUTH_DB_PATH=/home/prince/bastrade/shared/web-data/auth.db` — today it points at the OLD
  tanstack worktree;
- `BETTER_AUTH_URL=https://bastrade.princem.si` (unchanged);
- `PORT=3000`;
- `HOST=127.0.0.1`.

- **Rollback:**
  ```bash
  [ -d $R/shared/data/recordings ] && mv $R/shared/data/recordings $OLD/data/recordings
  rm -f $R/shared/.env $R/shared/web.env $R/shared/data/bastrade.db $R/shared/web-data/auth.db
  ```
  The originals were never modified.

## Step 6 — Install the new core unit and start it from the release

```bash
sudo install -m 0644 $R/releases/$REL/deploy/systemd/bastrade.service /etc/systemd/system/bastrade.service
ln -s releases/$REL $R/current                       # first time: a plain symlink
sudo systemctl daemon-reload
systemctl cat bastrade | head -3                     # only the new file (no drop-in exists for the core)
sudo systemctl start bastrade
journalctl -u bastrade -n 60 --no-pager              # boot_listening_first … the worker started; no EPERM
curl -s http://127.0.0.1:8080/health                 # {"ok":true,"service":"bastrade",…,"ready":true}
readlink /proc/$(systemctl show -p MainPID --value bastrade)/cwd   # → $R/releases/$REL
ls -la $R/shared/data/recordings | tail -3           # the recorder writes into shared/ (in its IST window)
```

- **If the journal shows `EPERM` / `Operation not permitted`** from bun (a syscall the
  `SystemCallFilter` denies):
  1. Comment out `SystemCallFilter=` and `SystemCallErrorNumber=` in `/etc/systemd/system/bastrade.service`.
  2. `sudo systemctl daemon-reload && sudo systemctl restart bastrade`.
  3. Note which call it was (tell the developer).
- **If the core fails on a path** (the DB, the scrip cache, the recordings): fix the absolute paths in
  `$R/shared/.env` (step 5). `ProtectSystem=strict` makes everything outside `$R/shared` read-only.
- **R4 alerting** (if R4 has merged):
  1. Install `deploy/systemd/bastrade-alert@.service` and `deploy/systemd/bastrade.service.d/r4-alerting.conf`
     from the release, and the watchdog service + timer, per R4's `docs/runbooks/alerts.md`. Check
     that their paths say `/home/prince/bastrade/…`.
  2. `daemon-reload`.
  3. Enable `bastrade-watchdog.timer`.
- **Rollback:**
  ```bash
  sudo systemctl stop bastrade
  sudo install -m 0644 $PRE/etc/bastrade.service /etc/systemd/system/bastrade.service
  sudo rm -rf /etc/systemd/system/bastrade.service.d     # only if R4's drop-in was installed above
  rm $R/current
  sudo systemctl daemon-reload && sudo systemctl start bastrade      # the old unit, the old DB
  ```
  If the recordings were moved, move them back first (step 5's rollback).

## Step 7 — The dashboard: retire the drop-in, install the new unit, start it

The drop-in `20-prod-v2.conf` overrides `WorkingDirectory` and `EnvironmentFile`. **Left in place, it
would keep the dashboard on `.worktrees/prod/web` even with the new unit.** Rename it: systemd only
reads `*.conf` there, and renaming keeps it for the rollback.

```bash
sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5
sudo install -m 0644 $R/releases/$REL/deploy/systemd/bastrade-web.service /etc/systemd/system/bastrade-web.service
sudo systemctl daemon-reload
systemctl cat bastrade-web | grep -E '^# /|WorkingDirectory|EnvironmentFile'
#   must show ONLY /etc/systemd/system/bastrade-web.service (plus R4's r4-alerting.conf if installed),
#   WorkingDirectory=/home/prince/bastrade/current/web and EnvironmentFile=/home/prince/bastrade/shared/web.env
sudo systemctl start bastrade-web
journalctl -u bastrade-web -n 30 --no-pager           # "[bastrade-web] listening on http://127.0.0.1:3000"
curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login     # 200
readlink /proc/$(systemctl show -p MainPID --value bastrade-web)/cwd       # → $R/releases/$REL/web
```

Then log in through the public URL. The request still goes through the OLD Caddy config, which routes
the same way. The auth DB was copied, so the operator password is unchanged.

- **Rollback:**
  ```bash
  sudo systemctl stop bastrade-web
  sudo install -m 0644 $PRE/etc/bastrade-web.service /etc/systemd/system/bastrade-web.service
  sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5 /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf
  sudo systemctl daemon-reload && sudo systemctl start bastrade-web      # back on .worktrees/prod/web
  ```

DOWNTIME ENDS here: the core and the dashboard both run from the release.

## Step 8 — Prove a deploy and a rollback on the new layout (optional, recommended)

```bash
sudo -v
# From now on the deploy TOOL runs from the current release; the SOURCE is the $R/src worktree.
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --root $R --repo $R/src --ref $TAG   # a 2nd release of the same tag
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --root $R --list
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --root $R    # back to $REL; type ROLLBACK
```

Both end with the health gate passing. `logs/history.jsonl` shows a deploy and then a rollback.

- **Rollback:** `rollback.ts --to <the release you want>`.

## Step 9 — Caddy: BasTrade's own site file (allowlist, body cap, headers)

```bash
sudo install -m 0644 $R/current/deploy/caddy/bastrade.caddy /etc/caddy/bastrade.caddy
sudoedit /etc/caddy/Caddyfile
#   replace the whole inline `bastrade.princem.si { … }` block with ONE line:
#     import /etc/caddy/bastrade.caddy
#   leave the link-stack and brain imports untouched
sudo caddy validate --config /etc/caddy/Caddyfile          # MUST say "Valid configuration"
sudo systemctl reload caddy
curl -s https://bastrade.princem.si/health                  # 200 JSON
curl -s -o /dev/null -w '%{http_code}\n' https://bastrade.princem.si/health/ready   # 404 (not public)
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://bastrade.princem.si/webhook -d '{}'   # 403 (this VM is not TradingView)
curl -s -o /dev/null -w '%{http_code}\n' -L https://bastrade.princem.si/login       # 200
curl -sI https://bastrade.princem.si/login | grep -i -E 'strict-transport|x-frame|x-content-type'
```

Then send **one TradingView test alert** to a paper symbol (or with a deliberately wrong secret). Its
inbox row (or the core's `webhook_bad_secret` log line) proves TradingView's own IPs get through. A
403 instead means TradingView's addresses differ from the published list.

- **Rollback:**
  ```bash
  sudo install -m 0644 $PRE/etc/Caddyfile /etc/caddy/Caddyfile
  sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
  ```

## Step 10 — Backups, the drill and the disk check

Do `docs/runbooks/backups.md` §2 first: the storage account, the SAS, Prince's key pair, and
`$R/shared/ops.env` (from `deploy/ops.env.example`, mode 600). Then:

```bash
$R/current/runtime/bun $R/current/scripts/ops/backup.ts --root $R        # first backup by hand → OK
$R/current/runtime/bun $R/current/scripts/ops/restore-drill.ts --root $R # structural drill → PASSED
for u in bastrade-backup bastrade-backup-onchange bastrade-restore-drill bastrade-disk-check; do
  sudo install -m 0644 $R/current/deploy/systemd/$u.service $R/current/deploy/systemd/$u.timer /etc/systemd/system/
done
# timer times = deploy/ops-schedule.json (backup 00:30 + 08:15, drill 1st 07:30). Changed them
# (schedule file / OPS_* in ops.env)? Render and install the drop-ins too:
#   $R/current/runtime/bun $R/current/scripts/ops/schedule.ts --root $R --render-timers /tmp/bt-timers
#   sudo cp -r /tmp/bt-timers/bastrade-*.timer.d /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bastrade-backup.timer bastrade-backup-onchange.timer bastrade-restore-drill.timer bastrade-disk-check.timer
systemctl list-timers 'bastrade*'
sudo systemctl start bastrade-disk-check.service && journalctl -u bastrade-disk-check -n 5 --no-pager
```

- **Rollback:**
  ```bash
  sudo systemctl disable --now bastrade-backup.timer bastrade-backup-onchange.timer bastrade-restore-drill.timer bastrade-disk-check.timer
  ```
  Then remove the unit files and `daemon-reload`.

## Step 11 — Host settings (system-wide: agree them first)

```bash
sudo install -D -m 0644 $R/current/deploy/journald/50-bastrade.conf /etc/systemd/journald.conf.d/50-bastrade.conf
sudo systemctl restart systemd-journald && journalctl --disk-usage
sudo install -D -m 0644 $R/current/deploy/host/apt-daily-upgrade.timer.override.conf /etc/systemd/system/apt-daily-upgrade.timer.d/override.conf
sudo install -m 0644 $R/current/deploy/host/needrestart-bastrade.conf /etc/needrestart/conf.d/bastrade.conf
sudo systemctl daemon-reload && systemctl list-timers apt-daily-upgrade.timer
```

- **Rollback:** delete the three files, then `daemon-reload` and restart journald. Vacuumed journal
  entries do not come back: the journald cap affects every project on the VM.

## Step 12 — Optional: deploy without a sudo password

`deploy.ts` and `rollback.ts` run `sudo -n systemctl {restart,stop} bastrade|bastrade-web` (and read
`systemctl show`, which needs no sudo). R4's watchdog runs `sudo -n systemctl restart bastrade.service`.
Either run `sudo -v` before each deploy (the watchdog then cannot restart anything), or allow exactly
those commands with `sudo visudo -f /etc/sudoers.d/bastrade-deploy`:

```
prince ALL=(root) NOPASSWD: /usr/bin/systemctl restart bastrade, /usr/bin/systemctl restart bastrade.service, /usr/bin/systemctl restart bastrade-web, /usr/bin/systemctl stop bastrade, /usr/bin/systemctl stop bastrade-web
```

- **Rollback:** `sudo rm /etc/sudoers.d/bastrade-deploy`.

## After a week

- Keep `$OLD` as a dev checkout. It is no longer the runtime: editing it, switching branches, or
  pruning `.worktrees/prod` and `.worktrees/tanstack-control-plane` cannot affect production. Remove
  those two worktrees whenever Prince likes; the auth DB now lives in `shared/web-data`.
- Delete the disabled drop-in once you are sure:
  `sudo rm /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5`.
- `$OLD/data/bastrade.db`, the old `.env` files and `$PRE` are stale copies. Archive them once you are
  sure. **Never** copy the old DB back over the shared one: it predates everything since the
  migration.
- `/home/prince/bastrade-backups/` (the manual copies from the v2 deploy) can be retired once the
  nightly encrypted backups (step 10) have run for a week.
- Update `docs/deploy/README.md` / HANDOFF: "redeploy" now means `scripts/ops/deploy.ts`.

## Full rollback (back to the 3 Dec 2026 layout)

```bash
sudo systemctl stop bastrade-web bastrade
sudo install -m 0644 $PRE/etc/bastrade.service     /etc/systemd/system/bastrade.service
sudo install -m 0644 $PRE/etc/bastrade-web.service /etc/systemd/system/bastrade-web.service
sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5 /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf
sudo rm -f /etc/systemd/system/bastrade.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf
sudo install -m 0644 $PRE/etc/Caddyfile /etc/caddy/Caddyfile && sudo caddy validate --config /etc/caddy/Caddyfile
[ -d $R/shared/data/recordings ] && mv $R/shared/data/recordings $OLD/data/recordings
sudo systemctl daemon-reload
sudo systemctl start bastrade bastrade-web && sudo systemctl reload caddy
curl -s http://127.0.0.1:8080/health && curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login
```

Disable any timers from step 10 (`sudo systemctl disable --now 'bastrade-*.timer'`).

**About the data written after the migration.** It lives in `$R/shared/data/bastrade.db` and
`$R/shared/web-data/auth.db`. The old units read `$OLD/data/bastrade.db` and `$AUTHDB` again. If the
new layout ran for a while (capital confirms, paper trades, a password change), decide before
starting the old units:
- copy the shared files back: stop first, use `snapshot-db.ts`, and delete the old `-wal`/`-shm`
  first; or
- accept the pre-migration state.

Both layouts run the same v2 schema, so either way the DB is compatible.

## Appendix — the live units vs the templates

Generated 2026-12-03 (after the manual v2 deploy) from `/etc/systemd/system/bastrade*.service` and its drop-in, read-only, and from `deploy/systemd/`. Comments and blank lines are stripped. The live dashboard lines show what is in effect: the base unit with `bastrade-web.service.d/20-prod-v2.conf`'s `WorkingDirectory` / `EnvironmentFile` applied.

`systemd-analyze security --offline` scores: live **9.0 UNSAFE** → templates **1.6 OK**. Both templates pass `systemd-analyze verify`.

### bastrade.service

```diff
--- live/bastrade.service
+++ deploy/systemd/bastrade.service
@@ -1,16 +1,56 @@
 [Unit]
-Description=BasTrade order bridge (TradingView -> Angel One)
+Description=BasTrade core (TradingView -> Angel One order bridge)
+Documentation=file:///home/prince/bastrade/current/docs/runbooks/deploy.md
 After=network-online.target
 Wants=network-online.target
+StartLimitIntervalSec=300
+StartLimitBurst=10
 [Service]
 Type=simple
 User=prince
-WorkingDirectory=/home/prince/BasTrade
-EnvironmentFile=/home/prince/BasTrade/.env
-ExecStart=/home/prince/.bun/bin/bun run start
-Restart=always
-RestartSec=3
+Group=prince
+WorkingDirectory=/home/prince/bastrade/current
+EnvironmentFile=/home/prince/bastrade/shared/.env
+Environment=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
+ExecStart=/home/prince/bastrade/current/runtime/bun src/index.ts
+Restart=on-failure
+RestartSec=2
+TimeoutStopSec=30
+KillMode=mixed
+KillSignal=SIGTERM
+OOMScoreAdjust=-800
+CPUWeight=1000
+IOWeight=1000
+Nice=-5
+MemoryHigh=768M
+MemoryMax=1G
+TasksMax=256
+NoNewPrivileges=yes
+ProtectSystem=strict
+ProtectHome=read-only
+ReadWritePaths=/home/prince/bastrade/shared
+PrivateTmp=yes
+PrivateDevices=yes
+ProtectKernelTunables=yes
+ProtectKernelModules=yes
+ProtectKernelLogs=yes
+ProtectControlGroups=yes
+ProtectClock=yes
+ProtectHostname=yes
+ProtectProc=invisible
+RestrictSUIDSGID=yes
+RestrictRealtime=yes
+RestrictNamespaces=yes
+LockPersonality=yes
+RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
+SystemCallArchitectures=native
+SystemCallFilter=@system-service
+SystemCallErrorNumber=EPERM
+CapabilityBoundingSet=
+AmbientCapabilities=
+UMask=0027
 StandardOutput=journal
 StandardError=journal
+SyslogIdentifier=bastrade
 [Install]
 WantedBy=multi-user.target
```

### bastrade-web.service (+ 20-prod-v2.conf in effect)

```diff
--- live/bastrade-web.service (+20-prod-v2.conf)
+++ deploy/systemd/bastrade-web.service
@@ -1,17 +1,51 @@
 [Unit]
-Description=BasTrade control-plane dashboard (TanStack Start / Node)
-Documentation=file:///home/prince/BasTrade/.worktrees/tanstack-control-plane/docs/deploy/README.md
-After=network-online.target
-Wants=network-online.target
+Description=BasTrade dashboard (TanStack Start / Node)
+Documentation=file:///home/prince/bastrade/current/docs/runbooks/deploy.md
+After=network-online.target bastrade.service
+Wants=network-online.target bastrade.service
+StartLimitIntervalSec=300
+StartLimitBurst=10
 [Service]
 Type=simple
 User=prince
-WorkingDirectory=/home/prince/BasTrade/.worktrees/prod/web
-EnvironmentFile=/home/prince/BasTrade/.worktrees/prod/web/.env
-ExecStart=/home/prince/.local/share/fnm/node-versions/v24.16.0/installation/bin/node server.mjs
-Restart=always
+Group=prince
+WorkingDirectory=/home/prince/bastrade/current/web
+EnvironmentFile=/home/prince/bastrade/shared/web.env
+Environment=NODE_ENV=production
+ExecStart=/home/prince/bastrade/current/runtime/node server.mjs
+Restart=on-failure
 RestartSec=2
 TimeoutStopSec=15
+KillMode=mixed
+CPUWeight=200
+Nice=0
+MemoryHigh=512M
+MemoryMax=768M
+TasksMax=256
+NoNewPrivileges=yes
+ProtectSystem=strict
+ProtectHome=read-only
+ReadWritePaths=/home/prince/bastrade/shared/web-data
+PrivateTmp=yes
+PrivateDevices=yes
+ProtectKernelTunables=yes
+ProtectKernelModules=yes
+ProtectKernelLogs=yes
+ProtectControlGroups=yes
+ProtectClock=yes
+ProtectHostname=yes
+ProtectProc=invisible
+RestrictSUIDSGID=yes
+RestrictRealtime=yes
+RestrictNamespaces=yes
+LockPersonality=yes
+RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
+SystemCallArchitectures=native
+SystemCallFilter=@system-service
+SystemCallErrorNumber=EPERM
+CapabilityBoundingSet=
+AmbientCapabilities=
+UMask=0027
 StandardOutput=journal
 StandardError=journal
 SyslogIdentifier=bastrade-web
```

What changes, in short:

- **Where it runs:** the dev checkout `/home/prince/BasTrade`, and the `.worktrees/prod/web` worktree (through the drop-in) → `/home/prince/bastrade/current`. The env files come from `shared/`; the drop-in is retired.
- **What runs:** `~/.bun/bin/bun run start` (a wrapper process, plus the global bun) → the release's own `runtime/bun src/index.ts`. For the dashboard: fnm's Node → the release's own `runtime/node`.
- **Restarts:** `Restart=always` with a start limit that could never trip (R21) → `Restart=on-failure`, at most 10 starts in 5 min. After that the unit enters `failed`, and R4's `OnFailure` pages.
- **Stop:** the core gets 30 s with `KillMode=mixed`, which covers its 20 s drain.
- **Priority on the shared VM:** `OOMScoreAdjust=-800`, `CPUWeight=1000`, `Nice=-5`, `MemoryMax=1G` for the core. The dashboard gets `CPUWeight=200` and `MemoryMax=768M`.
- **Sandbox:** read-only system and home, with `shared/` (core) or `shared/web-data` (dashboard) as the only writable path. Also a private /tmp, no new privileges, no capabilities, and a syscall filter (EPERM, not kill).
