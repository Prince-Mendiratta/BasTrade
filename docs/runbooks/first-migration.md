# Runbook: the FIRST migration to the release layout (one time)

Wave 2 R5. **Not executed by the build batch. The lead runs it with Prince.** It moves production off
the dev checkout and the dashboard worktree:

| | Today | After |
|---|---|---|
| core code | `/home/prince/BasTrade` (the dev checkout, `bun run start`) | `/home/prince/bastrade/current` → an immutable release |
| core env | `/home/prince/BasTrade/.env` | `/home/prince/bastrade/shared/.env` |
| core DB | `/home/prince/BasTrade/data/bastrade.db` | `/home/prince/bastrade/shared/data/bastrade.db` |
| scrip cache, recordings | `/home/prince/BasTrade/data/` | `/home/prince/bastrade/shared/data/` |
| dashboard code | `.worktrees/tanstack-control-plane/web` (`dist/`, `node_modules`) | `/home/prince/bastrade/current/web` |
| dashboard env | `.worktrees/tanstack-control-plane/web/.env` | `/home/prince/bastrade/shared/web.env` |
| dashboard auth DB | `.worktrees/tanstack-control-plane/web/data/auth.db` | `/home/prince/bastrade/shared/web-data/auth.db` |
| units | `bastrade.service`, `bastrade-web.service` (score 9.0 "UNSAFE") | `deploy/systemd/*` (score 1.6 "OK") + backup / drill / disk timers |
| Caddy | inline site block in `/etc/caddy/Caddyfile` | `/etc/caddy/bastrade.caddy`, imported |

**When:** a weekend or a weekday after 15:40 IST, with no open positions. About 1 hour. The old
checkout, worktree, `.env` files and units are **never deleted** by this procedure, so every step can
be undone. Each step has its own **Rollback**. The "full rollback" at the end undoes everything.

**Who types what:** commands starting with `sudo` change the system: Prince runs them, or approves
them one by one. Everything else is ordinary user work.

Conventions:

```bash
export R=/home/prince/bastrade          # the new root
export OLD=/home/prince/BasTrade        # the dev checkout (today's runtime)
export WT=$OLD/.worktrees/tanstack-control-plane/web
export BUN=/home/prince/.bun/bin/bun
```

---

## Step 0 — Decide what goes live (before the day)

The first release is a **pushed tag** of the commit that will run, for example `v2.0.0` on `feat/v2`
after Wave 2 merges. It must contain `web/` and `scripts/ops/`. Today's `main` has neither, so the
first migration is also the v2 deploy.

```bash
cd $OLD && git fetch origin && git log --oneline -1 origin/feat/v2
git tag -a v2.0.0 -m "v2.0.0: first release-layout deploy" origin/feat/v2 && git push origin v2.0.0
```

- **Rollback:** `git push origin :refs/tags/v2.0.0 && git tag -d v2.0.0`.
- **Gate:** the pre-live checks in `docs/plans/2026-11-28-v2-wave2.md` still apply. This runbook moves
  the layout; it does not put any symbol live. `global_paper_mode` stays 1.

## Step 1 — Create the root (no impact)

```bash
mkdir -p $R/releases $R/logs $R/shared/{data,web-data,backups,keys,ops-state}
chmod 700 $R/shared $R/shared/backups $R/shared/keys
```

- **Rollback:** `rm -rf $R` (nothing uses it yet).

## Step 2 — Build the first release, without switching (no impact on the running system)

Today's checkout is on `main`, which has no `scripts/ops/`. So the deploy SOURCE is a clean, dedicated
worktree of the repo at `$R/src`. Its `origin` is the real remote, so the "pushed to origin" check
is real. `--build-only` builds, runs the tests and finalizes the release. It does not touch the DB,
the units or the running services. It is refused 08:40–15:40 IST on trading days, because the test
run loads the shared VM.

```bash
git -C $OLD fetch origin --tags
git -C $OLD worktree add --detach $R/src v2.0.0      # the deploy source (only ever used for builds)
cd $R/src
$BUN scripts/ops/deploy.ts --ref v2.0.0 --root $R --repo $R/src --build-only
export REL=$(ls $R/releases | grep -v '^\.' | tail -1); echo $REL
head -40 $R/releases/$REL/RELEASE.json   # sha, runtimes (bun, node + ABI), lockfile hashes, pre-flight
```

The ops scripts need no `node_modules` of their own; the release gets its own during the build.

- **Rollback:**
  ```bash
  chmod -R u+w $R/releases/$REL && rm -rf $R/releases/$REL
  git -C $OLD worktree remove $R/src
  ```

