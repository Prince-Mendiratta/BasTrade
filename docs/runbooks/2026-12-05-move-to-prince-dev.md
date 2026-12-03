# Runbook: move BasTrade to the `prince-dev` user, combined with R5's first migration

**Status: DRAFT, revision 3, for the BasTrade lead session to check. Nothing runs without Prince's OK in that session.**

- **Revision 2** applied the lead's review of 3 Dec (verdict NOT_READY), items 1 and 6 to 11.
- **Revision 3** (the ops-render session, 3 Dec; the author session has ended) applies review-move's
  rev-2 findings 1 to 8. Review items 2 to 5 (rendered unit templates, one release root for the
  watchdog, the deploy tools and the disk check) are built on `feat/v2-ops-render`. This runbook
  assumes that branch is merged into `feat/v2` and tagged (M0.1).
- Commands match the code on `feat/v2-ops-render`:
  - `scripts/ops/render-units.ts --user --root --out`;
  - `deploy.ts --unit-user`;
  - `health-watchdog.ts --print-maintenance-file`;
  - the root `$BASTRADE_ROOT`, else `~/bastrade`.

  The base runbooks are that branch's `docs/runbooks/first-migration.md` and `docs/runbooks/deploy.md` (§9 covers the units).

## Open decisions for Prince (decide before M0)

1. **GitHub key on `prince-dev`.** Today `prince-dev` holds Prince's personal key, copied on his
   order. Anyone with the trader's SSH login, and every Claude session as `prince-dev`, can then act
   as Prince on GitHub: every repo, and his commit-signing key if it is the same key.
   - **A:** keep it, as ordered.
   - **B (recommended by the lead):** a new key, added as a write **deploy key on
     `Prince-Mendiratta/BasTrade` only**, and the copy of the personal key deleted. `prince-dev`
     then reaches BasTrade and nothing else.
2. **Who runs Claude sessions on BasTrade after the move.** The plan assumes all of them run as
   `prince-dev`, Prince's included, via SSH or `sudo -iu prince-dev`, on the reused Claude account.

## What and why

- **What:** everything BasTrade moves from the Linux user `prince` to `prince-dev`:
  - both services;
  - deploys;
  - the dev checkout, with all its worktrees;
  - the Claude sessions that work on BasTrade;
  - the trader's login.
- **Why:** Prince's order, 3 Dec 2026: the trader works as `prince-dev`, with full control. The lab and the engine are not separated.
- **How:** one production cutover, straight into R5's release layout at `/home/prince-dev/bastrade`.
- **Order (from the review):**
  1. Build the release on Friday evening.
  2. Cut production over on Saturday, while the dev checkout stays at `/home/prince/BasTrade`, so R5's own rollbacks work as written.
  3. Move the dev checkout last, only after production no longer uses it.
- **When:** Friday 4 Dec after 15:40 IST (the build only), then Saturday 5 Dec, daytime (NSE and MCX closed). Saturday's downtime is R5's steps 4 to 7, about 10 minutes.

## Already done (3 Dec)

| Item | State |
|---|---|
| User `prince-dev` | uid 2004, home `/home/prince-dev` (mode 750), shell bash, group `systemd-journal` |
| SSH login | The trader's key (comment "Pawan.Mendiratta") in `~/.ssh/authorized_keys` |
| GitHub | Prince's personal `id_ed25519`, copied on Prince's order ("re-use the ssh key for pushing"). See open decision 1 |
| sudo | `/etc/sudoers.d/prince-dev-bastrade`: start, stop and restart of the four `.service` names, plus R5's bare forms (`restart bastrade`, `restart bastrade-web`, `stop bastrade`, `stop bastrade-web`). **No `status`**: it was removed because it runs a pager as root. Tested: `status` as root is refused; `sudo -l -U prince-dev` lists only these |
| Claude Code | 2.1.335 in `~/.local/bin`. **Login pending** (M0.4) |
| `main` on origin | Pushed by the lead on 3 Dec; it was 457 commits ahead |

## Conventions

Set these in **both** shells, `prince`'s and `prince-dev`'s (one tmux window each):

```bash
export TAG=prince-dev-v2.1-20261204                # the release tag M0.1 pushes (use the real name)
export R=/home/prince-dev/bastrade                 # the new production root (R5 layout), owned by prince-dev
export OLD=/home/prince/BasTrade                   # the dev checkout; it stays here until M5
export WEB=$OLD/.worktrees/prod/web                # today's dashboard runtime
export MOVE=/home/prince/bastrade-backups/move     # this move's private copies (mode 700), not /tmp
export PRE=$R/shared/backups/pre-migration
export FLAG=$R/shared/MAINTENANCE
```

`prince`'s shell only:

```bash
export AUTHDB=$(sed -n 's/^AUTH_DB_PATH=//p' $WEB/.env); echo $AUTHDB   # prince can read it
export BUNP=/home/prince/.bun/bin/bun
export SNAP=$MOVE/tool/scripts/ops/snapshot-db.ts  # extracted from $TAG in step 3
```

**Who runs what.** Run every step in tmux.

- **[prince]** = as `prince`.
- **[prince-dev]** = as `prince-dev`.
- **[sudo]** = typed or approved by Prince, as `prince` with sudo.

**`prince` cannot enter `/home/prince-dev`** (mode 750). So everything that reads or writes under
`$R` is either **[prince-dev]** or **[sudo]**:

- **[prince-dev]:**
  - the maintenance flag (write and `rm`);
  - `ln -s … $R/current`;
  - the env file edits;
  - every check that reads `$R`.
- **[sudo]:** moving and removing files there.
- **Globs:** a glob under `$R` typed in `prince`'s shell is expanded by `prince`, who cannot list
  `$R`. Such checks therefore use `sudo find` (the pattern stays quoted).

**What "`prince` cannot read `shared/.env`" proves.** `prince` is in the sudo group with passwordless
sudo. So that check proves only the file modes, not that `prince` has no access.

---

## M0. Before Friday evening (no impact on production)

1. **The repo changes (review items 2 to 5): merge `feat/v2-ops-render` into `feat/v2`.** It carries:
   - the unit templates `deploy/systemd/*.service.in` with `@USER@` and `@ROOT@`, the only source
     (no rendered unit is committed);
   - `scripts/ops/render-units.ts --user <login> --root <abs path> --out <new dir>`;
   - a `units/` folder in every release, rendered for the deploy's root and `--unit-user`;
   - `Environment=BASTRADE_ROOT=` in every unit;
   - ONE root (`scripts/ops/lib/root.ts`: `$BASTRADE_ROOT`, else `~/bastrade`), used by:
     - `health-watchdog.ts` for its maintenance flag;
     - `deploy.ts` and `rollback.ts`;
     - `disk-check.ts`, whose unit also passes `--root`.

   Then tag the merged `feat/v2` as `$TAG` (for example `prince-dev-v2.1-20261204`) and push the tag.
2. **Runtimes for building. [sudo]** Copied, not downloaded. The core has no native modules; better-sqlite3 comes from the release's `npm ci`.
   ```bash
   sudo install -d -o prince-dev -g prince-dev /home/prince-dev/.bun/bin /home/prince-dev/.local/node
   sudo install -m 755 -o prince-dev -g prince-dev /home/prince/.bun/bin/bun /home/prince-dev/.bun/bin/bun
   sudo cp -a /home/prince/.local/share/fnm/node-versions/v24.16.0/installation /home/prince-dev/.local/node/v24.16.0
   sudo chown -R prince-dev:prince-dev /home/prince-dev/.local/node
   echo 'export PATH="$HOME/.bun/bin:$HOME/.local/node/v24.16.0/bin:$HOME/.local/bin:$PATH"; export BASTRADE_ROOT=/home/prince-dev/bastrade' | sudo tee -a /home/prince-dev/.profile >/dev/null
   sudo -iu prince-dev bash -lc 'bun --version; node --version; echo $BASTRADE_ROOT'   # 1.4.5, v24.16.0, /home/prince-dev/bastrade
   ```
   `BASTRADE_ROOT` in the profile equals the default (`~/bastrade`). It is spelled out so every ops
   tool `prince-dev` runs uses `$R`. **Never** put it in `$R/shared/.env`: the units set it, and
   deploy / rollback refuse a `shared/.env` that names another root.
3. **Git identity for `prince-dev`. [prince-dev]**
   - It has no `~/.gitconfig`. Set `user.name` and `user.email` to match how Prince wants BasTrade commits signed.
   - This depends on open decision 1.
