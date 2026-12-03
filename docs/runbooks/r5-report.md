# R5 report — operations: release-folder deploys, the quiet-window guard, rollback

**Branch:** `feat/v2-r5` (worktree `.worktrees/v2-r5`). It started from `feat/v2` 86da032; `feat/v2`
was merged in at 23a91b2, 806c47a and 13695a5 (with R4: the watchdog and its MAINTENANCE rules). Not
pushed.

**Status:** done for the reduced scope below. Nothing was installed or run on the live system.

## 0. Scope (Prince, 3 Dec 2026)

**Built and active:**
1. **Release-folder deploys.** A pushed tag/commit becomes an immutable, self-contained release with
   its own `node_modules`, web build and pinned bun / node. Shared state lives outside the releases.
   `current` flips atomically.
2. **The quiet-window guard.** Deploys and rollbacks are refused inside the configured windows. The
   default is NSE: 08:40–15:40 IST on NSE trading days. The windows are config
   (`deploy/ops-schedule.json`, `OPS_QUIET_WINDOWS`), so MCX can extend them to about 08:40–23:59.
   Override: `--emergency --reason`, logged.
3. **A DB snapshot before the switch,** and the new code migrating a **copy** of it first.
4. **The health gate** after the restart (core ready + dashboard login page), **automatic rollback**
   if it fails, and **`rollback.ts`** (optionally restoring the pre-deploy DB snapshot).
5. **The maintenance flag** `/home/prince/bastrade/shared/MAINTENANCE`, agreed with R4. Deploy and
   rollback hold it while they stop or restart services, so R4's watchdog never restarts a core
   stopped on purpose. The file is `key=value` lines (`reason`, `pid`, `started`, `host`, `user`,
   `token`). It is released on exit and on SIGINT / SIGTERM / SIGHUP. For the cases that cannot be caught
   (`kill -9`, OOM), R4's watchdog (confirmed and implemented by R4):
   - ignores a flag whose pid is dead on this host;
   - pages P1 `maintenance_stale` when any flag is older than 30 min (`BASTRADE_MAINTENANCE_MAX_MIN`;
     re-paged every 10 min).
6. **The first-migration runbook,** simplified: the units change **only their paths**.
7. **The disk-free alert** (P1 `disk_low` below 50 GB; the disk is ~76 % full) plus a
   current-release integrity check (P1 `release_damaged`).

**PARKED** (Prince: "no backups — Azure backs up the VM disk — and no hardening for now"). These stay
in the repo, are marked `PARKED` at the top of every file, are not installed, and are not referenced
by the active runbooks or the deployer:
- the encrypted backups to Azure Blob, the on-change backups, the restore drill and its timers;
- the hardened systemd directives;
- the Caddy allowlist / headers template;
- the journald, apt and needrestart templates;
- the Azure lifecycle policy;
- `docs/runbooks/backups.md`.

They live in `deploy/parked/` (with a README) and `scripts/ops/{backup,restore-drill,decrypt}.ts` +
their libs. Their tests still run in `bun test`, so they do not rot.

## 1. Results (at the final commit)

