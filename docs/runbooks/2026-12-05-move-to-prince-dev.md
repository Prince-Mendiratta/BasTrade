# Runbook: move BasTrade to the `prince-dev` user, combined with R5's first migration

**Status: DRAFT, revision 4, for the BasTrade lead session to check. Nothing runs without Prince's OK in that session.**

- **Revision 4** (the prod-dryrun session, 3 Dec) applies the production DB dry run
  (`docs/runbooks/prod-dryrun-report.md`):
  - the `flatcheck` before every way back to 23a91b2, and how to close rows by hand (an open v3
    no-target row stops 23a91b2 from trading);
  - M7's "configure production" checklist;
  - `calendar_coverage_low` as the one expected P1, with M8's dated holiday to-do;
  - the MCX M6 / M8 settings columns;
  - step 4's dry run on the quiet copies;
  - M4 and M7 read and switch the order policy on the dashboard (open point 6 closed).
- **Revision 2** applied the lead's review of 3 Dec (verdict NOT_READY), items 1 and 6 to 11.
- **Revision 3** (the ops-render session, 3 Dec; the author session has ended) applies review-move's
  rev-2 findings 1 to 8, its final LOWs, and Prince's two decisions of 3 Dec (below). Review items 2 to 5 (rendered unit templates, one release root for the
  watchdog, the deploy tools and the disk check) are built on `feat/v2-ops-render`. This runbook
  assumes that branch is merged into `feat/v2` and tagged (M0.1).
- Commands match the code on `feat/v2-ops-render`:
  - `scripts/ops/render-units.ts --user --root --out`;
  - `deploy.ts --unit-user`;
  - `health-watchdog.ts --print-maintenance-file`;
  - the root `$BASTRADE_ROOT`, else `~/bastrade`.

  The base runbooks are that branch's `docs/runbooks/first-migration.md` and `docs/runbooks/deploy.md` (§9 covers the units).

## Decided (Prince, 3 Dec 2026)

1. **Saturday ships the move AND the new code.** `$TAG` is cut from the `feat/v2` freeze SHA the
   lead names on Friday 4 Dec by 15:30 IST. It carries:
   - v3 (signal modes);
   - the equity order types (`limit_sll`: a LIMIT entry and an SL-L stop);
   - MCX, disabled;
   - whichever MCX batches have merged by then.

   Two gates guard it:
   - **the pre-live gate** (M1): the test tiers and the rehearsal, on the tag;
   - **the canary gate** (M0.7): Angel must accept the new equity order types, else `market_slm`
     before Monday's open.

   Rolling the code back is no longer "the same schema": see **Rolling the code back** below.
2. **GitHub key:** Prince keeps his personal key on `prince-dev`. The trade-off, accepted: anyone with
   the trader's SSH login, and every Claude session as `prince-dev`, can act as Prince on GitHub (every
   repo), where a BasTrade-only deploy key would have reached one repo.

**Assumed (unchanged):** every Claude session on BasTrade runs as `prince-dev` after the move,
Prince's included, via SSH or `sudo -iu prince-dev`, on the reused Claude account.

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
export TAG=prod-v3-20261205                        # PLACEHOLDER: cut from the feat/v2 freeze SHA the lead names Fri 4 Dec by 15:30 IST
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

`prince-dev`'s shell only: **the flat check**. Every way back to 23a91b2 runs it first and goes on
only when it prints `FLAT` (see **Rolling the code back**). It opens production's DB **read-only**
and prints each open or pending position. It needs only `bun:sqlite`, so any bun works if
`$R/current` is gone.

