# Runbook: the FIRST migration to the release layout (one time)

Wave 2 R5. **Not executed by the build batch. The lead runs it with Prince.** It starts from the
production layout **as of 3 Dec 2026**: v2 deployed by hand, tag `prod-v2-20261203` = `23a91b2`.

**Scope (Prince, 3 Dec 2026).** Move production into release folders, with shared state outside
them. The systemd units change **only their paths**: `WorkingDirectory`, `EnvironmentFile`, and the
binary in `ExecStart`, plus `Environment=BASTRADE_ROOT` (and `User=` when production moves to another
user). There is no hardening, and no backup or Caddy change.

**Nothing is hand-edited.** The units are rendered from `deploy/systemd/*.service.in` for the root
`$R` and the user `$U` by the release build itself (step 2, into `$R/releases/$REL/units/`); this
runbook installs those files as they are (`docs/runbooks/deploy.md` §9). The root and user are not
fixed: `$R` is any clean absolute path (default `~/bastrade`), `$U` the user production runs as
(`prince-dev` from 5 Dec 2026).

| | Today (3 Dec 2026) | After |
|---|---|---|
| core code | `/home/prince/BasTrade`: the dev checkout, branch `main` @ 23a91b2, `~/.bun/bin/bun run start` | `$R/current` → an immutable release, `runtime/bun src/index.ts` |
| core env | `/home/prince/BasTrade/.env` (has `RECORDER_ENABLED=1`) | `$R/shared/.env` |
| core DB | `/home/prince/BasTrade/data/bastrade.db` (WAL mode) | `$R/shared/data/bastrade.db` |
| recordings, scrip cache | `/home/prince/BasTrade/data/recordings/`, `data/scripmaster.json` | `$R/shared/data/` |
| dashboard code | the detached worktree `/home/prince/BasTrade/.worktrees/prod/web`, built in place (`dist/`, `node_modules`), fnm's node | `$R/current/web`, `runtime/node server.mjs` |
| dashboard env | `/home/prince/BasTrade/.worktrees/prod/web/.env` | `$R/shared/web.env` |
| dashboard auth DB | `AUTH_DB_PATH` → the OLD worktree's `/home/prince/BasTrade/.worktrees/tanstack-control-plane/web/data/auth.db` | `$R/shared/web-data/auth.db` |
| units | `bastrade.service` (June, no drop-in, `User=prince`); `bastrade-web.service` + drop-in `bastrade-web.service.d/20-prod-v2.conf` (WorkingDirectory + EnvironmentFile → `.worktrees/prod/web`) | rendered into `$R/releases/$REL/units/` for `$U` and `$R`: the same units with the release-layout paths, `User=$U` and `BASTRADE_ROOT=$R` (the drop-in is retired), plus the disk-check timer |
| manual backups | `/home/prince/bastrade-backups/` (mode 700) | **untouched**. A different path from the new root `$R` |

**When:** a weekend, or a weekday after 15:40 IST, with no open positions. About 45 minutes; the
downtime (steps 4–7) is about 10 minutes.

**Nothing is deleted.** The checkout, both worktrees, the `.env` files, the old units and the drop-in
are all left in place (the drop-in is renamed, not deleted), so every step can be undone. Each step
has its own **Rollback**. The **Full rollback** at the end undoes everything.

**Who types what.**

- **`[prince]` marks every `sudo` command.** That covers `install`, `cp`, `mv` and `rm` in `/etc`;
  `systemctl daemon-reload`, `enable` and `disable --now`; and `visudo`. They run as the sudoer,
  user `prince`: Prince types them, or approves them one by one.
- **A production user's sudo rule never covers them.** `prince-dev`'s rule allows only
  `systemctl start|stop|restart` of single BasTrade units (`sudo -l -U prince-dev`).