## Step 3 — Snapshot today's state (no impact; this is the rollback point)

Both are read-only snapshots (`VACUUM INTO`); they never lock the writer.

```bash
mkdir -p $R/shared/backups/pre-migration
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $OLD/data/bastrade.db $R/shared/backups/pre-migration/core.db
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $WT/data/auth.db       $R/shared/backups/pre-migration/auth.db
sudo cp -p /etc/systemd/system/bastrade.service     /etc/systemd/system/bastrade.service.pre-r5
sudo cp -p /etc/systemd/system/bastrade-web.service /etc/systemd/system/bastrade-web.service.pre-r5
sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak.pre-r5
```

Each snapshot prints `integrity_check ok` and the row counts. Note the counts.

- **Rollback:** nothing to undo (copies only).

## Step 4 — Stop the services (DOWNTIME STARTS)

```bash
sudo systemctl stop bastrade-web
sudo systemctl stop bastrade            # the core drains (≤ 20 s) and checkpoints the WAL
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
install -m 600 $WT/.env  $R/shared/web.env

# the core DB and the auth DB
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $OLD/data/bastrade.db $R/shared/data/bastrade.db
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $WT/data/auth.db       $R/shared/web-data/auth.db
chmod 644 $R/shared/data/bastrade.db

# the scrip-master cache (optional: the core re-downloads it)
cp -p $OLD/data/scripmaster.json $R/shared/data/ 2>/dev/null || true

# recordings, if RECORDER_ENABLED was on (same disk: an instant rename)
[ -d $OLD/data/recordings ] && mv $OLD/data/recordings $R/shared/data/recordings
```

Then **edit `$R/shared/.env`** so every path is absolute and points into `shared/`. Add or replace
these lines:

```
DB_PATH=/home/prince/bastrade/shared/data/bastrade.db
ANGEL_INSTRUMENT_MASTER_CACHE_PATH=/home/prince/bastrade/shared/data/scripmaster.json
RECORDER_DIR=/home/prince/bastrade/shared/data/recordings
```

Also check: `PORT` (8080) and `BIND_HOST` (127.0.0.1) are unchanged, and `NSE_HOLIDAYS` is set
(pre-live check 6).

**Edit `$R/shared/web.env`:**
- `AUTH_DB_PATH=/home/prince/bastrade/shared/web-data/auth.db`;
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
sudo systemctl start bastrade
journalctl -u bastrade -n 50 --no-pager              # boot_listening_first … worker started; no EPERM
curl -s http://127.0.0.1:8080/health                 # {"ok":true,"service":"bastrade",…,"ready":true}
readlink /proc/$(systemctl show -p MainPID --value bastrade)/cwd   # → $R/releases/$REL
```

- **If the journal shows `EPERM` / `Operation not permitted`** from bun (a syscall the
  `SystemCallFilter` denies):
  1. Comment out `SystemCallFilter=` and `SystemCallErrorNumber=` in `/etc/systemd/system/bastrade.service`.
  2. `sudo systemctl daemon-reload && sudo systemctl restart bastrade`.
  3. Note which call it was (tell the developer).
- **If the core fails on a path** (the DB, the scrip cache): fix the absolute paths in `$R/shared/.env`
  (step 5). `ProtectSystem=strict` makes everything outside `$R/shared` read-only.
- **Rollback:**
  ```bash
  sudo systemctl stop bastrade
  sudo cp -p /etc/systemd/system/bastrade.service.pre-r5 /etc/systemd/system/bastrade.service
  rm $R/current
  sudo systemctl daemon-reload && sudo systemctl start bastrade      # the old unit, the old DB
  ```

## Step 7 — Install the new dashboard unit and start it

```bash
sudo install -m 0644 $R/releases/$REL/deploy/systemd/bastrade-web.service /etc/systemd/system/bastrade-web.service
sudo systemctl daemon-reload
sudo systemctl start bastrade-web
journalctl -u bastrade-web -n 30 --no-pager           # "[bastrade-web] listening on http://127.0.0.1:3000"
curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login     # 200
```

Log in through the public URL (it still goes through the OLD Caddy config, which routes the same way)
and check that the operator account works. The auth DB was copied, so the password is unchanged.

- **Rollback:**
  ```bash
  sudo systemctl stop bastrade-web
  sudo cp -p /etc/systemd/system/bastrade-web.service.pre-r5 /etc/systemd/system/bastrade-web.service
  sudo systemctl daemon-reload && sudo systemctl start bastrade-web
  ```

DOWNTIME ENDS here (the core and the dashboard are up from the release).

## Step 8 — Prove a deploy and a rollback on the new layout (optional, recommended)

```bash
sudo -v
# From now on the deploy TOOL runs from the current release; the SOURCE is the $R/src worktree.
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --root $R --repo $R/src --ref v2.0.0   # a 2nd release of the same tag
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
  sudo cp -p /etc/caddy/Caddyfile.bak.pre-r5 /etc/caddy/Caddyfile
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
`systemctl show`). Either run `sudo -v` before each deploy, or allow exactly those commands with
`sudo visudo -f /etc/sudoers.d/bastrade-deploy`:

```
prince ALL=(root) NOPASSWD: /usr/bin/systemctl restart bastrade, /usr/bin/systemctl restart bastrade-web, /usr/bin/systemctl stop bastrade, /usr/bin/systemctl stop bastrade-web
```

- **Rollback:** `sudo rm /etc/sudoers.d/bastrade-deploy`.

## After a week

- Keep `$OLD` as a dev checkout. It is no longer the runtime: editing it, switching branches or
  pruning its worktrees cannot affect production. The tanstack worktree can be removed whenever Prince
  likes.
- `$OLD/data/bastrade.db` and the old `.env` files are stale copies. Archive them (or
  `rm $OLD/.env.bak*`) once you are sure. **Never** copy the old DB back over the shared one: it
  predates everything since the migration.
- Update `docs/deploy/README.md` / HANDOFF: "redeploy" now means `scripts/ops/deploy.ts`.

## Full rollback (back to today's layout)

```bash
sudo systemctl stop bastrade-web bastrade
sudo cp -p /etc/systemd/system/bastrade.service.pre-r5     /etc/systemd/system/bastrade.service
sudo cp -p /etc/systemd/system/bastrade-web.service.pre-r5 /etc/systemd/system/bastrade-web.service
sudo cp -p /etc/caddy/Caddyfile.bak.pre-r5 /etc/caddy/Caddyfile && sudo caddy validate --config /etc/caddy/Caddyfile
[ -d $R/shared/data/recordings ] && mv $R/shared/data/recordings $OLD/data/recordings
sudo systemctl daemon-reload
sudo systemctl start bastrade bastrade-web && sudo systemctl reload caddy
curl -s http://127.0.0.1:8080/health && curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login
```

**About the data written after the migration.** It lives in `$R/shared/data/bastrade.db`. If the new
layout ran for a while (capital confirms, paper trades), decide before switching back:
- copy it back over `$OLD/data/bastrade.db` (stop the core first, and remove the old `-wal`/`-shm`
  first); or
- accept the pre-migration state.

Today's `main` code is older than v2. It ignores the additive v2 columns and tables, but it has no
idea of the inbox or of futures.

## Appendix — the live units vs the templates

Generated 2026-12-03 from `/etc/systemd/system/bastrade*.service` (read-only) and `deploy/systemd/`, with comments and blank lines stripped. `systemd-analyze security --offline` scores: live **9.0 UNSAFE** → templates **1.6 OK**. Both templates pass `systemd-analyze verify`.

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

### bastrade-web.service

```diff
--- live/bastrade-web.service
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
-WorkingDirectory=/home/prince/BasTrade/.worktrees/tanstack-control-plane/web
-EnvironmentFile=/home/prince/BasTrade/.worktrees/tanstack-control-plane/web/.env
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

- **Where it runs:** `/home/prince/BasTrade` (the dev checkout) and the tanstack worktree → `/home/prince/bastrade/current`. The env files come from `shared/`.
- **What runs:** `~/.bun/bin/bun run start` (a wrapper process, plus the global bun) → the release's own `runtime/bun src/index.ts`. For the dashboard: fnm's Node → the release's own `runtime/node`.
- **Restarts:** `Restart=always` with a start limit that could never trip (R21) → `Restart=on-failure`, at most 10 starts in 5 min. After that the unit enters `failed` (and pages, once R4's `OnFailure=` is enabled).
- **Stop:** the core gets 30 s with `KillMode=mixed`, which covers its 20 s drain.
- **Priority on the shared VM:** `OOMScoreAdjust=-800`, `CPUWeight=1000`, `Nice=-5`, `MemoryMax=1G` for the core. The dashboard gets `CPUWeight=200` and `MemoryMax=768M`.
- **Sandbox:** read-only system and home, with `shared/` (core) or `shared/web-data` (dashboard) as the only writable path. Also a private /tmp, no new privileges, no capabilities, and a syscall filter (EPERM, not kill).