```bash
flatcheck() {   # read-only; prints FLAT and returns 0 only when no position is open or pending (any lane)
  DB=$R/shared/data/bastrade.db "${FLATCHECK_BUN:-$R/current/runtime/bun}" -e '
const { Database } = require("bun:sqlite");
const db = new Database(process.env.DB, { readonly: true });
const rows = db.query("SELECT p.id, p.symbol, p.mode, p.side, p.product, p.status, p.qty, p.target_price, s.signal_mode FROM positions p LEFT JOIN symbols s ON s.symbol = p.symbol WHERE p.status IN (?, ?) ORDER BY p.id").all("open", "pending");
let noTarget = 0, cnc = 0;
for (const r of rows) {
  const nt = r.status === "open" && r.target_price === null;
  noTarget += nt ? 1 : 0; cnc += r.product === "CNC" ? 1 : 0;
  console.log(`  #${r.id} ${r.symbol} ${r.mode} ${r.side} ${r.product} ${r.status} qty ${r.qty} ${r.signal_mode ?? "v2"}${nt ? "  <- NO TARGET: 23a91b2 cannot read it, blocks every entry" : ""}`);
}
if (rows.length === 0) { console.log("FLAT: 0 open or pending positions. The rollback may go ahead."); process.exit(0); }
console.log(`NOT FLAT: ${rows.length} open or pending (${noTarget} with no target, ${cnc} CNC). Close them first. Do NOT start 23a91b2.`);
process.exit(1);'
}
```

**Who runs what.** Run every step in tmux.

- **[prince]** = as `prince`, **the only sudoer**. Every `sudo` in this runbook is a [prince] step,
  typed or approved by Prince:
  - `install` / `cp` into `/etc/systemd/system`;
  - `systemctl daemon-reload`, `enable` / `disable --now`;
  - `mv`, `rm`, `find`, `chown` under `$R` or another home.
- **[prince-dev]** = as `prince-dev`. Its sudo rule (`/etc/sudoers.d/prince-dev-bastrade`, checked with
  `sudo -l -U prince-dev`) allows ONLY these, which is what `deploy.ts`, `rollback.ts` and the watchdog
  call:
  - `systemctl start|stop|restart` of the four `.service` names;
  - the bare `restart|stop bastrade|bastrade-web`.

  Never give a [prince-dev] step any other `sudo`.

**`prince` cannot enter `/home/prince-dev`** (mode 750). So everything that reads or writes under
`$R` is either **[prince-dev]** or **[prince]** with `sudo`:

- **[prince-dev]:**
  - the maintenance flag (write and `rm`);
  - `ln -s … $R/current`;
  - the env file edits;
  - every check that reads `$R`.
- **[prince], with sudo:** moving and removing files there.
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

   Then, **after** the lead names the freeze SHA (Friday by 15:30 IST), tag that SHA as `$TAG`
   (`prod-v3-20261205`) and push the tag. Nothing is tagged before then.
2. **Runtimes for building. [prince]** Copied, not downloaded. The core has no native modules; better-sqlite3 comes from the release's `npm ci`.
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
4. **Claude login. [prince] (Prince, once)**
   - Run `sudo -iu prince-dev`, then `claude`, then `/login` with the account to reuse.
   - Do not copy a credential file: Claude refresh tokens are single-use, so two copies break each other (the header of the brain's `apps/claude-usage-collector/claude-use.sh`).
5. **Claude settings BasTrade sessions rely on.** Prince's user-level settings, MCP servers (Playwright for the dashboard e2e) and skills live in his `~/.claude`. The lead lists which ones BasTrade needs, and those are copied.
6. **Known break.** BasTrade sessions as `prince-dev` cannot read the brain at `/home/prince/new-creatr-os`, so the crawl4ai path used today stops working. The lab's vendored web tools (`lab/tools/web/`) replace it once their review fixes and Python environment are done.
7. **The canary gate. [prince], Friday 4 Dec, 10:00–14:30 IST, before the freeze.**
   Friday's live ₹0 canary must show that Angel **accepts NSE equity LIMIT and STOPLOSS_LIMIT
   through SmartAPI**: the order types `limit_sll` sends. `docs/runbooks/live-canary.md` §2 to §4
   apply:
   - run it after the morning login;
   - **never `--mint-session`** while production trades;
   - it reads production's DB read-only, so it migrates nothing.

   ```bash
   mkdir -p $MOVE && chmod 700 $MOVE
   CANARY=$OLD/.worktrees/v2                             # a checkout of feat/v2 as of Friday morning
   [ "$(git -C $CANARY rev-parse HEAD)" = "$(git -C $OLD rev-parse feat/v2)" ] && echo "at feat/v2"
   bun run $CANARY/scripts/live-canary.ts --dry-run --mode equity --out /tmp/canary-rehearsal \
     | grep "SL-L probe: ACCEPTED"                       # the checkout HAS the SL-L probe (mock, no network)
   cd $OLD                                              # production's .env, DB and scrip cache (live-canary.md §3)
   bun run $CANARY/scripts/live-canary.ts --mode equity --symbol <SYMBOL> --confirm-live
   ```

   One run answers both questions, through **SmartAPI**: the far BUY LIMIT, then the **SL-L
   probe**. The probe is ONE far SELL STOPLOSS_LIMIT, 1 share, INTRADAY, trigger 3 % below LTP,
   read back, cancelled, the cancel proven (`live-canary.md` §1). An order from the Angel app would
   prove nothing about the API: on NFO, the app takes MARKET orders that the algo route refuses.
   - **LIMIT:** `[canary] equity: ok (order …)`: the place, modify and cancel were accepted.
   - **STOPLOSS_LIMIT:** the summary line `[canary] equity SL-L probe: …`:
     - **`ACCEPTED ("trigger pending"), cancel proven`**: accepted. Note the status: the code
       assumes `trigger pending`;
     - **`REJECTED — <Angel's message>`**: the gate fails IF the message refuses the order type. A
       rejection for another reason (margin, short-selling, the band) proves nothing: fix it, or use
       another `<SYMBOL>`, and run again;
     - **`UNPROVEN`**: skipped or not visible. Run again before 14:30;
     - **`cancel NOT proven`** (exit 3): cancel the pending SELL SL (`BTCANARYS…`) in the Angel app
       NOW (`live-canary.md` §5).
   - **Record the result** in `$MOVE/canary-gate.txt`:
     - the time, the order ids and the fixture path;
     - both verdicts, with Angel's message;
     - the SL-L's `orderstatus` while it waited;
     - the decision below.

     Pin the fixture as in `live-canary.md` §4.
   - **The decision:**
     - **both accepted** → keep `limit_sll` (the default; nothing to do);
     - **either refused, or the SL-L still UNPROVEN at 14:30** → the new core trades **`market_slm`**
       (the legacy MARKET / SL-M types, as production today). It is set in M4, on the new core,
       **before Monday's open**. The old v2 core has no such setting, so it cannot be set earlier.
8. **The alert templates (pre-live gate). [prince] with the trader, in TradingView, before Saturday.**
   The new code reads the alert's `exchange`, the chart's `{{exchange}}`.
   - **With MCX M5 (`feat/v2-mcx-m5`; it ships if it is in the freeze):**
     - an `exchange` that is not NSE, BSE or MCX (optionally ending `_DL` / `_DLY`) gets
       **400 `invalid_exchange`**;
     - an ENTRY from a delayed chart (`*_DL`, `*_DLY`) is refused as **`delayed_data_alert`** (P1).
   - **Without M5** (`feat/v2` 835bde3), only `*_DLY` is refused, and any other value passes.

   Production's DB has no alert history to check (0 inbox rows), so the check is on TradingView
   itself. For **every live alert**, open its message template and check:
   1. **Does it send `"exchange": "{{exchange}}"` at all?** Without it, the alert carries no exchange,
      and nothing above applies. `docs/specs/tradingview-alert-setup.md` has the template.
   2. **If it does, is the chart on REAL-TIME NSE data?** That needs a paid plan, or the NSE
      real-time add-on.
      - On a free plan the chart shows NSE **delayed**, and `{{exchange}}` reads `NSE_DLY`. Every
        entry would then be refused.
      - TradingView marks a delayed chart next to the symbol's name. If in doubt, fire a test alert
        and read the `exchange` it sends.

   Record each alert in `$MOVE/canary-gate.txt`: its name, whether it sends the exchange, and its
   data feed. Any alert on delayed data: fix the plan or the chart before Monday, or remove
   `exchange` from that template. That last choice is a trading decision: ask Prince.