- **Everything else is ordinary user work, as `$U`** (see the conventions below).
- **When `$U` is `prince`,** it is all one shell.
- **When `$U` is another user** (`prince-dev`, 5 Dec 2026), run the `[prince]` lines in a second
  shell, as `prince`. Set `U`, `R`, `REL`, `PRE` and `FLAG` there to the values `$U`'s shell prints
  (`echo $U $R $REL`), because `$HOME` and `id -un` differ there. The move runbook
  (`docs/runbooks/2026-12-05-move-to-prince-dev.md`) already splits every step this way.

**Run everything in tmux** (`tmux new -s migrate`), so an SSH drop cannot kill a step midway.

**The maintenance flag.** Step 4 creates `$R/shared/MAINTENANCE` before anything is stopped, and
step 7 removes it once both services pass their checks. While it exists, R4's watchdog does not
restart or page. If R4's watchdog timer is already installed, you may instead
**[prince]** `sudo systemctl stop bastrade-watchdog.timer` for the duration. **Never leave the flag behind:** while
it exists, a crashed core is not restarted (R4's watchdog pages after 30 min). Every rollback below
removes it too.

**Moved, not copied.** Step 5 renames the originals (the DBs with their `-wal`/`-shm`, and both
`.env` files with the live credentials) to `*.pre-r5` after snapshotting them. Nothing can then
start a second core on the old DB or the old credentials by accident. The rollbacks rename them back.

Conventions. **Run this runbook as the user production will run as** (`$U`): `$R` and everything in
it must belong to that user, and the units are rendered for it.

```bash
export U=$(id -un)                                     # the production user: the units' User= (prince-dev from 5 Dec 2026)
export R=$HOME/bastrade                                # the new root (any clean absolute path; the tools default to ~/bastrade)
export BASTRADE_ROOT=$R                                # every ops tool below then uses $R, even without --root
export OLD=/home/prince/BasTrade                       # the dev checkout (the core runtime on 3 Dec 2026)
export WEB=$OLD/.worktrees/prod/web                    # the dashboard runtime on 3 Dec 2026
export AUTHDB=$(sed -n 's/^AUTH_DB_PATH=//p' $WEB/.env); echo $AUTHDB   # today: …/tanstack-control-plane/web/data/auth.db
export BUN=$(command -v bun); echo $BUN                # the bun that builds the first release (the release pins a copy)
export PRE=$R/shared/backups/pre-migration             # this migration's own rollback copies
export FLAG=$R/shared/MAINTENANCE                      # R4's watchdog stands down while it exists
```

`OLD`, `WEB` and `AUTHDB` are where production runs on 3 Dec 2026, as `prince`. When `$U` is another
user, `$U` must be able to read them for steps 3 and 5 (`/home/prince` is not world-readable); the
user move arranges that, or runs those copies as `prince`.

---

## Step 0 — Decide what goes live (before the day)

The first release is a **pushed tag** of a commit that contains R5 (`scripts/ops/`,
`deploy/systemd/`) and the unit templates (`deploy/systemd/*.service.in`,
`scripts/ops/render-units.ts`). It should also contain R4 (alerting) if R4 has merged. `prod-v2-20261203`
predates R5, so tag the merged `feat/v2`:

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
mkdir -p $R/releases $R/logs $R/shared/{data,web-data,backups,ops-state} $PRE/etc
chmod 700 $R/shared $R/shared/backups
```

- **Rollback:** `rm -rf $R` (nothing uses it yet).

## Step 2 — Build the first release, without switching (no impact on the running system)

The deploy SOURCE is a clean, dedicated worktree at `$R/src`. Its `origin` is the real remote, so the
"pushed to origin" check is real.

`--build-only` builds, runs the tests and finalizes the release. It does not touch the DB, the units
or the running services. It is refused inside the quiet windows (default 08:40–15:40 IST on NSE
trading days), because the test run loads the shared VM.

```bash
git -C $OLD fetch origin --tags
git -C $OLD worktree add --detach $R/src $TAG          # the deploy source (only ever used for builds)
cd $R/src
$BUN scripts/ops/deploy.ts --ref $TAG --root $R --repo $R/src --unit-user $U --build-only
export REL=$(ls $R/releases | grep -v '^\.' | tail -1); echo $REL
head -40 $R/releases/$REL/RELEASE.json   # sha, runtimes (bun, node + ABI), lockfile hashes, units (user, root), pre-flight
```

The build rendered the release's systemd units for `$U` and `$R` into `$R/releases/$REL/units/`.
Check them now (no sudo; nothing is installed):

```bash
cd $R/releases/$REL/units
grep -h -E '^(User|WorkingDirectory|EnvironmentFile|Environment=BASTRADE_ROOT|ExecStart)=' bastrade.service bastrade-web.service
#   User=$U, WorkingDirectory=$R/current(/web), EnvironmentFile=$R/shared/(.env|web.env),
#   Environment=BASTRADE_ROOT=$R, ExecStart=$R/current/runtime/(bun src/index.ts|node server.mjs)
grep -h '^User=' *.service | sort -u                    # exactly one line: User=$U
cd -
```

(`systemd-analyze verify` comes in step 6: it checks `$R/current/runtime/bun` exists, and `current`
is only created there.)

`--unit-user` defaults to `$BASTRADE_USER`, else whoever runs the deploy; it is spelled out here.

If the pre-flight fails on a test timeout while the shared VM is busy (it runs the whole suite
serially, with a 20 s per-test limit), just run the same command again; it builds a fresh release.

- **Rollback:**
  ```bash
  chmod -R u+w "$R/releases/${REL:?}" && rm -rf "$R/releases/${REL:?}"     # ${REL:?} never lets an empty REL widen the rm
  git -C $OLD worktree remove $R/src
  ```

## Step 3 — Copy today's state aside and PREPARE the env files (no impact; the rollback point)

Everything here happens while production runs, which keeps the downtime (steps 4–7) short. The DB
copies are read-only snapshots (`VACUUM INTO`); they never lock the writer. The unit files are
world-readable, so they are copied without sudo.

```bash
ls -la $OLD/data $(dirname $AUTHDB)                # inventory: what is there before anything moves
du -sh $OLD/data/recordings 2>/dev/null            # how much the recorder holds (moved in step 5)
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $OLD/data/bastrade.db $PRE/core.db
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $AUTHDB               $PRE/auth.db
cp -p /etc/systemd/system/bastrade.service /etc/systemd/system/bastrade-web.service $PRE/etc/
cp -p /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf $PRE/etc/

# PREPARE the env files now (mode 600), so step 5 only has to move data; record the ORIGINALS'
# checksums, so step 5 can prove they did not change meanwhile without printing a single secret:
install -m 600 $OLD/.env $R/shared/.env
install -m 600 $WEB/.env $R/shared/web.env
sha256sum $OLD/.env $WEB/.env > $PRE/env.sha256
```

Each snapshot prints `integrity_check ok` and its row counts. Note the counts.

**Edit `$R/shared/.env`** so every path is absolute and points into `shared/`. Add or replace these
lines (the command prints them with `$R` expanded):

```bash
printf 'DB_PATH=%s\nANGEL_INSTRUMENT_MASTER_CACHE_PATH=%s\nRECORDER_DIR=%s\n' \
  "$R/shared/data/bastrade.db" "$R/shared/data/scripmaster.json" "$R/shared/data/recordings"
```

Do **not** add `BASTRADE_ROOT` (or `BASTRADE_USER`) to it: the units set the root themselves, and a
value here would override theirs (deploy and rollback refuse a `BASTRADE_ROOT` naming another root).

**Edit `$R/shared/web.env`:**
- `AUTH_DB_PATH=$R/shared/web-data/auth.db`, with `$R` expanded (`echo $R/shared/web-data/auth.db`)
  — today it points at the OLD tanstack worktree;
- `BETTER_AUTH_URL=https://bastrade.princem.si` (unchanged);
- `PORT=3000`;
- `HOST=127.0.0.1`.

Then check both files. **Never print the secrets: count, don't cat.**

```bash
grep -n /home/prince/BasTrade $R/shared/*.env && echo "FIX THE PATHS ABOVE" || echo "no old paths left"
grep -n '\$R' $R/shared/*.env && echo "EXPAND \$R ABOVE" || echo "no literal \$R"
grep -c '^BASTRADE_ROOT=' $R/shared/.env         # 0
grep -c '^TELEGRAM_' $R/shared/.env              # 2 if R4 alerting is on (bot token + chat id), else 0
grep -c '^HEALTHCHECKS' $R/shared/.env
grep -E '^(PORT|BIND_HOST|RECORDER_ENABLED)=' $R/shared/.env  # 8080, 127.0.0.1, 1 — values that are not secret
grep -c '^NSE_HOLIDAYS=' $R/shared/.env          # 1
```

- **Rollback:** `rm -f $R/shared/.env $R/shared/web.env` (the copies). The rest is copies only.
  `/home/prince/bastrade-backups/` is not touched.

## Step 4 — Raise the maintenance flag, then stop the services (DOWNTIME STARTS)

```bash
printf 'reason=first migration to the release layout\nstarted=%s\nuser=%s\n' "$(date -u +%FT%TZ)" "$USER" > $FLAG
sudo systemctl stop bastrade-web   # [prince]
sudo systemctl stop bastrade            # [prince] the core drains (≤ 20 s), flushes the recorder, checkpoints the WAL
systemctl is-active bastrade bastrade-web   # → inactive inactive
```

- **Rollback:**
  ```bash
  sudo systemctl start bastrade && sudo systemctl start bastrade-web   # [prince]
  rm -f $FLAG
  ```

## Step 5 — Move the state into `shared/`

The core is stopped, so the DB is quiet. The copy is still made with `VACUUM INTO`: one
self-contained file, never a half-copied WAL. The env files were prepared in step 3.

```bash
# the original env files must not have changed since step 3 (prints only OK / FAILED, never a value).
# FAILED: someone edited them meanwhile; redo step 3's copy + edits before continuing.
sha256sum -c $PRE/env.sha256

# the core DB and the auth DB (snapshots of the now-quiet files), owner-only
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $OLD/data/bastrade.db $R/shared/data/bastrade.db
$BUN $R/releases/$REL/scripts/ops/snapshot-db.ts $AUTHDB               $R/shared/web-data/auth.db
chmod 600 $R/shared/data/bastrade.db $R/shared/web-data/auth.db

# the scrip-master cache (optional: the core re-downloads it)
cp -p $OLD/data/scripmaster.json $R/shared/data/ 2>/dev/null || true

# recordings (RECORDER_ENABLED=1 today). Same disk, so this is an instant rename, not a copy.
[ -d $OLD/data/recordings ] && mv $OLD/data/recordings $R/shared/data/recordings

# MOVED, not copied: retire the originals so nothing can start on the old DB / old credentials.
for f in $OLD/data/bastrade.db $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm \
         $AUTHDB $AUTHDB-wal $AUTHDB-shm $OLD/.env $WEB/.env; do
  [ -e "$f" ] && mv "$f" "$f.pre-r5"
done
ls $OLD/data/bastrade.db* $AUTHDB* $OLD/.env* $WEB/.env*            # only *.pre-r5 (and .env.example) left
```

- **Rollback:**
  ```bash
  [ -d $R/shared/data/recordings ] && mv $R/shared/data/recordings $OLD/data/recordings
  for f in $OLD/data/bastrade.db $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm \
           $AUTHDB $AUTHDB-wal $AUTHDB-shm $OLD/.env $WEB/.env; do
    [ -e "$f.pre-r5" ] && mv "$f.pre-r5" "$f"
  done
  # remove the copies WITH their -wal/-shm: a stray WAL would be replayed onto a retry's fresh copy
  rm -f $R/shared/data/bastrade.db{,-wal,-shm} $R/shared/web-data/auth.db{,-wal,-shm}
  ls $R/shared/data/bastrade.db* $R/shared/web-data/auth.db* 2>/dev/null && echo "STRAY FILES: remove them before retrying" || echo "clean"
  ```
  The originals were renamed, never modified. `snapshot-db.ts` also refuses a destination with a
  stray `-wal`/`-shm`. The prepared env files stay (step 3's rollback removes them). Then do step 4's
  rollback.

## Step 6 — Install the core unit (rendered; new paths only) and start it from the release

```bash
ln -s releases/$REL $R/current                       # first time: a plain symlink
(cd $R/current/units && systemd-analyze verify --man=no *.service *.timer && echo VERIFIED)   # silent + VERIFIED, else stop
diff $PRE/etc/bastrade.service $R/current/units/bastrade.service   # only User= (if $U is not prince), WorkingDirectory,
                                                                  # EnvironmentFile, ExecStart, Environment=BASTRADE_ROOT (+ comments)
sudo install -m 0644 $R/current/units/bastrade.service /etc/systemd/system/bastrade.service   # [prince]
sudo systemctl daemon-reload   # [prince]
sudo systemctl start bastrade   # [prince]
journalctl -u bastrade -n 60 --no-pager              # boot_listening_first … the worker started
curl -s http://127.0.0.1:8080/health                 # {"ok":true,"service":"bastrade",…,"ready":true}
readlink /proc/$(systemctl show -p MainPID --value bastrade)/cwd   # → $R/releases/$REL
systemctl show -p User -p Environment bastrade        # User=$U, … BASTRADE_ROOT=$R
```

- **If the core fails on a path** (the DB, the scrip cache, the recordings): fix the absolute paths in
  `$R/shared/.env` (step 5) and restart.
- **R4 alerting** (if R4 has merged). Install from the release's rendered units, per R4's
  `docs/runbooks/alerts.md`:
  ```bash
  cd $R/current/units
  sudo install -m 0644 -t /etc/systemd/system bastrade-alert@.service bastrade-watchdog.service bastrade-watchdog.timer   # [prince]
  sudo install -D -m 0644 bastrade.service.d/r4-alerting.conf     /etc/systemd/system/bastrade.service.d/r4-alerting.conf   # [prince]
  sudo install -D -m 0644 bastrade-web.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # [prince]
  sudo systemctl daemon-reload   # [prince]
  cd -
  BASTRADE_ROOT=$R $R/current/runtime/bun $R/current/scripts/health-watchdog.ts --print-maintenance-file   # → $FLAG
  systemctl show -p Environment bastrade-watchdog      # … BASTRADE_ROOT=$R … (the unit's own env)
  ```
  The `--print-maintenance-file` line asks the watchdog which flag it obeys. It exits at once,
  probing nothing, and must print `$FLAG`, the file the deploy tools use. It runs with your shell's
  env; `systemctl show` confirms the unit gives the watchdog the same `BASTRADE_ROOT`.
  Enable `bastrade-watchdog.timer` **after step 7**. Until then the flag keeps the watchdog quiet
  anyway.
- **Rollback:**
  ```bash
  sudo systemctl stop bastrade   # [prince]
  sudo install -m 0644 $PRE/etc/bastrade.service /etc/systemd/system/bastrade.service   # [prince]
  sudo rm -f /etc/systemd/system/bastrade.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # [prince] BOTH, if installed above
  rm $R/current
  sudo systemctl daemon-reload   # [prince]
  ```
  Then do step 5's rollback (which renames the originals back), and step 4's (which starts the old
  units and removes the flag).

## Step 7 — The dashboard: retire the drop-in, install the unit (new paths only), start it

The drop-in `20-prod-v2.conf` overrides `WorkingDirectory` and `EnvironmentFile`. **Left in place, it
would keep the dashboard on `.worktrees/prod/web` even with the new unit.** Rename it: systemd only
reads `*.conf` there, and renaming keeps it for the rollback.

```bash
sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5   # [prince]
sudo install -m 0644 $R/current/units/bastrade-web.service /etc/systemd/system/bastrade-web.service   # [prince]
sudo systemctl daemon-reload   # [prince]
systemctl cat bastrade-web | grep -E '^# /|^User=|^WorkingDirectory=|^Environment|^ExecStart='
#   must show ONLY /etc/systemd/system/bastrade-web.service (plus R4's r4-alerting.conf if installed),
#   User=$U, WorkingDirectory=$R/current/web, EnvironmentFile=$R/shared/web.env,
#   Environment=BASTRADE_ROOT=$R, ExecStart=$R/current/runtime/node server.mjs
sudo systemctl start bastrade-web   # [prince]
journalctl -u bastrade-web -n 30 --no-pager           # "[bastrade-web] listening on http://127.0.0.1:3000"
curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login     # 200
readlink /proc/$(systemctl show -p MainPID --value bastrade-web)/cwd       # → $R/releases/$REL/web
```

Log in through the public URL (Caddy is unchanged and routes as before). The auth DB was copied, so
the operator password is unchanged. When both services pass:

```bash
rm -f $FLAG                                            # the watchdog may act again
sudo systemctl enable --now bastrade-watchdog.timer    # [prince] only if R4's watchdog was installed in step 6
```

- **Rollback** (the dashboard only; the core stays on the release):
  ```bash
  sudo systemctl disable --now bastrade-watchdog.timer 2>/dev/null || true   # [prince] if this step enabled it
  sudo systemctl stop bastrade-web   # [prince]
  for f in $AUTHDB $AUTHDB-wal $AUTHDB-shm $WEB/.env; do [ -e "$f.pre-r5" ] && mv "$f.pre-r5" "$f"; done   # its originals back
  sudo install -m 0644 $PRE/etc/bastrade-web.service /etc/systemd/system/bastrade-web.service   # [prince]
  sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5 /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf   # [prince]
  sudo rm -f /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # [prince] its OnFailure handler runs from $R/current
  sudo systemctl daemon-reload && sudo systemctl start bastrade-web      # [prince] back on .worktrees/prod/web
  rm -f $FLAG
  ```

DOWNTIME ENDS here: the core and the dashboard both run from the release.

## Step 8 — Prove a deploy and a rollback on the new layout (optional, recommended)

```bash
sudo -v                                     # as $U, and only if $U's sudo rule asks for a password (step 10 makes it NOPASSWD)
# From now on the deploy TOOL runs from the current release; the SOURCE is the $R/src worktree.
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --root $R --repo $R/src --unit-user $U --ref $TAG   # a 2nd release of the same tag
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --root $R --list
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --root $R    # back to $REL; type ROLLBACK
ls $FLAG 2>/dev/null || echo "no flag left behind"
```

- Both runs end with the health gate passing.
- Both raise the maintenance flag while they restart and remove it at the end.
- `logs/history.jsonl` shows a deploy and then a rollback.
- **Rollback:** `rollback.ts --to <the release you want>`.

## Step 9 — The disk-free alert (monitoring)

```bash
sudo install -m 0644 $R/current/units/bastrade-disk-check.service $R/current/units/bastrade-disk-check.timer /etc/systemd/system/   # [prince]
grep -E '^(User|Environment|ExecStart)=' /etc/systemd/system/bastrade-disk-check.service   # User=$U, BASTRADE_ROOT=$R, … --root $R
sudo systemctl daemon-reload && sudo systemctl enable --now bastrade-disk-check.timer   # [prince]
sudo systemctl start bastrade-disk-check.service && journalctl -u bastrade-disk-check -n 5 --no-pager   # [prince]
#   "disk N GB free (floor 50 GB …): ok; release: ok"
#   "usage: …/shared does not exist — wrong root?" (exit 2, the unit FAILS) means the unit names the wrong root
```

It raises P1 `disk_low` below 50 GB free (`DISK_MIN_FREE_GB` in an optional `$R/shared/ops.env`; see
`deploy/ops.env.example`). It also raises P1 `release_damaged` if `current` loses `node_modules`, its
runtime, its build or a shared link.

- **Rollback:**
  ```bash
  sudo systemctl disable --now bastrade-disk-check.timer   # [prince]
  sudo rm /etc/systemd/system/bastrade-disk-check.{service,timer}   # [prince]
  sudo systemctl daemon-reload   # [prince]
  ```

## Step 10 — Optional: deploy without a sudo password

`deploy.ts` and `rollback.ts` run `sudo -n systemctl {restart,stop} bastrade|bastrade-web`. They also
read `systemctl show`, which needs no sudo. R4's watchdog runs `sudo -n systemctl restart bastrade.service`.

Either run `sudo -v` before each deploy (the watchdog then cannot restart anything), or allow exactly
those commands with **[prince]** `sudo visudo -f /etc/sudoers.d/bastrade-deploy`, with `<user>` replaced by `$U`
(sudoers does not expand variables):

```
<user> ALL=(root) NOPASSWD: /usr/bin/systemctl restart bastrade, /usr/bin/systemctl restart bastrade.service, /usr/bin/systemctl restart bastrade-web, /usr/bin/systemctl stop bastrade, /usr/bin/systemctl stop bastrade-web
```

When production later moves to another user, this rule must name the new user.

- **Rollback:** **[prince]** `sudo rm /etc/sudoers.d/bastrade-deploy`.

## After a week

- Keep `$OLD` as a dev checkout. It is no longer the runtime: editing it, switching branches, or
  pruning `.worktrees/prod` and `.worktrees/tanstack-control-plane` cannot affect production. Remove
  those two worktrees whenever Prince likes; the auth DB now lives in `shared/web-data`.
- Delete the disabled drop-in once you are sure:
  **[prince]** `sudo rm /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5`.
- The `*.pre-r5` originals (the old DBs, both old `.env` files) and `$PRE` are stale. Archive or delete
  them once you are sure; the old `.env` holds live credentials. **Never** copy the old DB back over
  the shared one: it predates everything since the migration.
- Update `docs/deploy/README.md` / HANDOFF: "redeploy" now means `scripts/ops/deploy.ts`.

## Full rollback (back to the 3 Dec 2026 layout)

In tmux. **The watchdog goes FIRST**, so it cannot restart anything mid-way. Its units point at the
new layout, so it stays off afterwards.

```bash
sudo systemctl disable --now bastrade-watchdog.timer 2>/dev/null || true   # [prince] FIRST, incl. if step 7 enabled it
printf 'reason=full rollback of the release-layout migration\nstarted=%s\nuser=%s\n' "$(date -u +%FT%TZ)" "$USER" > $FLAG
sudo systemctl stop bastrade-web bastrade   # [prince]
sudo install -m 0644 $PRE/etc/bastrade.service     /etc/systemd/system/bastrade.service   # [prince]
sudo install -m 0644 $PRE/etc/bastrade-web.service /etc/systemd/system/bastrade-web.service   # [prince]
sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5 /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf   # [prince]
sudo rm -f /etc/systemd/system/bastrade.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # [prince]
[ -d $R/shared/data/recordings ] && mv $R/shared/data/recordings $OLD/data/recordings
for f in $OLD/data/bastrade.db $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm \
         $AUTHDB $AUTHDB-wal $AUTHDB-shm $OLD/.env $WEB/.env; do
  [ -e "$f.pre-r5" ] && mv "$f.pre-r5" "$f"        # the originals back (see the data note below FIRST)
done
sudo systemctl daemon-reload   # [prince]
sudo systemctl start bastrade bastrade-web   # [prince]
curl -s http://127.0.0.1:8080/health && curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login
rm -f $FLAG
```

Disable the disk-check timer from step 9 if it was installed.

**About the data written after the migration.** It lives in `$R/shared/data/bastrade.db` and
`$R/shared/web-data/auth.db`. The old units read `$OLD/data/bastrade.db` and `$AUTHDB` again. If the
new layout ran for a while (capital confirms, paper trades, a password change), decide before
starting the old units:
- copy the shared files back over the restored originals. Stop first. `snapshot-db.ts` refuses an
  existing destination and a stray WAL, so first move each restored original aside together with its
  `-wal`/`-shm`, for example:
  ```bash
  mv $OLD/data/bastrade.db $OLD/data/bastrade.db.pre-r5-original
  rm -f $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm
  ```
  Then copy the shared file back:
  ```bash
  $BUN $R/current/scripts/ops/snapshot-db.ts $R/shared/data/bastrade.db $OLD/data/bastrade.db
  ```
  Do the same for `$AUTHDB`. Or
- accept the pre-migration state.

If the release carries the same schema as the old code, either way the DB is compatible. **A release
with newer code (v3, the order types) migrates the DB:** before copying it back under older code, read
"Rolling the code back" in `docs/runbooks/2026-12-05-move-to-prince-dev.md`. In short:
- the migration is additive, and 23a91b2 runs on the migrated DB;
- switch code only when flat;
- restore a DB only when the new code damaged data.

## Appendix — the live units vs the templates

Generated 2026-12-03 (after the manual v2 deploy) from `/etc/systemd/system/bastrade*.service` and its drop-in, read-only, and from `deploy/systemd/` (now the `*.service.in` templates: `@USER@` and `@ROOT@` become `$U` and `$R` when rendered). Comments and blank lines are stripped. The live dashboard lines show what is in effect: the base unit with `20-prod-v2.conf` applied. Only the paths change, plus `BASTRADE_ROOT` and the user.

### bastrade.service

```diff
--- live/bastrade.service
+++ deploy/systemd/bastrade.service.in
@@ -4,10 +4,11 @@
 [Service]
 Type=simple
-User=prince
-WorkingDirectory=/home/prince/BasTrade
-EnvironmentFile=/home/prince/BasTrade/.env
-ExecStart=/home/prince/.bun/bin/bun run start
+User=@USER@
+WorkingDirectory=@ROOT@/current
+EnvironmentFile=@ROOT@/shared/.env
+Environment=BASTRADE_ROOT=@ROOT@
+ExecStart=@ROOT@/current/runtime/bun src/index.ts
 Restart=always
 RestartSec=3
 StandardOutput=journal
```

### bastrade-web.service (+ 20-prod-v2.conf in effect)

```diff
--- live/bastrade-web.service (+20-prod-v2.conf)
+++ deploy/systemd/bastrade-web.service.in
@@ -1,14 +1,14 @@
 [Unit]
 Description=BasTrade control-plane dashboard (TanStack Start / Node)
-Documentation=file:///home/prince/BasTrade/.worktrees/tanstack-control-plane/docs/deploy/README.md
 After=network-online.target
 Wants=network-online.target
 [Service]
 Type=simple
-User=prince
-WorkingDirectory=/home/prince/BasTrade/.worktrees/prod/web
-EnvironmentFile=/home/prince/BasTrade/.worktrees/prod/web/.env
-ExecStart=/home/prince/.local/share/fnm/node-versions/v24.16.0/installation/bin/node server.mjs
+User=@USER@
+WorkingDirectory=@ROOT@/current/web
+EnvironmentFile=@ROOT@/shared/web.env
+Environment=BASTRADE_ROOT=@ROOT@
+ExecStart=@ROOT@/current/runtime/node server.mjs
 Restart=always
 RestartSec=2
 TimeoutStopSec=15
```