4. **Claude login. [Prince, once]**
   - Run `sudo -iu prince-dev`, then `claude`, then `/login` with the account to reuse.
   - Do not copy a credential file: Claude refresh tokens are single-use, so two copies break each other (the header of the brain's `apps/claude-usage-collector/claude-use.sh`).
5. **Claude settings BasTrade sessions rely on.** Prince's user-level settings, MCP servers (Playwright for the dashboard e2e) and skills live in his `~/.claude`. The lead lists which ones BasTrade needs, and those are copied.
6. **Known break.** BasTrade sessions as `prince-dev` cannot read the brain at `/home/prince/new-creatr-os`, so the crawl4ai path used today stops working. The lab's vendored web tools (`lab/tools/web/`) replace it once their review fixes and Python environment are done.

## M1. Friday after 15:40 IST: build the first release (no impact; a failed build costs nothing)

**[prince-dev]** A plain clone, not a worktree of `$OLD`, so nothing in `prince-dev`'s tree depends
on `/home/prince`. **Do not create `$R/current` here:** it appears only in step 6. Until then nothing
may find a release through it.

```bash
mkdir -p $R/releases $R/logs $R/shared/{data,web-data,backups,ops-state} $PRE/etc
chmod 700 $R/shared $R/shared/backups
git clone git@github.com:Prince-Mendiratta/BasTrade.git $R/src
git -C $R/src fetch --tags && git -C $R/src checkout --detach $TAG
cd $R/src && bun install
bun scripts/ops/dry-run-deploy.ts                  # rehearsal under /tmp, no Angel: ends "units: 5 services … for user prince-dev …" and "PASS"
bun scripts/ops/deploy.ts --ref $TAG --root $R --repo $R/src --unit-user prince-dev --build-only
export REL=$(ls $R/releases | grep -v '^\.' | tail -1); echo $REL
head -40 $R/releases/$REL/RELEASE.json             # sha, runtimes, lockfile hashes, pre-flight
grep -A3 '"units": {' $R/releases/$REL/RELEASE.json  # "user": "prince-dev", "root": "/home/prince-dev/bastrade"

# The units to install on Saturday: rendered from the same tag, for prince-dev and $R.
bun scripts/ops/render-units.ts --user prince-dev --root $R --out $PRE/rendered
diff -r $PRE/rendered $R/releases/$REL/units && echo SAME   # the release rendered the identical set
grep -rnE '@(USER|ROOT)@|/home/prince/' $PRE/rendered         # prints NOTHING
grep -h -E '^(User|WorkingDirectory|EnvironmentFile|Environment|ExecStart)=' $PRE/rendered/*.service
(cd $PRE/rendered && systemd-analyze verify --man=no *.service *.timer 2>&1 | grep -vE '/current/runtime/(bun|node) is not executable')   # prints NOTHING
```

- `$PRE/rendered` holds every file that gets installed:
  - the 5 units: `bastrade`, `bastrade-web`, `bastrade-watchdog`, `bastrade-disk-check` and
    `bastrade-alert@`;
  - the 2 timers;
  - both `r4-alerting.conf` drop-ins, under `bastrade.service.d/` and `bastrade-web.service.d/`.
- **`systemd-analyze verify` here.** `current` does not exist yet, so verify exits 1 and prints exactly
  five lines, all filtered out above:
  - `bastrade-alert@i.service`, `bastrade-disk-check.service`, `bastrade.service` and
    `bastrade-watchdog.service`: `Command /home/prince-dev/bastrade/current/runtime/bun is not
    executable: No such file or directory`;
  - `bastrade-web.service`: the same for `…/current/runtime/node`.

  Any other line is a real problem: stop. The clean verify comes in step 6, after the `ln -s`.
- `render-units.ts` refuses a non-empty `--out`. If you re-run M1, `rm -rf $PRE/rendered` first.
- `render-units.ts` and `deploy.ts --unit-user` refuse a root that is not under the user's home
  (`getent passwd`), unless `--allow-foreign-root` is given. `$R` is under `/home/prince-dev`, so
  neither needs the flag.
- `prince-dev`'s caches are empty, so this first build needs the network.
- If the pre-flight fails on a test timeout, run the build again; it makes a fresh release.
- **Rollback:** `chmod -R u+w $R && rm -rf $R` as `prince-dev`. Releases are read-only, and nothing
  uses `$R` yet.

## M2. Saturday: freeze, record and copy (no impact)

1. **Freeze.**
   - The lead brings every builder to a commit boundary: a local WIP commit in each worktree, with the bundle below as the backstop.
   - The lead writes its own handoff; its transcripts stay under `prince`.
   - Stop every Claude session whose working folder is under `/home/prince/BasTrade`.
2. **[prince] Record and check what production runs.**
   - The old core unit runs the checkout's working tree (`WorkingDirectory=$OLD`). The old dashboard
     runs `.worktrees/prod`. Both must be at `23a91b2`, with no tracked edits.
   - If either differs, **stop**: that is what R5's rollbacks would restart. Record it, and tell the
     lead before going on.
   ```bash
   mkdir -p $MOVE && chmod 700 $MOVE
   git -C $OLD rev-parse HEAD                           # 23a91b2: what the old bastrade.service runs
   git -C $OLD/.worktrees/prod rev-parse HEAD           # 23a91b2: what the old bastrade-web runs
   git -C $OLD status --short --untracked-files=no; git -C $OLD/.worktrees/prod status --short --untracked-files=no   # prints nothing
   cd $OLD
   git worktree list > $MOVE/worktrees.txt
   for w in $(git worktree list --porcelain | awk '/^worktree/{print $2}'); do echo "== $w"; git -C "$w" status --short; done > $MOVE/status.txt 2>&1
   git branch -a > $MOVE/branches.txt; git stash list > $MOVE/stash.txt
   git bundle create $MOVE/bastrade-all.bundle --all && git bundle verify $MOVE/bastrade-all.bundle | tail -1
   ```
   The bundle holds every branch, including the 35 that exist only locally.

## M3. Saturday: R5's first migration, with the checkout still at `/home/prince/BasTrade`

Follow `docs/runbooks/first-migration.md` steps 3 to 9 with this runbook's conventions.

- Steps 1 and 2 were done in M1.
- Step 10 is not needed: `prince-dev`'s sudo rule covers it.
- Steps 3 to 9 change as below. Each block replaces R5's commands for that step. R5's text around them
  (what to expect, why) still applies.

### Step 3 — copies and the env files (no impact)

**[prince]** The snapshot tool comes from the release tag itself. It needs only `bun:sqlite`, and
`prince` can read it there (`prince` cannot read `$R`):

```bash
git -C $OLD fetch origin --tags
mkdir -p $MOVE/tool && git -C $OLD archive $TAG scripts/ops/snapshot-db.ts scripts/ops/lib/snapshot.ts | tar -x -C $MOVE/tool
ls -la $OLD/data $(dirname $AUTHDB); du -sh $OLD/data/recordings 2>/dev/null
$BUNP $SNAP $OLD/data/bastrade.db $MOVE/core.db     # integrity_check ok + row counts: note them
$BUNP $SNAP $AUTHDB               $MOVE/auth.db
sha256sum $OLD/.env $WEB/.env > $MOVE/env.sha256
```

**[sudo]**

```bash
sudo install -m 600 -o prince-dev -g prince-dev $MOVE/core.db $PRE/core.db
sudo install -m 600 -o prince-dev -g prince-dev $MOVE/auth.db $PRE/auth.db
sudo install -m 600 -o prince-dev -g prince-dev $OLD/.env $R/shared/.env
sudo install -m 600 -o prince-dev -g prince-dev $WEB/.env $R/shared/web.env
sudo cp -p /etc/systemd/system/bastrade.service /etc/systemd/system/bastrade-web.service /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf $PRE/etc/
systemctl list-unit-files 'bastrade-watchdog*' --no-legend   # see step 4 if this lists anything
```

**[prince-dev]** Edit the env files as R5 step 3 says, with `$R` paths:

```bash
printf 'DB_PATH=%s\nANGEL_INSTRUMENT_MASTER_CACHE_PATH=%s\nRECORDER_DIR=%s\n' \
  "$R/shared/data/bastrade.db" "$R/shared/data/scripmaster.json" "$R/shared/data/recordings"   # the 3 lines for .env
"${EDITOR:-nano}" $R/shared/.env        # replace the old DB_PATH / cache / recorder lines with the 3 above
"${EDITOR:-nano}" $R/shared/web.env     # AUTH_DB_PATH=/home/prince-dev/bastrade/shared/web-data/auth.db; PORT=3000; HOST=127.0.0.1; BETTER_AUTH_URL unchanged
grep -n '/home/prince/' $R/shared/*.env                                   # prints NOTHING
grep -cE '^(BASTRADE_ROOT|BASTRADE_MAINTENANCE_FILE)=' $R/shared/.env     # 0: the units set the root; the flag follows it
grep -c '^TELEGRAM_' $R/shared/.env; grep -E '^(PORT|BIND_HOST|RECORDER_ENABLED)=' $R/shared/.env; grep -c '^NSE_HOLIDAYS=' $R/shared/.env
```

No `BASTRADE_MAINTENANCE_FILE` stopgap is needed: the watchdog's default is `$R/shared/MAINTENANCE`,
from `BASTRADE_ROOT`.

- **Rollback:** **[sudo]** `sudo rm -f $R/shared/.env $R/shared/web.env`.

### Step 4 — the flag, stop the services (DOWNTIME STARTS), the quiet copies

```bash
# [sudo] ONLY if step 3 listed a bastrade-watchdog timer: it was installed from the OLD templates,
#        so it watches /home/prince/bastrade/shared/MAINTENANCE, not $FLAG. Stop it for the move:
sudo systemctl stop bastrade-watchdog.timer

# [prince-dev] the flag (prince cannot write into $R)
printf 'reason=move to prince-dev + release layout\nstarted=%s\nuser=%s\n' "$(date -u +%FT%TZ)" "$USER" > $FLAG

# [sudo]
sudo systemctl stop bastrade-web
sudo systemctl stop bastrade            # drains (≤ 20 s), flushes the recorder, checkpoints the WAL
systemctl is-active bastrade bastrade-web   # inactive inactive

# [prince] independent copies of the now-quiet DBs: step 5 installs THESE (no second snapshot)
$BUNP $SNAP $OLD/data/bastrade.db $MOVE/core-stopped.db
$BUNP $SNAP $AUTHDB               $MOVE/auth-stopped.db
```

- **Rollback:**
  1. **[sudo]** `sudo systemctl start bastrade && sudo systemctl start bastrade-web` (and restart the
     old watchdog timer if you stopped it).
  2. **[prince-dev]** `rm -f $FLAG`.

### Step 5 — the state into `shared/`

```bash
# [prince] the original env files must not have changed since step 3 (prints only OK / FAILED)
sha256sum -c $MOVE/env.sha256

# [sudo] nothing may be at the DB destinations yet: no copy, no stray -wal/-shm. Root does the
#        matching, because prince's shell cannot list $R. Must print NOTHING:
sudo find $R/shared/data $R/shared/web-data -maxdepth 1 \( -name 'bastrade.db*' -o -name 'auth.db*' \)

# [sudo] install the quiet copies taken in step 4; the scrip cache; the recordings (same disk: a rename)
sudo install -m 600 -o prince-dev -g prince-dev $MOVE/core-stopped.db $R/shared/data/bastrade.db
sudo install -m 600 -o prince-dev -g prince-dev $MOVE/auth-stopped.db $R/shared/web-data/auth.db
[ -f $OLD/data/scripmaster.json ] && sudo install -m 644 -o prince-dev -g prince-dev $OLD/data/scripmaster.json $R/shared/data/scripmaster.json
[ -d $OLD/data/recordings ] && sudo mv -T $OLD/data/recordings $R/shared/data/recordings && sudo chown -R prince-dev:prince-dev $R/shared/data/recordings

# [prince] MOVED, not copied: retire the originals, as R5 step 5
for f in $OLD/data/bastrade.db $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm \
         $AUTHDB $AUTHDB-wal $AUTHDB-shm $OLD/.env $WEB/.env; do
  [ -e "$f" ] && mv "$f" "$f.pre-r5"
done
ls $OLD/data/bastrade.db* $AUTHDB* $OLD/.env* $WEB/.env*     # only *.pre-r5 (and .env.example) left
```

- **Rollback:**
  ```bash
  # [sudo] the recordings back to prince
  sudo test -d $R/shared/data/recordings && sudo mv -T $R/shared/data/recordings $OLD/data/recordings && sudo chown -R prince:prince $OLD/data/recordings
  # [prince] the originals back
  for f in $OLD/data/bastrade.db $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm \
           $AUTHDB $AUTHDB-wal $AUTHDB-shm $OLD/.env $WEB/.env; do
    [ -e "$f.pre-r5" ] && mv "$f.pre-r5" "$f"
  done
  # [sudo] remove the copies WITH their -wal/-shm; then the find must print NOTHING
  sudo rm -f $R/shared/data/bastrade.db{,-wal,-shm} $R/shared/web-data/auth.db{,-wal,-shm}
  sudo find $R/shared/data $R/shared/web-data -maxdepth 1 \( -name 'bastrade.db*' -o -name 'auth.db*' \)
  ```
  Then do step 4's rollback.

### Step 6 — the core unit (rendered in M1), started from the release

```bash
# [prince-dev] `current` appears only now; then the CLEAN verify, before anything is installed
ln -s releases/$REL $R/current
(cd $PRE/rendered && systemd-analyze verify --man=no *.service *.timer && echo VERIFIED)   # silent + VERIFIED, else STOP
grep -rnE '@(USER|ROOT)@|/home/prince/' $PRE/rendered                                      # prints NOTHING
diff $PRE/etc/bastrade.service $PRE/rendered/bastrade.service
#   only User=prince → prince-dev, WorkingDirectory, EnvironmentFile, ExecStart, + Environment=BASTRADE_ROOT (+ comments)

# [sudo]
sudo install -m 0644 $PRE/rendered/bastrade.service /etc/systemd/system/bastrade.service
sudo systemctl daemon-reload
sudo systemctl start bastrade

# [prince-dev]
journalctl -u bastrade -n 60 --no-pager              # boot_listening_first … the worker started
curl -s http://127.0.0.1:8080/health                 # {"ok":true,"service":"bastrade",…,"ready":true}
readlink /proc/$(systemctl show -p MainPID --value bastrade)/cwd   # /home/prince-dev/bastrade/releases/$REL
systemctl show -p User -p Environment bastrade       # User=prince-dev … BASTRADE_ROOT=/home/prince-dev/bastrade
```

**R4 alerting** (if R4 is in the release). Every file comes from `$PRE/rendered`, the drop-ins
included:

```bash
# [sudo]
sudo install -m 0644 -t /etc/systemd/system $PRE/rendered/bastrade-alert@.service $PRE/rendered/bastrade-watchdog.service $PRE/rendered/bastrade-watchdog.timer
sudo install -D -m 0644 $PRE/rendered/bastrade.service.d/r4-alerting.conf     /etc/systemd/system/bastrade.service.d/r4-alerting.conf
sudo install -D -m 0644 $PRE/rendered/bastrade-web.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf
sudo systemctl daemon-reload
grep -nE '@(USER|ROOT)@|/home/prince/' /etc/systemd/system/bastrade.service /etc/systemd/system/bastrade-alert@.service \
  /etc/systemd/system/bastrade-watchdog.service /etc/systemd/system/bastrade-watchdog.timer \
  /etc/systemd/system/bastrade.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # prints NOTHING

# [prince-dev] which flag does the watchdog obey? (it exits at once; it probes and restarts nothing)
$R/current/runtime/bun $R/current/scripts/health-watchdog.ts --print-maintenance-file   # /home/prince-dev/bastrade/shared/MAINTENANCE = $FLAG
systemctl show -p Environment bastrade-watchdog     # Environment=BASTRADE_ROOT=/home/prince-dev/bastrade BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
```

The first line runs with `prince-dev`'s shell env (its `.profile` exports `BASTRADE_ROOT`). The
second shows what the UNIT gives the watchdog: its `BASTRADE_ROOT` must be `$R` too. Step 3 checked
that `shared/.env`, which the unit also loads, sets neither `BASTRADE_ROOT` nor
`BASTRADE_MAINTENANCE_FILE`.

Enable `bastrade-watchdog.timer` only **after step 7**. Until then the flag keeps the watchdog quiet.

- **Rollback:**
  1. **[sudo]**
     ```bash
     sudo systemctl stop bastrade
     sudo install -m 0644 $PRE/etc/bastrade.service /etc/systemd/system/bastrade.service
     sudo rm -f /etc/systemd/system/bastrade.service.d/r4-alerting.conf /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # BOTH drop-ins, if installed above
     sudo systemctl daemon-reload
     ```
  2. **[prince-dev]** `rm $R/current`.
  3. Then step 5's rollback, then step 4's.

### Step 7 — the dashboard: retire the drop-in, install the rendered unit, start it

```bash
# [sudo]
sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5
sudo install -m 0644 $PRE/rendered/bastrade-web.service /etc/systemd/system/bastrade-web.service
sudo systemctl daemon-reload
# every installed BasTrade unit file (the retired drop-in excluded) — prints NOTHING:
sudo find /etc/systemd/system -path '*bastrade*' -type f ! -name '*.disabled-r5' -exec grep -nHE '@(USER|ROOT)@|/home/prince/' {} +
systemctl cat bastrade-web | grep -E '^# /|^User=|^WorkingDirectory=|^Environment|^ExecStart='
#   only /etc/systemd/system/bastrade-web.service (+ r4-alerting.conf if installed); User=prince-dev,
#   WorkingDirectory=$R/current/web, EnvironmentFile=$R/shared/web.env, Environment=BASTRADE_ROOT=$R,
#   ExecStart=$R/current/runtime/node server.mjs
sudo systemctl start bastrade-web

# [prince-dev]
journalctl -u bastrade-web -n 30 --no-pager           # "[bastrade-web] listening on http://127.0.0.1:3000"
curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login     # 200
readlink /proc/$(systemctl show -p MainPID --value bastrade-web)/cwd       # $R/releases/$REL/web
```

Log in through the public URL; the operator password is unchanged. When both services pass:

```bash
rm -f $FLAG                                            # [prince-dev] the watchdog may act again
sudo systemctl enable --now bastrade-watchdog.timer    # [sudo] only if installed in step 6
```

**DOWNTIME ENDS.**

- **Rollback** (the dashboard only; the core stays on the release):
  1. **[sudo]**
     ```bash
     sudo systemctl disable --now bastrade-watchdog.timer 2>/dev/null || true
     sudo systemctl stop bastrade-web
     ```
  2. **[prince]** Rename `$AUTHDB{,-wal,-shm}` and `$WEB/.env` back from `*.pre-r5`, as R5 step 7.
  3. **[sudo]**
     ```bash
     sudo install -m 0644 $PRE/etc/bastrade-web.service /etc/systemd/system/bastrade-web.service
     sudo mv /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf.disabled-r5 /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf
     sudo rm -f /etc/systemd/system/bastrade-web.service.d/r4-alerting.conf   # the old dashboard gets no OnFailure into the new layout
     sudo systemctl daemon-reload && sudo systemctl start bastrade-web
     ```
     The `rm` matters: left in place, the restored dashboard would keep an `OnFailure=` pointing at
     `bastrade-alert@`. That handler runs from `$R/current`, which step 6's rollback deletes.
  4. **[prince-dev]** `rm -f $FLAG`.

### Step 8 — prove a deploy and a rollback (as `prince-dev`)

`prince-dev`'s sudo rule allows the `sudo -n systemctl restart|stop` calls these make. Saturday is
outside the quiet windows.

```bash
# [prince-dev]
$R/current/runtime/bun $R/current/scripts/ops/deploy.ts --root $R --repo $R/src --unit-user prince-dev --ref $TAG
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --root $R --list
$R/current/runtime/bun $R/current/scripts/ops/rollback.ts --root $R        # back to $REL; type ROLLBACK
ls $FLAG 2>/dev/null || echo "no flag left behind"
```

### Step 9 — the disk check, from the rendered set

```bash
# [sudo]
sudo install -m 0644 -t /etc/systemd/system $PRE/rendered/bastrade-disk-check.service $PRE/rendered/bastrade-disk-check.timer
grep -E '^(User|Environment|ExecStart)=' /etc/systemd/system/bastrade-disk-check.service   # User=prince-dev, BASTRADE_ROOT=$R, … --root $R
sudo systemctl daemon-reload && sudo systemctl enable --now bastrade-disk-check.timer
sudo systemctl start bastrade-disk-check.service
# [prince-dev]
journalctl -u bastrade-disk-check -n 5 --no-pager      # "disk N GB free (floor 50 GB …): ok; release: ok"
```

- If it says `usage: …/shared does not exist`, the unit names the wrong root. It exits 2, so the unit
  FAILS instead of passing quietly: stop and check `$PRE/rendered`.

## M4. Saturday: checks after the cutover (each must pass before M5)

**[prince-dev]** (reading `/proc/<pid>/cwd` needs the process's own user):

```bash
ps -o user= -p $(systemctl show -p MainPID --value bastrade) $(systemctl show -p MainPID --value bastrade-web)   # prince-dev prince-dev
readlink /proc/$(systemctl show -p MainPID --value bastrade)/cwd       # $R/releases/$REL
curl -s http://127.0.0.1:8080/health                                   # ready true
curl -s https://bastrade.princem.si/health                             # the same, through Caddy
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://bastrade.princem.si/webhook -H 'content-type: application/json' -d '{"secret":"wrong"}'   # 401: Caddy reaches the core
curl -s -o /dev/null -w '%{http_code}\n' -L http://127.0.0.1:3000/login   # 200
systemctl cat bastrade-web | grep -E '^# /'                            # no 20-prod-v2.conf
stat -c '%a %U %n' $R/shared/.env $R/shared/web.env $R/shared/data/bastrade.db $R/shared/web-data/auth.db   # 600 prince-dev
journalctl -u bastrade-disk-check -n 3 --no-pager                      # "ok; release: ok"
$R/current/runtime/bun $R/current/scripts/health-watchdog.ts --print-maintenance-file   # $FLAG (prince-dev's shell env)
systemctl show -p Environment bastrade-watchdog     # BASTRADE_ROOT=/home/prince-dev/bastrade (the unit's env: what the timer runs with)
```

- Log in through the public URL; the operator password is unchanged.
- **Monday readiness: one of these two.**
  - A manual Angel login from the dashboard on Saturday: session minted, feed connected, and the recorder writing under `$R/shared/data/recordings/`.
  - Or the same check at 08:30 on Monday, with R5's rollback ready.

## M5. Saturday: move the dev checkout (only after M4 passes)

**Gate: nothing may still use the old tree**: no working folder, no executable, no open file in it.
These must print nothing:

```bash
sudo find /proc/[0-9]*/cwd /proc/[0-9]*/exe -maxdepth 0 -lname '/home/prince/BasTrade*' 2>/dev/null
sudo find /proc/[0-9]*/fd -lname '/home/prince/BasTrade*' 2>/dev/null | head
```

- `exe` catches a process whose binary lives in the tree (a bun or node under `node_modules`, a
  worktree's build).
- The lead found 23 processes with their working folder in the tree on 3 Dec. Stop each one, or wait
  for it to exit.

```bash
test ! -e /home/prince-dev/BasTrade && sudo mv -T /home/prince/BasTrade /home/prince-dev/BasTrade
test ! -e /home/prince-dev/bastrade-backups && sudo mv -T /home/prince/bastrade-backups /home/prince-dev/bastrade-backups
sudo chown -R prince-dev:prince-dev /home/prince-dev/BasTrade /home/prince-dev/bastrade-backups
sudo -iu prince-dev bash -lc 'cd ~/BasTrade && git worktree repair $(git worktree list --porcelain | awk "/^worktree/{print \$2}" | sed "s#^/home/prince/BasTrade#/home/prince-dev/BasTrade#")'
```

- **Check:** compare `git worktree list` and each worktree's `git status --short` with `$MOVE/worktrees.txt` and `$MOVE/status.txt`, which now sit under `/home/prince-dev/bastrade-backups/move/`.
- **Re-runnable:** it is the same filesystem, so `mv -T` is atomic; `chown -R` and `worktree repair` can run again safely.
- **Rollback:**
  1. Run it in reverse with the same guards: `test ! -e` on the target, `sudo mv -T` back,
     `chown -R prince:prince`.
  2. Then `git worktree repair` as `prince`.

  Production does not depend on this tree any more, so this rollback does not touch the services.

## M6. Saturday: memory and the repo's own text

1. **[sudo]** Copy the lead session's memory under the new project key:
   ```bash
   sudo install -d -o prince-dev -g prince-dev /home/prince-dev/.claude/projects/-home-prince-dev-BasTrade
   sudo cp -a /home/prince/.claude/projects/-home-prince-BasTrade/memory /home/prince-dev/.claude/projects/-home-prince-dev-BasTrade/
   sudo chown -R prince-dev:prince-dev /home/prince-dev/.claude
   ```
   Then repoint paths inside the memory files that name `/home/prince/BasTrade`.
2. **The lead repoints the repo's own text** to `/home/prince-dev/...`, in one commit on `feat/v2`.
   - **Already placeholder-based** on `feat/v2-ops-render` (`$R`, `<user>`, `$BASTRADE_ROOT`),
     nothing to do:
     - `docs/runbooks/deploy.md`, `first-migration.md`, `alerts.md`, `backups.md`;
     - `deploy/ops.env.example`;
     - `deploy/systemd/`;
     - `scripts/` and `src/` (a test pins that they name no `/home/prince` path).
   - **Still to repoint:**
     - `CLAUDE.md`;
     - `docs/HANDOFF.md`;
     - `docs/deploy/bastrade-web.service`;
     - `deploy/parked/*`;
     - `tests/sim/guard.test.ts`;
     - every other file that `git grep -l /home/prince/` lists. Leave the dated reports
       (`docs/runbooks/*-report.md`) as the record they are.

## M7. Afterwards

- **R5's "After a week" list applies**, with the new paths.
- **Keep `$MOVE` until Prince is sure.** It holds the snapshots, the snapshot tool, the bundle, and the env checksums. Then archive or delete it: the old `.env` copies under the moved tree hold live credentials.
- **Static IP and Caddy are unaffected:** the same VM and the same loopback ports.

## Full rollback

1. **Before M5** (the checkout not moved): use R5's full rollback, with this runbook's paths and these
   changes:
   - **[sudo]** the watchdog timer goes FIRST, as R5 says;
   - **[prince-dev]** writes and removes `$FLAG`;
   - **[sudo]** moves the recordings back:
     `sudo mv -T $R/shared/data/recordings $OLD/data/recordings && sudo chown -R prince:prince $OLD/data/recordings`;
   - **[prince]** renames the `*.pre-r5` originals back.

   The old units find `/home/prince/BasTrade` unchanged.
2. **After M5:** first undo M5 (the guarded `mv -T` back, `chown -R prince:prince`, `git worktree repair` as `prince`). Then run R5's full rollback as in 1.
3. **In both cases**, the data written after the cutover lives in `$R/shared/`. R5's note on copying it
   back applies, with two changes:
   - `prince` reads it only through `sudo`;
   - **[sudo]** makes the copy: `snapshot-db.ts` run by root, with `$SNAP`, then `chown prince:prince`.

## Open points for the lead session

1. ~~The snapshot script.~~ **Resolved (rev 3):** `git archive $TAG` of `scripts/ops/snapshot-db.ts`
   and `scripts/ops/lib/snapshot.ts` into `$MOVE/tool`. It is the release's own code, so there is
   nothing to diff.
2. ~~The final form of `render-units.ts`.~~ **Resolved (rev 3):**
   `render-units.ts --user prince-dev --root $R --out $PRE/rendered`, identical to the release's
   `units/` (M1 checks this with `diff -r`).
3. The list of Prince's user-level Claude settings, MCP servers and skills to copy (M0.5).
4. Open decision 1 (the GitHub key) must be settled before M0.3.