## M1. Friday after 15:40 IST: build the first release (no impact; a failed build costs nothing)

**[prince-dev]** A plain clone, not a worktree of `$OLD`, so nothing in `prince-dev`'s tree depends
on `/home/prince`. **Do not create `$R/current` here:** it appears only in step 6. Until then nothing
may find a release through it.

```bash
mkdir -p $R/releases $R/logs $R/shared/{data,web-data,backups,ops-state} $PRE/etc
chmod 700 $R/shared $R/shared/backups
git clone git@github.com:Prince-Mendiratta/BasTrade.git $R/src
git -C $R/src fetch --tags && git -C $R/src checkout --detach $TAG
cd $R/src && bun install && (cd web && npm ci)

# THE PRE-LIVE GATE, on the tag. Every line must PASS; any failure: STOP and tell the lead
# (never tag another SHA on your own). M0.7 (the canary) and M0.8 (the alert templates) belong to it too.
bun run test:core                                  # the whole core suite + typecheck
bun run test:sims                                  # both golden days (equity + futures)
bun run test:web                                   # web typecheck + Vitest
bun scripts/ops/dry-run-deploy.ts                  # rehearsal under /tmp, no Angel: ends "units: 5 services … for user prince-dev …" and "PASS"
ls ~/.cache/ms-playwright/ 2>/dev/null             # test:release ONLY if Playwright's browser is installed (below)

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

- **`test:release`** (`test:core` ×2, the e2e on the real disk, `test:web --e2e`, `test:sims:stress`)
  runs **only if Playwright's browser is installed** for `prince-dev`. `~/.cache/ms-playwright/` must
  hold the `chromium_headless_shell-NNNN` build that `web/`'s Playwright expects (`docs/testing.md`).
  `prince-dev`'s cache starts empty.
  - Either install it (`cd web && npx playwright install chromium`, network) and run
    `bun run test:release`;
  - or skip it, and **write down that it was skipped**, in `$R/logs/move-notes.txt` (`prince-dev`'s
    notes file for this move). The tiers above still gate the tag; only the browser e2e and the
    stress pass are missing.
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
# the checkout of $TAG that step 4's dry run tests (removed again in step 4)
git -C $OLD worktree add --detach $MOVE/tag-src $TAG && (cd $MOVE/tag-src && $BUNP install --frozen-lockfile)
ls $MOVE/tag-src/docs/runbooks/prod-dryrun/run.sh    # the kit is in $TAG; if not, see step 4
```

**[prince]**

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

- **Rollback:** **[prince]** `sudo rm -f $R/shared/.env $R/shared/web.env`.

### Step 4 — the flag, stop the services (DOWNTIME STARTS), the quiet copies

```bash
# [prince] ONLY if step 3 listed a bastrade-watchdog timer: it was installed from the OLD templates,
#        so it watches /home/prince/bastrade/shared/MAINTENANCE, not $FLAG. Stop it for the move:
sudo systemctl stop bastrade-watchdog.timer

# [prince-dev] the flag (prince cannot write into $R)
printf 'reason=move to prince-dev + release layout\nstarted=%s\nuser=%s\n' "$(date -u +%FT%TZ)" "$USER" > $FLAG

# [prince]
sudo systemctl stop bastrade-web
sudo systemctl stop bastrade            # drains (≤ 20 s), flushes the recorder, checkpoints the WAL
systemctl is-active bastrade bastrade-web   # inactive inactive

# [prince] independent copies of the now-quiet DBs: step 5 installs THESE (no second snapshot)
$BUNP $SNAP $OLD/data/bastrade.db $MOVE/core-stopped.db
$BUNP $SNAP $AUTHDB               $MOVE/auth-stopped.db
```

**[prince] The dry run on the quiet copies.** It takes about 2 minutes, during the downtime, and
nothing trades on a Saturday. `docs/runbooks/prod-dryrun/run.sh` repeats the 3 Dec dry run
(`docs/runbooks/prod-dryrun-report.md`) on exactly the files step 5 installs:
1. it copies them read-only into its own private `/tmp` dir;
2. it migrates the copy with `$TAG`'s `openDb`;
3. it boots `$TAG`'s core on it against the angel-sim, on loopback, for a Monday and a Saturday;
4. it reopens the copy with 23a91b2 and boots that core too;
5. it runs the web's auth migrations;
6. it deletes every copy.

It contacts neither Angel nor production, and prints no secret.

```bash
# NODE: the node the old dashboard runs (bastrade-web's ExecStart)
BUN=$BUNP NODE=/home/prince/.local/share/fnm/node-versions/v24.16.0/installation/bin/node \
WEB_NODE_MODULES=$WEB/node_modules \
  $MOVE/tag-src/docs/runbooks/prod-dryrun/run.sh $MOVE/core-stopped.db $MOVE/auth-stopped.db > $MOVE/dryrun.txt 2>&1
echo "exit $?"; less $MOVE/dryrun.txt                         # exit 0, and the list below
git -C $OLD worktree remove --force $MOVE/tag-src && git -C $OLD worktree prune
```

- **If `$TAG` lacks the kit,** run the kit from a checkout of `feat/v2-prod-dryrun`, with
  `NEW_REPO=$MOVE/tag-src` in front.