| Check | Result |
|---|---|
| `bun test --parallel=4` from the root | **2967 pass, 1 skip, 0 fail** (2968 tests, 244 files), at 65bf581 |
| Typecheck (`tsc --noEmit`) | clean |
| Web vitest (`web/`: `npm ci` with fnm's node 24.16.0, then `vitest run`) for the label change | 45 files, **388 passed** (final commit) |
| The R5 tests alone (`tests/unit/ops.*`, `tests/integration/ops.*`) | 168 pass, 1 skip (the age round trip: `age` is not installed), 0 fail — 169 tests, 18 files |
| Full dry-run deploy under /tmp (`bun scripts/ops/dry-run-deploy.ts`) | **PASS** at 65bf581, 324 s. Deploy 1 `DEPLOYED`: pre-flight `bun test --timeout 20000` 207 s + typecheck 7 s, health gate, 30 s stability window. Deploy 2 `ROLLED_BACK` in 47 s: the web process exited, caught by the liveness probe |

### 1.1 The dry run

`bun scripts/ops/dry-run-deploy.ts` uses the real deployer, the real build and the real pre-flight.
The services are child processes started from `current` on OS-picked ports; nothing uses systemctl,
the real paths or Azure.

1. A throwaway git origin in /tmp gets the current commit as tag `dryrun-good`, plus a broken commit
   (the dashboard exits at start) as `dryrun-broken`.
2. **Deploy 1 → `DEPLOYED`:**
   - build: bun install, npm ci, the better-sqlite3 check, the web build;
   - pre-flight: `bun test` (sims included) + typecheck;
   - the pre-deploy snapshot, then the migration on a copy;
   - switch, restart, health gate passed;
   - both processes run from `releases/<name>`.
3. **Deploy 2 (broken dashboard) → `ROLLED_BACK`:**
   - the health gate fails;
   - the release is marked FAILED and P1 `deploy_failed` is raised;
   - `current` flips back, both services restart, and release 1 is healthy again;
   - the maintenance flag is held during both restarts and gone at the end.
4. The first dry run (an earlier commit) caught a real bug: the dashboard answers `/login` with
   `307 → /login?redirect=%2F`, and the health gate now follows same-origin redirects.

### 1.2 Review findings (review-r5) → fix → test

| Finding | Fix | Test |
|---|---|---|
| CRITICAL-1: in the parked Caddy template, `handle` sorting ran `/webhook*` (403) before `@tradingview`, so every alert would have been refused | the blocks are wrapped in `route { }` (written order); each ends in a responder; the README notes the bug and that the template was never run on real traffic | `ops.templates`: the TradingView route precedes the 403 in the **adapted JSON** (and `/health/live` precedes `/health/*`) |
| HIGH: R4's watchdog restarts a core stopped on purpose | the maintenance flag `shared/MAINTENANCE` (agreed with R4): deploy and rollback hold it across stop / restart / health / stability; every manual runbook step sets it first; the full rollback disables the watchdog FIRST | `ops.maintenance`; `ops.deploy` "the maintenance flag" (5 tests) |
| HIGH: SIGHUP / `kill -9` / OOM leaves the flag behind | released on SIGINT / SIGTERM / **SIGHUP** and on exit; the flag is `key=value` with `pid=` and `started=` so R4's watchdog ignores a dead pid and pages `maintenance_stale` after 30 min (confirmed and implemented by R4); runbooks say run deploys in tmux | `ops.maintenance`: the format, plus a real child process killed with SIGHUP / SIGINT / SIGTERM leaves no flag |
| HIGH: a failed `rollback --restore-db` left both services stopped, silently | a failure after the stop restarts both services on the release that was running, waits for health, raises P1 `rollback_failed` (`why` / `fix`), returns `failed` | `ops.deploy` "HIGH: a --restore-db that fails after stopping…" (sabotaged snapshot → services back, alert, flag gone) |
| MED: the first migration left the originals usable (old DB, old `.env` with live credentials) | step 5 renames `bastrade.db{,-wal,-shm}`, `auth.db{,-wal,-shm}` and both old `.env` to `*.pre-r5` after the snapshots; the step rollbacks (5, 7) and the full rollback rename them back | runbook (manual procedure) |
| MED: step 5's rollback left `-wal`/`-shm`, so a retry could corrupt | the rollback removes `{,-wal,-shm}` and checks for strays; `snapshotSqlite` refuses a destination with a stray `-wal`/`-shm` | `ops.snapshot` "refuses a destination with a stray -wal / -shm" |
| MED: the health gate checked once | a 30 s stability window (`--stability-s`): health every few seconds, the SAME MainPID and NRestarts (systemd), or the same child pid (dry run) | `ops.deploy` "MED-5: … crashes within the stability window is rolled back" |
| MED: a `DB_PATH` typo would start on an empty DB | with a previous release, a missing core DB refuses the deploy before building (a first deploy may start empty) | `ops.deploy` "MED-6" (2 tests) |
| MED: "TradingView resends" a 502 | the runbooks now say a 502 during a restart may LOSE an alert; deploy only outside the quiet windows; check the inbox after an emergency deploy | (docs) |

**Round 3 (review-r5 LOWs and the lead's decisions):**

| Item | Fix | Test |
|---|---|---|
| An interrupted deploy (Ctrl-C / SSH drop between the switch and the gate) left `current` unverified | `logs/inflight.json` is written before the switch and removed once settled. The next deploy / rollback (or `deploy.ts --recover`) re-runs the gate + stability on `current`: it keeps a healthy release, or marks it FAILED and rolls back | `ops.deploy`: the marker during the gate; a left-behind marker for a healthy release → completed; for a broken one → FAILED + rolled back, then the new deploy proceeds |
| `--restore-db` after an auto-rollback restored the wrong snapshot | the default after an auto-rollback is the FAILED release's pre-deploy snapshot (the DB just before that deploy); `--restore-from <release>` picks any one | `ops.deploy` "after an AUTO-rollback, --restore-db defaults to the FAILED release's…" |
| DB files world-readable | step 5 `chmod 600` (core + auth); `swapDbFile` writes mode 600 | the same test asserts mode 600 |
| Runbook tidy-ups | env files prepared in step 3 (shorter downtime) with a `diff` in step 5; `grep -n /home/prince/BasTrade $R/shared/*.env`; `TELEGRAM_*` / `HEALTHCHECKS` checked with `grep -c` (never printed); `${REL:?}` in step 2's `rm`; an `ls -la` inventory in step 3 | (runbook) |
| A test gap: pruning vs `shared/` | — | `ops.deploy` "pruning never touches shared/" (content, modes, rows) |
| Two sources for the flag path | `maintenanceFileFor(root)` reads `BASTRADE_MAINTENANCE_FILE` ONLY from `shared/.env` (what R4's watchdog loads); `ops.env` and the shell are ignored | `ops.maintenance` "ONE source for the path" |
| An invalid `OPS_QUIET_WINDOWS` blocked even an `--emergency` rollback | `loadScheduleSafe`: falls back to the NSE default with a warning (deploy, rollback, backup); `schedule.ts` still reports the error | `ops.schedule` "loadScheduleSafe" (3 tests) |
| The full rollback after step 7 enabled the watchdog | step 7's rollback and the full rollback disable `bastrade-watchdog.timer` FIRST | (runbook) |
| Start limits | **the lead's decision:** keep `Restart=always` with NO start limit (a limit would leave a crash-looping core stopped). `OnFailure` therefore does not fire for crash loops, by design; R4 pages them (`process_crash`, `core_started`, the watchdog's not-ready). Documented in the units and in `deploy.md` | `ops.templates`: `Restart=always`, no hardening |
| Parked items | noted in `deploy/parked/README.md` as "fix before reviving": Caddy 16 KB vs 16 KiB; the Azure lifecycle can delete the newest copy; a SAS of `rcl`, not `rcwl`; backoff for on-change backups; restore-drill row-count false failures; `--key-stdin` puts the key in VM memory | — |

**Round 4 (after merging `feat/v2` with R4):**

| Item | Fix | Test |
|---|---|---|
| R4 × R5 agree on the MAINTENANCE flag | R4's `parseMaintenanceFlag` / `evaluateMaintenance` read R5's `key=value` flag: pid, host, start time, reason. A dead writer is ignored; an old flag is overdue (`maintenance_stale`). One path source: the watchdog unit loads `shared/.env` and passes no `--maintenance-file`, and R5 reads the same file | `ops.maintenance.contract` (3 tests) |
| A pre-flight failure under heavy load (load average 26): the rig's 4 s health deadline was too tight for slow starts | the health gate takes an optional liveness probe (`alive`), so a child process that exited fails AT ONCE and names the service. The deadline can then be generous (rig 20 s); a broken release now fails in seconds, not at the deadline | `ops.health` "liveness probe" |
| A failed pre-flight showed only the tail of the output | `runStep` reports the `(fail)` / `error:` / `Expected` / `Received` lines from anywhere in the output, plus the tail | `ops.build` |
| The snapshot fixture was slow under disk load (100 single-row fsyncs) | one transaction for the fixture's rows (they stay in the WAL) | `ops.snapshot` |

**Round 5 (review-r5: APPROVED_WITH_NITS at 9304e5b):**

| Item | Fix | Test |
|---|---|---|
| MED (a): recovery ran before the window check, so it could switch / restart at 10:00 | recovery acts only where a deploy would be allowed (outside the quiet windows, or `--emergency --reason`). Otherwise the deploy / rollback is refused (exit 3) with the `deploy.ts --recover --emergency` hint, and nothing is changed | `ops.deploy` "(a) inside the window…" |
| MED (b): recovery did not check that the processes run `current` | recovery restarts both units (holding the flag) before its gate; a release still running is never pruned (`releasesInUse` reads `/proc/<pid>/cwd`) | `ops.deploy` "(b)…" ×2, "a release a service is still running is never pruned" |
| LOW: serial pre-flight timed out at 5 s on a loaded VM | pre-flight runs `bun test --timeout 20000`; the runbook says step 2 may need a retry | `ops.build` |
| LOW: step 5's `diff` could print a changed secret | step 3 records `sha256sum` of the original env files; step 5 runs `sha256sum -c` (OK / FAILED only) | (runbook) |
| LOW: the full-rollback copy-back wording | move the restored original (and its `-wal`/`-shm`) aside before `snapshot-db.ts` | (runbook) |

### 1.3 Test table

**Active scope:**

| File | Covers |
|---|---|
| `tests/unit/ops.marketGuard.test.ts` | the guard: the 08:40 / 15:40 edges; IST vs UTC dates; weekends; NSE holidays (built-in + `NSE_HOLIDAYS`); the provisional 2027 Republic Day; muhurat / budget special sessions; past-coverage fail-safe; the `--emergency` + `--reason` decision |
| `tests/unit/ops.schedule.test.ts` | the quiet windows are config: the file = the NSE default; an MCX window from the file or `OPS_QUIET_WINDOWS` (20:00 blocked on weekdays incl. an NSE holiday, open on Saturday, `24:00` end); `daily` windows; invalid config refused loudly |
| `tests/unit/ops.releases.test.ts` | release names; listing; the atomic relative-symlink flip; refusing incomplete releases; **rollback selection** (skips FAILED / ROLLED_BACK / incomplete, never "undoes", `--to`, `--allow-failed`); pruning (keep N + protected, never < 2) |
| `tests/unit/ops.maintenance.test.ts` | the flag path (`<root>/shared/MAINTENANCE` or `BASTRADE_MAINTENANCE_FILE`); the `key=value` format (`reason`, `pid`, `started`, `token`); hold / release; never replaces or removes someone else's flag; a real child process killed with SIGHUP / SIGINT / SIGTERM leaves no flag |
| `tests/unit/ops.snapshot.test.ts`, `tests/unit/ops.snapshotCli.test.ts` | `VACUUM INTO` captures committed WAL rows into one file, neither blocks nor is blocked by a writer, never overwrites, refuses a destination with a stray `-wal`/`-shm`; the CLI |
| `tests/unit/ops.health.test.ts` | the health gate: R4's `/health/ready` (200 iff ready, 503 reasons); a 403 / 404 falls back to `/health`; listen-first waits; a non-BasTrade `/health`; the deadline; the dashboard's same-origin 307; off-site redirects and loops; the instance check |
| `tests/unit/ops.diskCheck.test.ts` | the disk-free alarm (6 h re-alert, recovery, unreadable = low); release integrity (deleted `node_modules`, dangling shared links) |
| `tests/unit/ops.templates.test.ts` | the units carry exactly the release-layout paths (WorkingDirectory / ExecStart / EnvironmentFile = the deployer's START / ENV_FILES) and **no hardening directives**; the disk-check unit; parked material is marked PARKED and never referenced by the active runbooks or the deployer; trader labels exist for every active ops alert kind, and none for the parked ones; the parked Caddy template's route order in the adapted JSON (TradingView before the 403) |
| `tests/integration/ops.gitSource.test.ts` | the deploy source: a pushed commit / tag is accepted; an unpushed commit, a local-only tag, a moved tag or tracked changes are refused; untracked files only warn; the `git archive` export |
| `tests/integration/ops.deploy.test.ts` | the deployer with real child processes started from `current`: the happy path (shared links, read-only release, manifest, pre-deploy snapshot, migration on a copy, history); **health-gate failure → automatic rollback** (FAILED marker, P1 with `why`/`fix`); the guard + logged emergency override; the schedule (an MCX window refuses 20:00 for deploy and rollback); a pre-flight failure; a migration failure on the copy; `--skip-tests` needs a reason; `--build-only`; keep N; **the maintenance flag** (held across restart + health gate and through an automatic rollback, never for build-only / refused runs, someone else's flag untouched, held by rollback); **the stability window** (a release that crashes after the gate is rolled back); **a missing core DB** refused when a release runs; manual rollback (confirm, ROLLED_BACK, `--restore-db` with a safety snapshot; **a failed restore restarts the services and raises `rollback_failed`**), the guard on rollback |
| `tests/integration/ops.cli.test.ts` | the CLIs on a /tmp root: disk-check writes ONE P1 audit row with `why`/`fix`; `schedule.ts`; usage errors exit 2 before touching anything; `rollback.ts --list` (plus the parked backup / drill / decrypt CLIs) |
| `tests/sim/world.test.ts` (fixed) | `repoRoot` is compared with the real checkout path. It used to require a path containing "BasTrade", and release folders live under lower-case `/home/prince/bastrade/`, so every production pre-flight would have failed |

**Parked scope (kept running):** `tests/unit/ops.crypto.test.ts`, `ops.retention.test.ts`,
`ops.targets.test.ts`, `tests/integration/ops.backup.test.ts`, `tests/helpers/fakeBlob.ts`.

## 2. The commits (excluding the `feat/v2` merges)

| Commit | Subject |
|---|---|
| `e4e4741` | docs(lifecycle): stopServer does not wait for keep-alive requests (R2 review note) |
| `dfb35f4` | test(ops): market-hours guard, releases, retention, encryption, snapshots, backup targets (failing) |
| `98118df` | feat(ops): market-hours guard, release layout, retention tiers, backup encryption, snapshots, targets |
| `80edc13` | test(ops): encrypted nightly + on-change backups and the restore drill against a directory target (failing) |
| `10facdf` | feat(ops): encrypted backups (nightly tiers + debounced on-change), alert sink, restore drill |
| `00a6aa1` | test(ops): deploy source checks, health gate, release deployer with auto-rollback, manual rollback (failing) |
| `0838658` | feat(ops): release deployer (guard, origin-only source, pre-flight, pre-deploy snapshot, migrate on a copy, atomic flip, health gate, auto-rollback, prune) and rollback |
| `21a6b90` | test(ops): disk-free alarm and current-release integrity check |
| `4db0ade` | feat(ops): disk-free alarm (6 h re-alert, recovery) and release integrity check |
| `862efe0` | test(ops): backup / restore-drill / decrypt / disk-check / deploy CLIs against a /tmp root |
| `39f9148` | feat(ops): deploy, rollback, backup, restore-drill, decrypt and disk-check CLIs; real builder + pre-flight |
| `ae4674b` | feat(ops): full dry-run deploy under /tmp (real build, process services, health gate, forced-failure rollback) |
| `45da65d` | test(ops): deploy templates stay in step with the deployer, the drain bound and TradingView's IPs |
| `da304f3` | feat(deploy): hardened systemd units + ops timers, Caddy site (TradingView allowlist, body cap, retry window, headers, optional mTLS), journald cap, host and Azure lifecycle templates |
| `9420170` | test(ops): the web health check follows the dashboard's same-origin /login redirect (dry-run finding; failing) |
| `084e266` | fix(ops): web health check follows the dashboard's same-origin /login redirect; health failures name the failing service |
| `d5c5bcc` | test(ops): deploy --build-only, and the snapshot-db CLI for the first migration (failing) |
| `27b972f` | feat(ops): deploy --build-only; snapshot-db CLI (VACUUM INTO + integrity check) for manual steps |
| `8ea4d39` | test(sim): the owner file's repoRoot is the checkout it ran from, not a path containing 'BasTrade' (failed in release folders) |
| `3728ffb` | feat(ops): pre-flight extra env; dry run --skip-sim-e2e (logged) while the pre-existing sim e2e failure is open |
| `4416adb` | test(ops): a passphrase-protected backup private key decrypts with its passphrase only |
| `8ab95fb` | docs(runbooks): deploy (normal, emergency, rollback, Caddy, host), first migration (step-by-step with per-step rollback), backups (setup, retention, drill, real restore) |
| `1f7880a` | fix(ops): omit an empty prefix from the Blob list request |
| `56669c0` | fix(ops): the skip-tests refusal names the real flag (--tests-reason) |
| `11f5366` | docs(first-migration): appendix with the live units vs the templates (diff + exposure scores) |
| `0318a26` | test(ops): R4 contract — trader labels for every ops alert kind, why/fix in payloads, /health/ready 403 falls back to /health (failing) |
| `fa3ceb7` | feat(ops): R4 contract — typed ops alert kinds with trader labels, why/fix in every payload, /health/ready 403 falls back to /health and reports R4's reasons |
| `084fa6f` | revert(ops): drop the dry run's sim-e2e skip — feat/v2 23a91b2 fixed the baseline sim failure |
| `cab0fc3` | docs(first-migration): start from the 3 Dec v2 layout (core on the main checkout, web on .worktrees/prod via the 20-prod-v2 drop-in, auth DB in the old worktree, recorder on); retire the drop-in; R4 OnFailure/watchdog wiring and sudoers |
| `028f317` | test(ops): quiet windows, backup and drill times are config (deploy/ops-schedule.json + OPS_* env) for MCX; NSE default; backup 00:30 (failing) |
| `aa0b23e` | test(ops): the deployer, rollback, nightly backup and a schedule CLI follow the ops schedule (MCX evening window) (failing) |
| `eda122d` | feat(ops): the ops schedule (deploy/ops-schedule.json + OPS_* env) drives the deploy/rollback guard, the nightly-backup skip and the timer times; NSE 08:40–15:40 default, MCX-ready; backup 00:30 + 08:15, drill 1st 07:30; schedule.ts prints it and renders timer drop-ins |
| `3c30889` | docs(runbooks): quiet windows are config (ops-schedule.json / OPS_*), the MCX extension (~08:40–23:59) and its open decision; backup 00:30 + 08:15, drill 07:30 |
| `85ada9a` | docs(r5): the full R5 report — results, test table, commits, every file, the first-migration summary from the 3 Dec layout, what Prince must create (with commands), open points |
| `911f482` | test(ops): the maintenance flag shared/MAINTENANCE (agreed with R4) is held by deploy and rollback across restarts and health gates, never steals or deletes someone else's (failing) |
| `1068431` | feat(ops): the maintenance flag (shared/MAINTENANCE, BASTRADE_MAINTENANCE_FILE) held by deploy and rollback across stops, restarts and health gates; released in finally, on exit and on SIGINT/SIGTERM; never touches someone else's flag |
| `0206c72` | test(ops): reduced scope — path-only units, parked material marked and unreferenced, labels only for active kinds, schedule = quiet windows only (failing) |
| `150977f` | chore(ops): reduced scope (Prince) — park backups/restore drill, hardened units, Caddy, journald/host and Azure templates under deploy/parked + PARKED headers; path-only units; schedule = quiet windows only; labels only for active kinds; runbooks without parked material, first migration with the maintenance flag |
| `526ddb0` | docs(r5): the report for the reduced scope — results, test table, commits, files (active vs parked), the first-migration summary, what Prince must create, open points |
| `6f04cab` | test(ops): review-r5 — Caddy route order in the adapted JSON, flag key=value + SIGHUP, snapshot refuses stray -wal/-shm, stability window, missing core DB refused, failed --restore-db restarts services + alerts (failing) |
| `53cfc78` | fix(ops): review-r5 — Caddy blocks in route{} (TradingView before the 403); flag as key=value with pid/started + SIGHUP release; snapshot refuses stray -wal/-shm; 30 s stability window (same pid/restarts, still healthy); refuse a deploy on a missing core DB; a failed --restore-db restarts the services and raises rollback_failed |
| `a7b0dfe` | docs(runbooks): review-r5 — tmux; flag key=value format and R4's stale-pid / 30-min rules; a 502 during a restart may LOSE an alert; stability window; MED-6 refusal; failed --restore-db restarts; first migration moves (renames) the originals to *.pre-r5, rollbacks rename back and clear -wal/-shm; the full rollback disables the watchdog first |
| `4da70e0` | docs(r5): report for review-r5 round 2 — findings → fix → test, results at a7b0dfe |
| `03a5ed0` | test(ops): review-r5 LOWs — an interrupted deploy is finished or rolled back next time, --restore-from and the auto-rollback default, DB mode 600, pruning never touches shared/, schedule fallback, one source for the flag path (failing) |
| `234728f` | fix(ops): review-r5 LOWs — an interrupted deploy/rollback (logs/inflight.json) is finished or rolled back by the next run or deploy.ts --recover; --restore-from and the auto-rollback default snapshot; restored DB mode 600; ONE flag-path source (shared/.env); a broken schedule falls back to the NSE default with a warning |
| `019c99d` | docs: review-r5 LOWs — interrupted-deploy recovery, --restore-from and the auto-rollback default, one flag-path source, the schedule fallback, Restart=always with no start limit by design; first migration: env prepared in step 3, path/secret checks (grep -c), ${REL:?}, ls -la inventory, DBs mode 600, watchdog disabled in step 7's and the full rollback; parked README: fix-before-reviving notes |
| `105d701` | docs(r5): report for review-r5 round 3 — LOWs → fix → test, the start-limit decision, results at 019c99d |
| `e1cdc28` | docs: R4 confirmed the stale-flag rules — dead pid ignored (same host), P1 maintenance_stale after 30 min (re-paged every 10 min), manual flags age-only |
| `e196ad6` | test(ops): R4×R5 contract after merging feat/v2 — R4's watchdog parses R5's MAINTENANCE flag (pid, host, started, reason), ignores a dead writer, pages when overdue; one path source (shared/.env, no --maintenance-file) |
| `416a0ac` | test(ops): snapshot fixture commits its 100 rows in one transaction (fast under a loaded shared disk; still in the WAL) |
| `57f5dcc` | test(ops): the health gate's liveness probe fails at once when a process exited; a failed step names the failing tests; the deploy rig's deadline is generous for a loaded VM (failing) |
| `d07dfd8` | fix(ops): the health gate takes a liveness probe (a crashed child process fails at once; the dry run uses it); a failed build/pre-flight step reports the (fail)/error/Expected lines from anywhere in its output |
| `15fcfd1` | fix(ops): the liveness probe names the service whose process exited (the dashboard, not 'core', in the broken-dashboard dry run) |
| (this commit) | docs(r5): report after merging feat/v2 (R4) |

## 3. Files

**Active tools (`scripts/ops/`):**

| File | What it is |
|---|---|
| `deploy.ts` | deploy a pushed tag/commit as a release folder: guard, pre-flight, DB snapshot, migration on a copy, the maintenance flag, switch, health gate, auto-rollback. Flags: `--emergency --reason`, `--skip-tests --tests-reason`, `--with-sims`, `--with-web-tests`, `--build-only`, `--keep` |
| `rollback.ts` | `--list`; roll back to the previous healthy release or `--to`; `--restore-db` (typed confirmation); guard + `--emergency`; the maintenance flag |
| `schedule.ts` | print the effective quiet windows and whether a deploy would be refused now |
| `disk-check.ts` | disk-free + release-integrity checks (P1 `disk_low`, `release_damaged`) |
| `snapshot-db.ts` | a `VACUUM INTO` copy + integrity check (the first migration's manual steps) |
| `dry-run-deploy.ts` | the full dry run under /tmp |

**Active libraries (`scripts/ops/lib/`):**

| File | What it is |
|---|---|
| `deployer.ts` | the deploy and rollback orchestration |
| `releases.ts` | layout, names, flip, markers, rollback selection, pruning, read-only |
| `marketGuard.ts` | the quiet-window guard over the core's NSE calendar |
| `schedule.ts` | the quiet windows from `deploy/ops-schedule.json` + `OPS_QUIET_WINDOWS` |
| `maintenance.ts` | the maintenance flag |
| `build.ts` | the real builder + pre-flight |
| `git.ts` | the origin-only source + export |
| `health.ts` | the health gate |
| `services.ts` | systemd / child-process controllers + START |
| `dbstep.ts` | the pre-deploy snapshot, the migration on a copy, the DB swap |
| `snapshot.ts` | `VACUUM INTO`, integrity, counts |
| `diskCheck.ts` | the disk and release-integrity checks |
| `alert.ts` | typed ops alert kinds (active + parked); audit-row + stderr sink |
| `cli.ts` | CLI plumbing |

**Active templates and docs:**
- `deploy/systemd/bastrade.service`, `deploy/systemd/bastrade-web.service`: today's units with the
  release-layout paths only.
- `deploy/systemd/bastrade-disk-check.{service,timer}`.
- `deploy/ops-schedule.json` (the quiet windows) and `deploy/ops.env.example` (`OPS_QUIET_WINDOWS`,
  `BASTRADE_MAINTENANCE_FILE`, `DISK_MIN_FREE_GB`).
- `docs/runbooks/deploy.md`, `docs/runbooks/first-migration.md`, this report, and a pointer section in
  `docs/deploy/README.md`.

**Parked (marked PARKED at the top of each file):**
- `scripts/ops/backup.ts`, `restore-drill.ts`, `decrypt.ts`;
- `scripts/ops/lib/{backup,backupConfig,restoreDrill,crypto,retention,targets,tradingview}.ts`;
- `deploy/parked/` — `README.md`, `systemd/bastrade.service.hardened`,
  `systemd/bastrade-web.service.hardened`, `systemd/bastrade-backup*`,
  `systemd/bastrade-restore-drill.*`, `caddy/bastrade.caddy`, `journald/50-bastrade.conf`,
  `host/*`, `azure/lifecycle-policy.json`, `ops.env.backup.example`;
- `docs/runbooks/backups.md`.

**Edits outside R5's area (minimal):**
- `src/server/lifecycle.ts`: the comment at line 23 (`stopServer` does not wait for keep-alive requests).
- `web/app/lib/trader-labels.ts`: labels for the 4 active ops alert kinds (`disk_low`,
  `release_damaged`, `deploy_failed`, `rollback_failed`), in a block of their own (R4's request).
- `tests/sim/world.test.ts`: the path fix.

## 4. How it works (active scope)

- **Release folders.** `/home/prince/bastrade/releases/<UTC stamp>-<sha12>/` holds the commit's tree
  (`git archive`, never a working copy), its own `node_modules` (core via
  `bun install --frozen-lockfile --backend copyfile`; web via `npm ci` run by the pinned node, then a
  better-sqlite3 load check), the web build, and `runtime/bun` + `runtime/node` (copies of the pinned
  binaries). It also has `RELEASE.json`: sha, ref, runtimes and node ABI, lockfile hashes, pre-flight,
  start commands.
- **Shared state** in `/home/prince/bastrade/shared/` is symlinked in: `.env`, `data/` (the core DB,
  scrip cache, recordings), `web/.env`, `web/data/` (the auth DB).
- **Immutable releases.** A release is made read-only, so an accidental `rm -rf node_modules` by
  `prince` fails. The disk check raises P1 `release_damaged` within 10 min if `current` loses
  anything it needs. About 586 MB per release; 5 are kept.
- **The deploy sequence:**
  1. the lock and the guard;
  2. the origin-only source;
  3. the build;
  4. pre-flight in the release, with no shared state linked yet;
  5. the shared links, the manifest, read-only;
  6. the guard again;
  7. a `VACUUM INTO` snapshot of both DBs, then the NEW code migrates a COPY;
  8. **the maintenance flag on**;
  9. the `current` flip and restart (core, then web);
  10. the health gate, then a **30 s stability window** (still healthy, same pid and restart count);
  11. on failure: FAILED, P1, flip back, restart, re-check;
  12. **the flag off** (finally / exit / SIGINT / SIGTERM / SIGHUP);
  13. prune.
  Before building, a deploy is refused if a release runs and the core DB file is missing (a `DB_PATH`
  typo would start on an empty DB). Before anything else, an interrupted earlier deploy / rollback
  (`logs/inflight.json`) is finished or rolled back.
- **The quiet windows** come from `deploy/ops-schedule.json`, overridden by `OPS_QUIET_WINDOWS` in
  `shared/ops.env`.
  - The default is NSE 08:40–15:40 on NSE trading days (the core's calendar + `NSE_HOLIDAYS`); weekend
    special sessions are blocked open − 35 min to close + 10 min.
  - **MCX** will extend this to about **08:40–23:59 on weekdays**
    (`OPS_QUIET_WINDOWS=nse-trading@08:40-15:40,weekdays@08:40-24:00`), leaving deploys 00:00–08:40.
    The MCX audit's narrower "allow in MCX hours when MCX is flat" is Prince's call and is not built.
- **The health gate:** the core must be ready (R4's loopback `/health/ready`: 200 iff ready, 503 gives
  reasons; before R4, or on a 403 / 404, `/health` with `service:"bastrade"` and `ready:true`). The
  dashboard must serve `/login` as 200 HTML (its same-origin 307 is followed).
- **Rollback** goes to the newest healthy release older than current (or `--to`), after a typed
  confirmation. `--restore-db` stops the core, takes a safety snapshot, removes the stale `-wal`/`-shm`
  and swaps in the pre-deploy snapshot. If anything fails after the stop, both services restart on
  the release that was running and P1 `rollback_failed` fires.
- **Alerts** reach the phone through R4's Notifier: `deploy_failed`, `rollback_failed`, `disk_low` and
  `release_damaged` are `alert:P1` audit rows with `why` + `fix`, and they have trader labels.

## 5. The first-migration runbook (summary)

`docs/runbooks/first-migration.md` is **not executed**; the lead runs it with Prince. It starts from
the production layout of **3 Dec 2026** (tag `prod-v2-20261203` = 23a91b2):

- **Core:** the dev checkout `/home/prince/BasTrade` (main @ 23a91b2), `bun run start`, `.env` there
  (`RECORDER_ENABLED=1`), `data/bastrade.db` in WAL mode, recordings in `data/recordings/`.
- **Dashboard:** the detached worktree `/home/prince/BasTrade/.worktrees/prod/web`, built in place.
  Its `AUTH_DB_PATH` → the OLD `.worktrees/tanstack-control-plane/web/data/auth.db`.
- **Units:** `bastrade.service` (unchanged since June); `bastrade-web.service` + the drop-in
  `bastrade-web.service.d/20-prod-v2.conf` (WorkingDirectory + EnvironmentFile).
- **Manual copies:** `/home/prince/bastrade-backups/` — untouched.

**Units change only their paths:** `WorkingDirectory`, `EnvironmentFile` and the binary in
`ExecStart` (`runtime/bun src/index.ts`, `runtime/node server.mjs`). No hardening. Each step has
exact commands and its own rollback; nothing is deleted.

| # | Step | Impact |
|---|---|---|
| 0 | Tag and push the merged `feat/v2` (it must contain R5; `prod-v2-20261203` does not) | none |
| 1 | Create `/home/prince/bastrade/{releases,logs,shared/…}` | none |
| 2 | A clean deploy-source worktree `$R/src`; `deploy.ts --build-only` (builds, tests, finalizes; no switch) | none |
| 3 | Snapshot both DBs (`snapshot-db.ts`, read-only); copy the units and the drop-in to `shared/backups/pre-migration/` | none |
| 4 | **Write `shared/MAINTENANCE`**, then stop `bastrade-web` and `bastrade` | **downtime starts** |
| 5 | Move the state: both `.env`s, both DBs (`VACUUM INTO`), the scrip cache, `mv` the recordings (same disk); then **rename the originals** (`bastrade.db{,-wal,-shm}`, `auth.db{,-wal,-shm}`, both old `.env`) to `*.pre-r5` — moved, not copied; absolute paths in `shared/.env`; `AUTH_DB_PATH` → `shared/web-data/auth.db`. Its rollback renames them back and clears `-wal`/`-shm` | |
| 6 | Install the core unit (paths only; `diff` shows exactly that); `current` → the release; start; `/health`, the cwd; R4's alerting drop-ins + watchdog if R4 has merged | |
| 7 | **Rename `20-prod-v2.conf` to `.disabled-r5`** (left in place it would keep the dashboard on the old worktree); install the web unit; `systemctl cat`; start; login 200; **remove `MAINTENANCE`**; enable R4's watchdog timer | **downtime ends** (~10 min) |
| 8 | Prove one deploy + one rollback on the new layout (both hold and release the flag) | brief restarts |
| 9 | The disk-free alert timer | none |
| 10 | Optional sudoers for deploy, rollback and R4's watchdog | |

Also in the runbook:
- **Run everything in tmux.**
- **Full rollback** to the 3 Dec layout: R4's watchdog timer is disabled FIRST, the flag is raised
  around it, and the `*.pre-r5` originals are renamed back. It has notes on data written since the
  migration (both layouts run the same v2 schema).
- **"After a week":** remove the old worktrees and the disabled drop-in.
- **Appendix:** a diff of the live units (web with its drop-in in effect) vs the templates. Only the
  paths change.

## 6. What Prince must create

**For the active scope: nothing is required.**

**Optional:**
- `/home/prince/bastrade/shared/ops.env` (mode 600, from `deploy/ops.env.example`), only to change a
  default:
  ```
  #OPS_QUIET_WINDOWS=nse-trading@08:40-15:40,weekdays@08:40-24:00   # MCX, when it comes
  #DISK_MIN_FREE_GB=50
  ```
- The sudoers rule from first-migration step 10, so deploys and R4's watchdog need no password:
  ```
  prince ALL=(root) NOPASSWD: /usr/bin/systemctl restart bastrade, /usr/bin/systemctl restart bastrade.service, /usr/bin/systemctl restart bastrade-web, /usr/bin/systemctl stop bastrade, /usr/bin/systemctl stop bastrade-web
  ```

**Backups are parked** (Azure backs up the VM disk). If they are ever un-parked, the exact setup is in
`docs/runbooks/backups.md` §2 and §6 (PARKED): the RSA-4096 key pair on Prince's machine (or an age
key, which needs `age` installed on the VM), and the storage account in another region with
versioning and soft delete. It also covers the container, the lifecycle policy, and a revocable
`rcwl` SAS from a stored access policy.

## 7. Open points for Prince and the lead

1. **MCX deploy rule:** widen the windows to about 08:40–23:59 (one env line), or build the audit's
   "allow in MCX hours when MCX is flat" check. Not built; Prince decides.
2. **After 7 Dec 2026** F&O trades until 15:45. The NSE default window still ends at 15:40, as
   decided. `OPS_QUIET_WINDOWS=nse-trading@08:40-15:50` if Prince wants margin.
3. **Start limits — decided** (the lead): `Restart=always` with no start limit. `OnFailure` does not fire for crash loops by design; R4 pages them.
4. **No retry on `/webhook` in Caddy** (that template is parked). An alert during a deploy restart
   (~1–3 s) gets a 502 and **may be lost**: TradingView's retries are not reliably documented. Deploys
   run only outside the quiet windows.
5. **The stale-flag rules: settled.** R4 confirmed and implemented them: it ignores a flag whose pid is
   dead (same host only), and pages P1 `maintenance_stale` after 30 min, re-paging every 10 min.
