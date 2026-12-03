# Runbook: move BasTrade to the `prince-dev` user, combined with R5's first migration

**Status: DRAFT, revision 2, for the BasTrade lead session to check. Nothing runs without Prince's OK in that session.**

Revision 2 applies the lead's review of 3 Dec (verdict NOT_READY), items 1 and 6 to 11. Items 2 to 5 (rendered unit templates, the maintenance-flag and disk-check root defaults) are the lead's repo changes on `feat/v2`. This runbook assumes they have merged, at a SHA the lead will name.

Written against `feat/v2` at `b3dbe4e`: `docs/runbooks/first-migration.md`, `docs/runbooks/deploy.md` and `deploy/systemd/`.

## What and why

- **What:** everything BasTrade moves from the Linux user `prince` to `prince-dev`. That covers both services, deploys, the dev checkout with all its worktrees, the Claude sessions that work on BasTrade, and the trader's login.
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
| sudo | `/etc/sudoers.d/prince-dev-bastrade`: start, stop and restart of the four `.service` names, plus R5's bare forms (`restart bastrade`, `restart bastrade-web`, `stop bastrade`, `stop bastrade-web`). **No `status`**: it was removed because it runs a pager as root. Tested: status as root is refused; `sudo -l -U prince-dev` lists only these |
| Claude Code | 2.1.335 in `~/.local/bin`. **Login pending** (M0.4) |
| `main` on origin | Pushed by the lead on 3 Dec; it was 457 commits ahead |

## Open decisions for Prince