- **It must show all of these:**
  - `integrity_check: ok` everywhere;
  - `migrated schema == a fresh new-code schema …: YES`, and a state diff of new NULL columns only;
  - both boots: `/health/live` and `/health/ready` 200, the API 200, both webhooks **401**,
    `"error": null`, `core_exit_code 0`;
  - P1 / P2: `calendar_coverage_low` only;
  - the old code: `api_status 200`, and `old core.log errors: none`;
  - the auth DB: `toBeCreated []`, `toBeAdded []`, `unchanged: true`;
  - the last line: `removed …`.
- **Anything else: STOP.** Do this step's rollback below (nothing has changed yet), keep
  `$MOVE/dryrun.txt`, and tell the lead.

- **Rollback:** it restarts 23a91b2 on the untouched original DB. The new core has not run yet, so
  there is nothing to check first. (Coming here from step 6's rollback: that step ran the flat check.)
  1. **[prince]** `sudo systemctl start bastrade && sudo systemctl start bastrade-web` (and restart the
     old watchdog timer if you stopped it).
  2. **[prince-dev]** `rm -f $FLAG`.

### Step 5 — the state into `shared/`

```bash
# [prince] the original env files must not have changed since step 3 (prints only OK / FAILED)
sha256sum -c $MOVE/env.sha256

# [prince] nothing may be at the DB destinations yet: no copy, no stray -wal/-shm. Root does the
#        matching, because prince's shell cannot list $R. Must print NOTHING:
sudo find $R/shared/data $R/shared/web-data -maxdepth 1 \( -name 'bastrade.db*' -o -name 'auth.db*' \)

# [prince] install the quiet copies taken in step 4; the scrip cache; the recordings (same disk: a rename)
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
  # [prince] the recordings back to prince
  sudo test -d $R/shared/data/recordings && sudo mv -T $R/shared/data/recordings $OLD/data/recordings && sudo chown -R prince:prince $OLD/data/recordings
  # [prince] the originals back
  for f in $OLD/data/bastrade.db $OLD/data/bastrade.db-wal $OLD/data/bastrade.db-shm \
           $AUTHDB $AUTHDB-wal $AUTHDB-shm $OLD/.env $WEB/.env; do
    [ -e "$f.pre-r5" ] && mv "$f.pre-r5" "$f"
  done
  # [prince] remove the copies WITH their -wal/-shm; then the find must print NOTHING
  sudo rm -f $R/shared/data/bastrade.db{,-wal,-shm} $R/shared/web-data/auth.db{,-wal,-shm}
  sudo find $R/shared/data $R/shared/web-data -maxdepth 1 \( -name 'bastrade.db*' -o -name 'auth.db*' \)
  ```
  Then do step 4's rollback. That restarts 23a91b2. The new core has not run before step 6, so no
  flat check is needed here; step 6's rollback runs it before it comes here.

### Step 6 — the core unit (rendered in M1), started from the release

```bash
# [prince-dev] `current` appears only now; then the CLEAN verify, before anything is installed
ln -s releases/$REL $R/current
(cd $PRE/rendered && systemd-analyze verify --man=no *.service *.timer && echo VERIFIED)   # silent + VERIFIED, else STOP
grep -rnE '@(USER|ROOT)@|/home/prince/' $PRE/rendered                                      # prints NOTHING
diff $PRE/etc/bastrade.service $PRE/rendered/bastrade.service
#   only User=prince → prince-dev, WorkingDirectory, EnvironmentFile, ExecStart, + Environment=BASTRADE_ROOT (+ comments)

# [prince]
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
# [prince]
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

- **Rollback:** it ends by restarting 23a91b2 (steps 5 and 4), and the new core has run.
  0. **[prince-dev] The flat check first, while `$R/current` still exists:** `flatcheck` must print
     `FLAT`. On a Saturday it will (no symbols, market closed). If it prints `NOT FLAT`, **stop**:
     close the positions as **Rolling the code back** says, and run `flatcheck` again.
  1. **[prince]**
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
# [prince]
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
sudo systemctl enable --now bastrade-watchdog.timer    # [prince] only if installed in step 6
```

**DOWNTIME ENDS.**

- **Rollback** (the dashboard only; the core stays on the release, so 23a91b2's CORE does not run and
  no flat check is needed. To roll the core back as well, use step 6's rollback, flat check first):
  1. **[prince]**
     ```bash
     sudo systemctl disable --now bastrade-watchdog.timer 2>/dev/null || true
     sudo systemctl stop bastrade-web
     ```
  2. **[prince]** Rename `$AUTHDB{,-wal,-shm}` and `$WEB/.env` back from `*.pre-r5`, as R5 step 7.
  3. **[prince]**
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
# [prince]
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

**The equity order policy in force**, set per the canary gate (M0.7). Read it, and switch it if
needed, **on the dashboard** (logged in through the public URL):
- **Read:** Home → the *Readiness* card's line.
  - "Order types: LIMIT + stop-limit" is `limit_sll`, the default.
  - "Order types: MARKET + stop-market (fallback)", in red, is `market_slm`.
- **Switch: ONLY if the canary gate failed** (or as Monday's first lever, M7):
  1. Settings → **Share order types** → *Order types in use*: pick **MARKET + stop-market
     (fallback)**.
  2. Confirm **Switch** in the dialog "Switch to MARKET + stop-market?".
  3. The badge **In use** moves, and Home's line turns red "(fallback)".

  Switching back is the same, with **LIMIT entry + stop-limit (default)**.
- **Leave the order prices alone:** the buffers and TTL in the same card, and its **Save order
  prices** button. They are the trader's decision (`docs/runbooks/order-types.md`).

**[prince-dev] The backup, if the dashboard is down: the core's API.** It shows the same setting
(`effective.orderPolicy`) and makes the same switch. The password goes through the environment,
never the command line:

```bash
J=$(mktemp); chmod 600 $J                                              # a cookie jar, removed below
P="$(sed -n 's/^DASHBOARD_PASSWORD=//p' $R/shared/.env)" $R/current/runtime/bun -e 'process.stdout.write(JSON.stringify({password: process.env.P}))' \
  | curl -s -o /dev/null -w '%{http_code}\n' -c $J -H 'content-type: application/json' --data-binary @- http://127.0.0.1:8080/api/login   # 200
curl -s -b $J http://127.0.0.1:8080/api/order-settings; echo          # "effective":{"orderPolicy":"limit_sll",…}
# ONLY if the canary gate failed (or as Monday's first lever, M7):
curl -s -b $J -X PUT -H 'content-type: application/json' -d '{"orderPolicy":"market_slm"}' http://127.0.0.1:8080/api/order-settings; echo
curl -s -b $J http://127.0.0.1:8080/api/order-settings; echo          # "effective":{"orderPolicy":"market_slm",…}
rm -f $J
```

- A change, from the dashboard or the API, writes an `ORDER_SETTINGS` audit row. It applies from
  the next order: no restart. Positions already open keep the types they were opened with.
- Record the policy in force, and why (the canary gate's result: **[prince]**
  `cat $MOVE/canary-gate.txt`), in `$R/logs/move-notes.txt`. `prince-dev` cannot write to `$MOVE`
  before M5.
- `docs/runbooks/order-types.md` has the rest.

- Log in through the public URL; the operator password is unchanged.
- **Monday readiness: one of these two.**
  - A manual Angel login from the dashboard on Saturday: session minted, feed connected, and the recorder writing under `$R/shared/data/recordings/`.
  - Or the same check at 08:30 on Monday, with R5's rollback ready (**Full rollback**, which starts
    with the flat check).

## M5. Saturday: move the dev checkout (only after M4 passes)

**Gate: nothing may still use the old tree**: no working folder, no executable, no open file in it.
These must print nothing:

```bash
# [prince]
sudo find /proc/[0-9]*/cwd /proc/[0-9]*/exe -maxdepth 0 -lname '/home/prince/BasTrade*' 2>/dev/null
sudo find /proc/[0-9]*/fd -lname '/home/prince/BasTrade*' 2>/dev/null | head
```

- `exe` catches a process whose binary lives in the tree (a bun or node under `node_modules`, a
  worktree's build).
- The lead found 23 processes with their working folder in the tree on 3 Dec. Stop each one, or wait
  for it to exit.

```bash
# [prince]
test ! -e /home/prince-dev/BasTrade && sudo mv -T /home/prince/BasTrade /home/prince-dev/BasTrade
test ! -e /home/prince-dev/bastrade-backups && sudo mv -T /home/prince/bastrade-backups /home/prince-dev/bastrade-backups
sudo chown -R prince-dev:prince-dev /home/prince-dev/BasTrade /home/prince-dev/bastrade-backups
sudo -iu prince-dev bash -lc 'cd ~/BasTrade && git worktree repair $(git worktree list --porcelain | awk "/^worktree/{print \$2}" | sed "s#^/home/prince/BasTrade#/home/prince-dev/BasTrade#")'
```

- **Check:** compare `git worktree list` and each worktree's `git status --short` with `$MOVE/worktrees.txt` and `$MOVE/status.txt`, which now sit under `/home/prince-dev/bastrade-backups/move/`.
- **Re-runnable:** it is the same filesystem, so `mv -T` is atomic; `chown -R` and `worktree repair` can run again safely.
- **Rollback:**
  1. **[prince]** Run it in reverse with the same guards: `test ! -e` on the target, `sudo mv -T`
     back, `chown -R prince:prince`.
  2. Then `git worktree repair` as `prince`.

  Production does not depend on this tree any more, so this rollback does not touch the services.

## M6. Saturday: memory and the repo's own text

1. **[prince]** Copy the lead session's memory under the new project key:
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

## M7. Monday 7 Dec: the first live session on the new code

### First: configure production. It has never been configured

Production's DB (read on 3 Dec; `docs/runbooks/prod-dryrun-report.md` §2) holds only defaults:
- **no symbols**;
- **an empty webhook secret**;
- the kill switch **disarmed**;
- **global paper mode ON**;
- total capital 0;
- daily max-loss 0, which means **no daily-loss halt**.

The migration carries it over unchanged. So, as it stands, **every TradingView alert gets 401**,
because the stored secret is empty and an empty secret refuses all. Fixing only the secret would not
be enough: entries would still be skipped (`kill_switch_off`), or trade **paper**. No real order can
happen until all of the list below is done.

Who: Prince with the trader. When: Saturday after M4, or Monday before 09:15. Each item has a
dashboard screen. Go live (items 6 and 7) LAST, after the rest is checked:

1. **The webhook secret:** Settings → *Risk rules* → **Webhook secret**. Type a new long random
   value (e.g. `openssl rand -hex 24`), then **Save rules**.
   - Check: the field reads "A secret is already set".
   - Check: Setup → *TradingView webhook* no longer warns "No webhook secret is set".
   - Give the trader the secret privately: not in a chat log or a screenshot.
2. **The risk rules:** on the same card, **Max open positions** (5 today) and **Daily max-loss (₹)**.
   0 means no halt at all: set the trader's figure. Also **Trading start / end** (09:15 / 15:15
   today). Then **Save rules**.
3. **The symbols:** Symbols → **Add symbol**, for each one:
   - quantity (or lots), product (MIS / CNC);
   - stop / target, the price bands;
   - the Long and Short switches;
   - the Signals mode ("Entry only", or "Long / short / exit").

   A new symbol starts on **PAPER**. `{{ticker}}` in its alerts must match the symbol name exactly.
4. **The trader's TradingView alerts:** in every live alert (trader guide
   `docs/trader/2026-12-07-what-changes-monday.md` §3):
   - **Message:** Setup → *TradingView webhook* → **Copy**, with `PASTE-YOUR-WEBHOOK-SECRET-HERE`
     replaced by the secret from item 1;
   - **Webhook URL:** Setup → *TradingView webhook* → *Webhook URL* → **Copy**. That is the public
     `/webhook` address M4 checked through Caddy.

   An alert still holding an old or placeholder secret gets **401** in TradingView's alert log.
5. **The capital:** Setup → *Confirm today's capital* → **Lane** Live (Paper for paper practice) →
   **Amount (₹)** → **Confirm capital**. This is every morning. It also sets that lane's total
   capital (0 today).
6. **Paper or live:** Settings → *Safety & routing* → **Global paper mode** OFF ("LIVE armed").
   Then, on Symbols, **Promote to Live** for each symbol that trades real money.
   - Global paper ON sends every symbol to paper.
   - A symbol still flagged PAPER trades paper.
   - If Monday is meant to be paper practice, leave both alone: the order-type checks below then do
     not apply, because paper orders never reach Angel.
7. **The kill switch:** Settings → *Safety & routing* → **Kill switch** ARMED ("Trading allowed").
   Disarmed, every alert is skipped as `kill_switch_off`, paper included.
8. **Check on Home:**
   - the top line reads "LIVE mode armed";
   - the kill switch reads ARMED;
   - *Readiness* shows Angel session Valid and Capital confirmed Yes;
   - the first real alert shows **200** in TradingView's alert log.

### Before 09:15

- The morning login (session minted, feed connected) and the capital confirm, as every day.
- The order policy in force is what M4 recorded: Home → *Readiness* → "Order types: …" (M4; the
  API is the backup).
- Telegram is quiet: **no P1 since Saturday other than `calendar_coverage_low`**.
  - That one is expected. It fires at every boot and is sent once a day until the 2027 NSE holidays
    are added: the dated to-do in M8.
  - Any other P1 must be explained before the open.

**Watch the first live equity trade** (the Angel order book, `journalctl -u bastrade -f`, the dashboard):

1. **The entry is a LIMIT, not a MARKET** (`limit_sll`), and it **fills**. It must not sit unfilled:
   the entry TTL (`xw_eq_entry_ttl_s`) cancels it.
2. **Its stop is placed as an SL-L** (variety `STOPLOSS`, `STOPLOSS_LIMIT`), and it waits as "trigger
   pending". There must be no `protect_failed`, no rejected stop, and no P1.
3. **The target is placed**, when the symbol has one.
4. **The position records the policy it opened with:** `limit_sll`, or `market_slm` if M4 switched it.
   - The dashboard shows only the current setting (Home, Settings), not each position's own policy.
   - The order book shows it in the order types: LIMIT / SL-L, or MARKET / SL-M.
5. **Every alert gets through (M0.8).**
   - In **TradingView's alert log**, the Webhook status column must show no **400**. A 400
     `invalid_exchange` means the template's `exchange` is not NSE, BSE or MCX.
   - On the **dashboard** (the inbox and the audit), there must be no **`delayed_data_alert`** (a P1
     in Telegram too) and no **`invalid_exchange`**.
   - Either one means that alert's entries are refused. Fix the template or the chart's data feed
     (M0.8). It is not a lever on the order types.

**Around 15:30, watch for `ltp_no_ticks`** (or `ltp_symbol_stale`) in Telegram: the feed may go silent
at the new 15:30 stock close, while the core counts the whole 15:30 minute as market hours (MCX sim
finding F3, `docs/runbooks/mcx-sim-report.md`). If it fires, record the time in
`$R/logs/move-notes.txt` and tell the lead.

**The first lever: `market_slm`.** Use it if any of these goes wrong:
- a stop is rejected (the position is flattened at once, `protect_failed`);
- entries do not fill;
- Angel converts or refuses the LIMIT.

Switch on the dashboard: Settings → **Share order types** → **MARKET + stop-market (fallback)** →
confirm **Switch** (M4).
- Check that Home's *Readiness* line reads "Order types: MARKET + stop-market (fallback)", in red.
- If the dashboard is down, use M4's backup: `PUT /api/order-settings {"orderPolicy":"market_slm"}`.
- It applies from the next order, with no restart.
- Positions already open keep their policy; close one by hand if it must change.
- Record the switch in `$R/logs/move-notes.txt`, then tell the lead and Prince.
- Only if that does not help: R5's rollback, under the rules in **Rolling the code back** below.
  **During the session the flat check will not pass:** first close every position as that section
  says, or wait for the 15:00 square-off and then close any CNC position by hand. Roll back only
  when `flatcheck` prints `FLAT`.

## M8. Afterwards

- **TO DO by Thu 31 Dec 2026: add the NSE 2027 holiday list.**
  - **Why:** the built-in NSE calendar ends 2026-12-31, so P1 `calendar_coverage_low` fires at every
    boot (since 1 Dec, already on 23a91b2), and R4 sends it once a day. After 31 Dec the core knows
    no 2027 holiday: it would treat an NSE weekday holiday as a trading day.
  - **When NSE publishes its 2027 trading-holidays circular,** **[prince-dev]** edits
    `$R/shared/.env`:
    - `NSE_HOLIDAYS=<every 2027 trading holiday, comma-separated YYYY-MM-DD>`;
    - `NSE_CALENDAR_COMPLETE_UNTIL=2027-12-31`.
  - **Then restart the core outside market hours:** `sudo systemctl restart bastrade`. Check that
    `journalctl -u bastrade -n 60 --no-pager` shows no `calendar_coverage_low`.
  - **Better still:** in a release, add the dates to `NSE_HOLIDAY_LIST` in `src/util/calendar.ts`
    and bump its `NSE_CALENDAR_COMPLETE_UNTIL`. The env lines are the stopgap.
- **R5's "After a week" list applies**, with the new paths.
- **Keep `$MOVE` until Prince is sure.** It holds the snapshots, the snapshot tool, the bundle, and the env checksums. Then archive or delete it: the old `.env` copies under the moved tree hold live credentials.
- **Static IP and Caddy are unaffected:** the same VM and the same loopback ports.

## Rolling the code back (the DB after the new code has run)

The new core migrates the DB the first time it starts (step 6). **"Same v2 schema, DB compatible"
no longer holds.** This was checked by reading `src/store/db.ts` and `schema.sql` at `23a91b2`
(`prod-v2-20261203`) and at `feat/v2` c0c0b5b (`src/store/` is unchanged at 2b27869), and the old
code's INSERTs. Then a round trip under
`/tmp`:
1. a v2 DB made by 23a91b2;
2. migrated by c0c0b5b, which wrote a v3 symbol, an `eq_order_policy` and a `limit_sll` /
   `signal_exit` row;
3. reopened by 23a91b2, which read it, inserted and closed positions through its own repositories;
4. `integrity_check` ok.

**Then on production's real DB (3 Dec), `docs/runbooks/prod-dryrun-report.md`.** Read-only
copies were migrated by `feat/v2` 9b0da2a and again by 8bd966d:
- integrity ok, and the schema is identical to a fresh DB;
- the new core booted green on the angel-sim;
- 23a91b2 reopened the copies and booted on them.

That run found the no-target hazard below. Step 4 repeats it on the quiet copies.

**What the migration does: additive only.**
- **Nullable columns, no defaults:**
  - `symbols.signal_mode`, `symbols.target_mode`;
  - `positions.target_mode`, `exit_signal`, `order_policy`, `inst_qty_unit`, `inst_point_value`;
  - `alert_inbox.exchange`;
  - `settings.eq_order_policy`, `eq_entry_buffer_pct`, `eq_exit_buffer_pct`, `eq_stop_limit_gap_pct`,
    `xw_eq_entry_ttl_s`;
  - `settings`, MCX M6 (the MCX order buffers and TTL; NULL = the code defaults):
    `mcx_entry_limit_buffer_pct`, `mcx_exit_limit_buffer_pct`, `mcx_stop_limit_gap_pct`,
    `xw_mcx_entry_ttl_s`;
  - `settings`, MCX M8 (the MCX segment settings): `mcx_enabled` (NULL = MCX **OFF**),
    `mcx_entry_start`, `mcx_last_entry`, `mcx_max_basis_pct`, and `mcx_margin_budget` (NULL = every
    MCX entry refused).
- **New tables:** `notify_state`, `notify_sent`, `health_probe`, `segment_halt`.
- **Two backfills:**
  - every existing equity position gets `order_policy = 'market_slm'` (what it was opened with);
  - open rows with no `capital_charge` get `qty × entry × point value`. The point value is 1 for
    every EQ / NFO row, which is the old formula.
- **Nothing is dropped, renamed or retyped.**

**What 23a91b2 does with the migrated DB.**
- It opens it normally. It has no schema-version check, and its own migrations find their columns
  and skip them.
- Every INSERT names its columns, so its new rows get NULL in the new ones. `SELECT *` hands it extra
  fields it never reads.
- It **ignores** every new column and table. So under the old code:
  - **v3 symbols trade as v2:**
    - BUY opens a long, and SELL opens a short if `allowShort`;
    - the stop and target come from `sl_pct` / `target_pct`;
    - an **`EXIT` alert is refused** (`bad_action` in the audit), and no reversal happens;
    - positions leave only by stop, target or EOD.

    Tell the trader before his TradingView alerts rely on EXIT.
  - **Equity orders are MARKET / SL-M again**, whatever `eq_order_policy` says. The setting stays in
    the DB for a roll forward.
  - The R4 notifier state is ignored: 23a91b2 has no R4.

**An open v3 no-target position stops 23a91b2 from trading at all.** A v3 symbol with no target
(`target_mode 'none'`, the v3 default) opens rows with `target_price` NULL. 23a91b2's
`positionsRepo.getActive` throws on such an open row
(`open position id=N has null target_price (corrupt row)`). While one is open, in any lane, paper
included:
- **every alert fails in the worker,** for every symbol: `inbox_process_error`, retried each
  second, and **no entry is placed**;
- **`/api/status` returns 500,** so the dashboard's Home cannot load its status.

It clears only when that row closes. This was shown on 3 Dec by booting 23a91b2 on production's
migrated DB holding such a row (report §5).

**Switch code (either way) only when FLAT: no open and no pending positions, in any lane, CNC
included.**
- **The no-target hazard above.**
- The old code manages a `limit_sll` row with MARKET / SL-M types. Its working SL-L stop would be
  re-armed or modified as SL-M.
- A row the old code opens gets `order_policy` NULL. After a roll forward, the new code reads NULL as
  the **current** setting (`limit_sll`), though the row was opened MARKET / SL-M. The round trip
  confirmed this.
- **A full rollback** puts back a DB that does not know the new core's positions. Anything still
  held at Angel would then be unmanaged.

**The flat check: before ANY way back to 23a91b2.**
- **Before what:** step 6's rollback, the **Full rollback** below, and M7's last lever.
- **Who and how:** **[prince-dev]**, while the new core still runs (or just after it stopped), and
  **before** `$R/current` or `$R/shared/data/bastrade.db` is touched. Run `flatcheck`, from
  Conventions. It is read-only.
- **The rule:** it prints each open or pending row, marks the no-target ones, and ends with `FLAT`
  (exit 0) or `NOT FLAT` (exit 1). **Roll back only when it prints `FLAT`.**

**If it prints NOT FLAT, close the rows by hand, with the NEW core still running** (it books each
close in the DB). Then run `flatcheck` again:
1. **A `pending` row** (the entry is not filled): wait 30 s; the entry TTL cancels it and the row
   closes `unfilled`. If it stays: in the Angel app, **Orders** → that BUY / SELL LIMIT → **Cancel**.
2. **An MIS row:**
   - before 15:00, wait for the core's square-off: 15:00 equity, 15:10 futures. It books `eod`;
   - or close it now as in 4.
3. **A v3 row** (the `v3_long_short_exit` mark, with or without NO TARGET): if the trader's EXIT
   alert for that symbol is live, firing it closes the row. The core cancels the stop, proves the
   cancel, flattens, and books `signal_exit`. Otherwise, close it as in 4.
4. **Any live row, by hand, in market hours (09:15–15:30)**, in the Angel app:
   1. **Positions** → the symbol → **Exit** the full quantity at market. A long is a SELL, a short a
      BUY. The app accepts MARKET even on NFO.
   2. **At once, Orders:** cancel that symbol's working stop ("trigger pending" SL / SL-L) and its
      target LIMIT. A stop left on a flat account would open a new position when it triggers.
      - Exit FIRST, then cancel. Cancelling the stop first leaves the position naked, and the core
        re-arms it.
   3. Within about a minute the core sees the broker flat and books the row `manual` (audit
      `RECONCILE open_gone_from_broker:manual`). It also cancels any leg still working.
5. **A `paper` row** is not at Angel and cannot be exited in the app:
   - MIS: the square-off closes it;
   - v3: its EXIT alert closes it;
   - a paper CNC row: ask Prince.
6. **Outside market hours** nothing can be exited. A CNC row (or any row) still open waits for the
   next session. **Never start 23a91b2 with a NO TARGET row open:** ask Prince.

**The ways back, and what each does with the data:**

| Way back | Code | DB | Trades since |
|---|---|---|---|
| **Code-only, keep the DB** (the default) | 23a91b2 in the OLD layout: R5's full rollback below (undo M5 first if it ran) | The migrated DB, **copied back** over the restored original (R5's note; as [prince], with `$SNAP`, then `chown prince:prince`). 23a91b2 runs on it, as above | **kept** |
| **Full rollback with the original DB** | 23a91b2, old layout | `$OLD/data/bastrade.db` (the `*.pre-r5` original from step 5, never migrated; the same as `$MOVE/core-stopped.db`) | **lost**: everything since Saturday's cutover |
| **`rollback.ts --restore-db`** (release layout) | An older RELEASE in `$R/releases`. All are `$TAG` builds, so not 23a91b2 | `shared/backups/predeploy/<current>/core.db`: the snapshot taken just before the CURRENT release went live (deploy.md §5). It is already migrated | **lost**: every trade, fill, P&L and capital confirm since that snapshot |

- **There is no 23a91b2 release in the release layout,** and that tree lacks what the installed units
  run: the watchdog, the disk check, the alert handler, `scripts/ops/`. Going back to the v2 CODE
  therefore means the old layout.
- **Use a code-only rollback** (keep the DB) when the code misbehaves and the data is sound. That is
  almost always the case: the new columns are inert for the old code.
- **Use `--restore-db`, or the original DB, only when the new code DAMAGED data:** wrong rows,
  corrupted state. Use it with the market closed, and only after Prince accepts losing the trades in
  the table above. The broker remains the truth: the core reconciles against it at boot.

## Full rollback

0. **[prince-dev] The flat check, first:** `flatcheck` must print `FLAT`. Run it before the watchdog
   timer, the flag or any service is touched. Every way below ends with 23a91b2 running.
   - `NOT FLAT`: **stop**, close the rows as **Rolling the code back** says, and run it again.
   - Never go on past a `NO TARGET` row.
1. **Before M5** (the checkout not moved): use R5's full rollback, with this runbook's paths and these
   changes:
   - **[prince]** the watchdog timer goes FIRST, as R5 says;
   - **[prince-dev]** writes and removes `$FLAG`;
   - **[prince]** moves the recordings back:
     `sudo mv -T $R/shared/data/recordings $OLD/data/recordings && sudo chown -R prince:prince $OLD/data/recordings`;
   - **[prince]** renames the `*.pre-r5` originals back.

   The old units find `/home/prince/BasTrade` unchanged.