1. **GitHub key on `prince-dev`.**
   - Today `prince-dev` holds Prince's personal key, copied on his order. Anyone with the trader's SSH login, and every Claude session as `prince-dev`, can then act as Prince on GitHub: every repo, and his commit-signing key if it is the same key.
   - A: keep it, as ordered.
   - B (the lead's recommendation): replace it with a new key added as a write deploy key on `Prince-Mendiratta/BasTrade` only, and delete the copy.
2. **Who runs Claude sessions on BasTrade after the move.** The plan assumes all of them run as `prince-dev`, Prince's included, via SSH or `sudo -iu prince-dev`, on the reused Claude account.

## Conventions

```bash
export R=/home/prince-dev/bastrade                 # the new production root (R5 layout), owned by prince-dev
export OLD=/home/prince/BasTrade                   # the dev checkout; it stays here until M7
export WEB=$OLD/.worktrees/prod/web                # today's dashboard runtime
export AUTHDB=$(sed -n 's/^AUTH_DB_PATH=//p' $WEB/.env)   # read as prince
export MOVE=/home/prince/bastrade-backups/move     # this move's private copies (mode 700), not /tmp
export PRE=$R/shared/backups/pre-migration
export FLAG=$R/shared/MAINTENANCE
```

Run every step in tmux. **[prince]** = as `prince`. **[prince-dev]** = as `prince-dev`. **[sudo]** = typed or approved by Prince.

**What "`prince` cannot read `shared/.env`" proves.** `prince` is in the sudo group with passwordless sudo. So that check proves only the file modes, not that `prince` has no access.

---

## M0. Before Friday evening (no impact on production)

1. **The lead's repo changes (review items 2 to 5), merged on `feat/v2`.**
   - Unit templates `deploy/systemd/*.in` with `@USER@` and `@ROOT@`, rendered by `scripts/ops/render-units.ts --user prince-dev --root /home/prince-dev/bastrade`.
   - `Environment=BASTRADE_ROOT=` in every unit.
   - Root defaults fixed in `health-watchdog.ts` and `disk-check.ts`.
   - Then tag the release, for example `prince-dev-v2.1-20261204`, on the merged `feat/v2`, and push the tag.
2. **Runtimes for building. [sudo]** Copied, not downloaded. The core has no native modules; better-sqlite3 comes from the release's `npm ci`.
   ```bash
   sudo install -d -o prince-dev -g prince-dev /home/prince-dev/.bun/bin /home/prince-dev/.local/node
   sudo install -m 755 -o prince-dev -g prince-dev /home/prince/.bun/bin/bun /home/prince-dev/.bun/bin/bun
   sudo cp -a /home/prince/.local/share/fnm/node-versions/v24.16.0/installation /home/prince-dev/.local/node/v24.16.0
   sudo chown -R prince-dev:prince-dev /home/prince-dev/.local/node
   echo 'export PATH="$HOME/.bun/bin:$HOME/.local/node/v24.16.0/bin:$HOME/.local/bin:$PATH"; export BASTRADE_ROOT=/home/prince-dev/bastrade' | sudo tee -a /home/prince-dev/.profile >/dev/null
   sudo -iu prince-dev bash -lc 'bun --version; node --version'   # 1.4.5 and v24.16.0
   ```
3. **Git identity for `prince-dev`. [prince-dev]**
   - It has no `~/.gitconfig`. Set `user.name` and `user.email` to match how Prince wants BasTrade commits signed.
   - This depends on open decision 1.
4. **Claude login. [Prince, once]**
   - Run `sudo -iu prince-dev`, then `claude`, then `/login` with the account to reuse.
   - Do not copy a credential file: Claude refresh tokens are single-use, so two copies break each other (the header of the brain's `apps/claude-usage-collector/claude-use.sh`).
5. **Claude settings BasTrade sessions rely on.** Prince's user-level settings, MCP servers (Playwright for the dashboard e2e) and skills live in his `~/.claude`. The lead lists which ones BasTrade needs, and those are copied.
6. **Known break.** BasTrade sessions as `prince-dev` cannot read the brain at `/home/prince/new-creatr-os`, so the crawl4ai path used today stops working. The lab's vendored web tools (`lab/tools/web/`) replace it once their review fixes and Python environment are done.

## M1. Friday after 15:40 IST: build the first release (no impact; a failed build costs nothing)

**[prince-dev]** A plain clone, not a worktree of `$OLD`, so nothing in `prince-dev`'s tree depends on `/home/prince`.

```bash
mkdir -p $R/releases $R/logs $R/shared/{data,web-data,backups,ops-state} $PRE/etc
chmod 700 $R/shared $R/shared/backups
git clone git@github.com:Prince-Mendiratta/BasTrade.git $R/src
git -C $R/src fetch --tags && git -C $R/src checkout --detach $TAG
cd $R/src && bun install
bun scripts/ops/dry-run-deploy.ts                  # rehearsal: everything under /tmp, no Angel
bun scripts/ops/deploy.ts --ref $TAG --root $R --repo $R/src --build-only
export REL=$(ls $R/releases | grep -v '^\.' | tail -1); head -40 $R/releases/$REL/RELEASE.json
bun scripts/ops/render-units.ts --user prince-dev --root $R --out $PRE/rendered
systemd-analyze verify $PRE/rendered/*.service $PRE/rendered/*.timer   # no errors
grep -h -E '^(User|WorkingDirectory|EnvironmentFile|ExecStart|Environment)=' $PRE/rendered/*.service
```

- `prince-dev`'s caches are empty, so this first build needs the network.
- If the pre-flight fails on a test timeout, run the build again; it makes a fresh release.
- `render-units.ts` and its flags are as the lead builds them (review item 5); adjust the lines to its final form.
- **Rollback:** `rm -rf $R` as `prince-dev` (nothing uses it yet).

## M2. Saturday: freeze, record and copy (no impact)

1. **Freeze.**
   - The lead brings every builder to a commit boundary: a local WIP commit in each worktree, with the bundle below as the backstop.
   - The lead writes its own handoff; its transcripts stay under `prince`.
   - Stop every Claude session whose working folder is under `/home/prince/BasTrade`.
2. **[prince] Record and check:**
   ```bash
   mkdir -p $MOVE && chmod 700 $MOVE
   cd $OLD && git rev-parse main && git -C $OLD/.worktrees/prod rev-parse HEAD    # both 23a91b2 (what production runs)
   git worktree list > $MOVE/worktrees.txt
   for w in $(git worktree list --porcelain | awk '/^worktree/{print $2}'); do echo "== $w"; git -C "$w" status --short; done > $MOVE/status.txt 2>&1
   git branch -a > $MOVE/branches.txt; git stash list > $MOVE/stash.txt
   git bundle create $MOVE/bastrade-all.bundle --all && git bundle verify $MOVE/bastrade-all.bundle | tail -1
   ```
   The bundle holds every branch, including the 35 that exist only locally.

## M3. Saturday: R5's first migration, with the checkout still at `/home/prince/BasTrade`

Follow `docs/runbooks/first-migration.md` steps 3 to 9, with this runbook's conventions and these changes:

| R5 step | Change |
|---|---|
| 1, 2 | Done in M1 |
| 3 | **[prince]** Snapshot into `$MOVE`, then **[sudo]** install into `$R/shared` owned by `prince-dev`. See below |
| 4 | As written: the flag, then stop `bastrade-web`, then stop `bastrade`. **DOWNTIME STARTS**. Then **[prince]** take an independent copy (below) |
| 5 | Same changes as step 3 (below). Recordings: `sudo mv` then `sudo chown -R` |
| 6, 7 | Install the units rendered in M1 (`$PRE/rendered/`), not the release's raw templates. The diff against `$PRE/etc/` also shows the `User=` change. **DOWNTIME ENDS** at step 7 |
| 8, 9 | As written, as `prince-dev`. Step 9 must print `ok; release: ok` |
| 10 | Not needed: the sudo rule above covers `prince-dev` |

**Step 3, as changed. [prince], then [sudo]:**

```bash
BUNP=/home/prince/.bun/bin/bun
SNAP=$OLD/.worktrees/v2/scripts/ops/snapshot-db.ts      # prince can read it; same script as the release (check below)
$BUNP $SNAP $OLD/data/bastrade.db $MOVE/core.db
$BUNP $SNAP $AUTHDB               $MOVE/auth.db
sudo install -m 600 -o prince-dev -g prince-dev $MOVE/core.db $PRE/core.db
sudo install -m 600 -o prince-dev -g prince-dev $MOVE/auth.db $PRE/auth.db
sudo install -m 600 -o prince-dev -g prince-dev $OLD/.env $R/shared/.env
sudo install -m 600 -o prince-dev -g prince-dev $WEB/.env $R/shared/web.env
sha256sum $OLD/.env $WEB/.env > $MOVE/env.sha256
sudo cp -p /etc/systemd/system/bastrade.service /etc/systemd/system/bastrade-web.service /etc/systemd/system/bastrade-web.service.d/20-prod-v2.conf $PRE/etc/
```

- **Note on `snapshot-db.ts`.** `prince` cannot read `$R` (mode 750, owned by `prince-dev`), so the snapshot uses the same script from the `feat/v2` worktree, which `prince` can read. Check first that it matches the release: `diff $SNAP <(sudo cat $R/releases/$REL/scripts/ops/snapshot-db.ts)` prints nothing. The copy is made by `VACUUM INTO` while the writer runs.
- **Edit `$R/shared/.env` and `$R/shared/web.env` as `prince-dev`.** Edit them as R5 step 3 says, with `/home/prince-dev/bastrade/shared/...` paths.
  - Add `BASTRADE_MAINTENANCE_FILE=/home/prince-dev/bastrade/shared/MAINTENANCE` as a stopgap if review item 3 has not merged.
  - Then check: `grep -n '/home/prince/' $R/shared/*.env` prints nothing.

**Independent copy right after the services stop (step 4). [prince]:**

```bash
$BUNP $SNAP $OLD/data/bastrade.db $MOVE/core-stopped.db
$BUNP $SNAP $AUTHDB               $MOVE/auth-stopped.db
```

**Step 5, as changed:**
- Copy each DB through `$MOVE` with `snapshot-db.ts` while it is quiet. Then run `sudo install -m 600 -o prince-dev -g prince-dev` into `$R/shared/data/` and `$R/shared/web-data/`.
- Move the recordings: `sudo mv $OLD/data/recordings $R/shared/data/recordings && sudo chown -R prince-dev:prince-dev $R/shared/data/recordings`.
- R5's renaming of the originals to `*.pre-r5` stays as written, as `prince`.
- `sha256sum -c $MOVE/env.sha256` still prints only OK or FAILED.

**Rollbacks:** R5's per-step rollbacks work as written. `$OLD` has not moved, so "start the old units" finds its paths. Remove copies under `$R/shared` with `sudo` where `prince` cannot.

## M4. Saturday: checks after the cutover (each must pass before M5)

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
```

- Log in through the public URL; the operator password is unchanged.
- **Monday readiness: one of these two.**
  - A manual Angel login from the dashboard on Saturday: session minted, feed connected, and the recorder writing under `$R/shared/data/recordings/`.
  - Or the same check at 08:30 on Monday, with R5's rollback ready.

## M5. Saturday: move the dev checkout (only after M4 passes)

**Gate: nothing may still use the old tree.** These must print nothing:

```bash
sudo find /proc/[0-9]*/cwd /proc/[0-9]*/fd -maxdepth 0 -lname '/home/prince/BasTrade*' 2>/dev/null
sudo find /proc/[0-9]*/fd -lname '/home/prince/BasTrade*' 2>/dev/null | head
```

The lead found 23 processes with their working folder in the tree on 3 Dec. Stop each one, or wait for it to exit.

```bash
test ! -e /home/prince-dev/BasTrade && sudo mv -T /home/prince/BasTrade /home/prince-dev/BasTrade
test ! -e /home/prince-dev/bastrade-backups && sudo mv -T /home/prince/bastrade-backups /home/prince-dev/bastrade-backups
sudo chown -R prince-dev:prince-dev /home/prince-dev/BasTrade /home/prince-dev/bastrade-backups
sudo -iu prince-dev bash -lc 'cd ~/BasTrade && git worktree repair $(git worktree list --porcelain | awk "/^worktree/{print \$2}" | sed "s#^/home/prince/BasTrade#/home/prince-dev/BasTrade#")'
```

- **Check:** compare `git worktree list` and each worktree's `git status --short` with `$MOVE/worktrees.txt` and `$MOVE/status.txt`, which now sit under `/home/prince-dev/bastrade-backups/move/`.
- **Re-runnable:** it is the same filesystem, so `mv -T` is atomic; `chown -R` and `worktree repair` can run again safely.
- **Rollback:** run it in reverse with the same guards: `test ! -e` on the target, `sudo mv -T` back, `chown -R prince:prince`, then `git worktree repair` as `prince`. Production does not depend on this tree any more, so this rollback does not touch the services.

## M6. Saturday: memory and the repo's own text

1. **[sudo]** Copy the lead session's memory under the new project key:
   ```bash
   sudo install -d -o prince-dev -g prince-dev /home/prince-dev/.claude/projects/-home-prince-dev-BasTrade
   sudo cp -a /home/prince/.claude/projects/-home-prince-BasTrade/memory /home/prince-dev/.claude/projects/-home-prince-dev-BasTrade/
   sudo chown -R prince-dev:prince-dev /home/prince-dev/.claude
   ```
   Then repoint paths inside the memory files that name `/home/prince/BasTrade`.
2. **The lead repoints the repo's own text** to `/home/prince-dev/...`, in one commit on `feat/v2`:
   - `CLAUDE.md`;
   - `docs/HANDOFF.md`;
   - `docs/runbooks/deploy.md`, `alerts.md` and `backups.md`;
   - `deploy/ops.env.example` and `deploy/parked/*`;
   - `tests/sim/guard.test.ts`;
   - `docs/deploy/bastrade-web.service`;
   - every other file `git grep -l /home/prince/` lists.

## M7. Afterwards

- **R5's "After a week" list applies**, with the new paths.
- **Keep `$MOVE` until Prince is sure.** It holds the snapshots, the bundle, and the env checksums. Then archive or delete it: the old `.env` copies under the moved tree hold live credentials.
- **Static IP and Caddy are unaffected:** the same VM and the same loopback ports.

## Full rollback

1. **Before M5** (the checkout not moved): use R5's full rollback as written, with this runbook's paths. The old units find `/home/prince/BasTrade` unchanged.
2. **After M5:** first undo M5 (the guarded `mv -T` back, `chown -R prince:prince`, `git worktree repair` as `prince`). Then run R5's full rollback.
3. In both cases, the data written after the cutover lives in `$R/shared/`. R5's note on copying it back applies.

## Open points for the lead session

1. The snapshot script in M3 runs as `prince` from `$OLD/.worktrees/v2` (a readable copy), checked against the release by `diff`. Confirm, or prefer another way.
2. The final form of `render-units.ts` and its flags (M1).
3. The list of Prince's user-level Claude settings, MCP servers and skills to copy (M0.5).