2. **After M5:** first undo M5 (the guarded `mv -T` back, `chown -R prince:prince`, `git worktree repair` as `prince`). Then run R5's full rollback as in 1.
3. **In both cases**, the data written after the cutover lives in `$R/shared/`. Whether to copy it
   back is **Rolling the code back** above. R5's note on copying it back applies, with two changes:
   - `prince` reads it only through `sudo`;
   - **[prince]** makes the copy: `snapshot-db.ts` run by root, with `$SNAP`, then `chown prince:prince`.

## Open points for the lead session

1. ~~The snapshot script.~~ **Resolved (rev 3):** `git archive $TAG` of `scripts/ops/snapshot-db.ts`
   and `scripts/ops/lib/snapshot.ts` into `$MOVE/tool`. It is the release's own code, so there is
   nothing to diff.
2. ~~The final form of `render-units.ts`.~~ **Resolved (rev 3):**
   `render-units.ts --user prince-dev --root $R --out $PRE/rendered`, identical to the release's
   `units/` (M1 checks this with `diff -r`).
3. The list of Prince's user-level Claude settings, MCP servers and skills to copy (M0.5).
4. ~~The GitHub key.~~ **Decided:** the personal key stays (see Decided).
5. ~~The STOPLOSS_LIMIT probe has no script.~~ **Resolved:** the equity canary's SL-L probe
   (`feat/v2-canary-sll`) runs in M0.7. It must be in `feat/v2` before Friday 10:00: the dry-run
   line in M0.7 checks that.
6. ~~The dashboard does not show the equity order policy.~~ **Resolved (rev 4):** since `feat/v2`
   8bd966d it does:
   - Home → the *Readiness* line "Order types: …", red on the fallback;
   - the switch is Settings → **Share order types**, with a confirmation and no restart.

   M4 and M7 use the dashboard; `/api/order-settings` is the backup.
7. **The freeze SHA and `$TAG`:** the lead names them Friday by 15:30 IST. M0.1 waits for that.
