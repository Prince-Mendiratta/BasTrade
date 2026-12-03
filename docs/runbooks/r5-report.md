# R5 report — operations: safe deploys, encrypted backups, hardening

**Branch:** `feat/v2-r5` (worktree `.worktrees/v2-r5`). It started from `feat/v2` 86da032; `feat/v2`
was merged in at 23a91b2 and again at **806c47a**. Not pushed.

**Status:** all done-when checks pass. Nothing was installed or run on the live system.

**Prince's decisions applied:**
- stay on the shared VM;
- encrypted nightly backups to Azure Blob, with Prince holding the key;
- no deploys 08:40–15:40 IST on trading days. That is now the default of a **configurable** schedule,
  ready for MCX.

## 1. Results

| Check | Result |
|---|---|
| `bun test` from the root (final, at 3c30889 = 806c47a + R5) | **2521 pass, 1 skip, 0 fail** (2522 tests, 214 files) |
| `bun test` ×2 earlier (at cab0fc3, after merging 23a91b2) | 2508 pass, 1 skip, 0 fail — both runs |
| Typecheck (`tsc --noEmit`) | clean |
| The R5 tests alone (`tests/unit/ops.*`, `tests/integration/ops.*`) | 148 pass, 1 skip (the age round-trip: `age` is not installed), 0 fail — 149 tests, 15 files |
| Full dry-run deploy under /tmp (`bun scripts/ops/dry-run-deploy.ts`, final run) | **PASS**, 264 s (§1.2) |

### 1.1 The R5 test table

| File | Covers |
|---|---|
| `tests/unit/ops.marketGuard.test.ts` | the guard: the 08:40 / 15:40 edges, IST vs UTC dates, weekends, NSE holidays (built-in + `NSE_HOLIDAYS`), the provisional 2027 Republic Day, muhurat and budget special sessions, past-coverage fail-safe, the `--emergency` + `--reason` decision |
| `tests/unit/ops.schedule.test.ts` | the ops schedule: the file = the default (NSE); an MCX window from the file or `OPS_QUIET_WINDOWS` (20:00 blocked on weekdays incl. an NSE holiday, open on Saturday); `daily` windows; `OPS_BACKUP_TIMES` / `OPS_RESTORE_DRILL`; bad config is refused; timer drop-in rendering; the timer templates = the default times |
| `tests/unit/ops.releases.test.ts` | release names; listing; the atomic relative-symlink flip; refusing incomplete releases; **rollback selection** (skips FAILED / ROLLED_BACK / incomplete, never "undoes", `--to`, `--allow-failed`); pruning (keep N + protected, never < 2) |
| `tests/unit/ops.retention.test.ts` | file names, ISO weeks in IST, tier assignment (daily / weekly / monthly / onchange), **retention pruning** (a 400-day simulation leaves 14 daily, 8 weekly, 6–7 monthly; the newest of a tier is never pruned), the on-change debounce (stable 60 s, max wait 10 min, revert) |
| `tests/unit/ops.crypto.test.ts` | the **encryption round trip** (RSA-OAEP-256 + AES-256-GCM); the header is readable without a key; random key + IV; tamper detection (ciphertext, header); wrong key; weak (< 3072-bit) or private key refused; passphrase-protected key; age selection (round trip only where age exists) |
| `tests/unit/ops.snapshot.test.ts` | `VACUUM INTO` captures committed WAL rows into one file; it neither blocks nor is blocked by an open write transaction; never overwrites; corruption detected |
| `tests/unit/ops.snapshotCli.test.ts` | `snapshot-db.ts` |
| `tests/unit/ops.targets.test.ts` | the directory target; the Blob REST target against a local fake Blob server (no overwrite, list, get, delete, SAS never in errors, https-only, SAS-only connection strings); the az CLI target with a recorded runner (SAS in env, never argv; `--overwrite false`; redaction) |
| `tests/unit/ops.health.test.ts` | the health gate: `/health/ready` (R4: 200 iff ready, 503 reasons), 403/404 → `/health` fallback, listen-first waits, non-BasTrade `/health`, deadline, the dashboard's same-origin 307 → `/login?redirect=%2F` (found by the dry run), off-site redirects and loops, instance check |
| `tests/unit/ops.diskCheck.test.ts` | the disk-free alarm (6 h re-alert, recovery, unreadable = low) and the release integrity check (deleted `node_modules`, dangling shared links) |
| `tests/unit/ops.templates.test.ts` | the systemd units start a release exactly as the deployer does; hardening; TimeoutStopSec ≥ drain + 5 s; core outranks web; ops units exist; timers; Caddy: exactly TradingView's 4 IPs, POST only, 16 KB, 403 otherwise, only `/health` + `/health/live` public, headers, citations, `caddy adapt` passes (incl. the optional mTLS host); journald; the Azure lifecycle = the retention tiers; **every ops alert kind has a trader label** |
| `tests/integration/ops.backup.test.ts` | nightly backups end to end on a directory target (both DBs, tiers, decrypt with the private key, ledger); the quiet-window skip and its override; schedule-driven skip (MCX evening); pruning; integrity / missing-DB / upload failures raise P1 `backup_failed` with `why`/`fix`; on-change backups; the **restore drill** (full + structural; wrong key, stale backup, empty target; refuses a live data dir) |
| `tests/integration/ops.gitSource.test.ts` | deploy source: pushed commit / tag OK; unpushed commit, local-only tag, moved tag, tracked changes refused; untracked only warns; `git archive` export |
| `tests/integration/ops.deploy.test.ts` | the deployer with real child processes started from `current`: happy path (shared links, read-only release, manifest, pre-deploy snapshot, migration on a copy, history); **health-gate failure → automatic rollback** (FAILED marker, P1 with `why`/`fix`); the guard + logged emergency override; the schedule (MCX window refuses 20:00); pre-flight failure; migration failure on the copy; `--skip-tests` needs a reason; `--build-only`; keep N; manual rollback (confirm, ROLLED_BACK, `--restore-db` with a safety snapshot), the guard on rollback |
| `tests/integration/ops.cli.test.ts` | the CLIs as the timers run them on a /tmp root: backup → restore drill (full via `--key` and `--key-stdin`, structural) → decrypt; on-change; disk-check writes ONE P1 audit row with `why`/`fix`; `schedule.ts` prints and renders; usage errors exit 2 before touching anything |
| `tests/sim/world.test.ts` (fixed) | `repoRoot` is compared with the real checkout path, not a string containing "BasTrade". Release folders are under lower-case `/home/prince/bastrade/`, so every production pre-flight would have failed |

### 1.2 The dry run (final, at eda122d)

`bun scripts/ops/dry-run-deploy.ts` uses the real deployer, the real build and the real pre-flight.
The services are child processes started from `current` on OS-picked ports; nothing uses systemctl,
the real paths or Azure.

1. A throwaway git origin in /tmp gets the current commit as tag `dryrun-good`, plus a broken commit
   (the dashboard exits at start) as `dryrun-broken`.
2. **Deploy 1: `DEPLOYED` in 157 s.**
   - Build: bun install 0.1 s · npm ci 9–10 s · better-sqlite3 check · web build 3–5 s.
   - Pre-flight: `bun test` 134 s (sim e2e included) + typecheck 6 s.
   - Pre-deploy snapshot, then the migration on a copy (66 ms, 14 tables).
   - Switch, restart, health gate passed in 1.1 s (core ready; dashboard login page served).
   - Both processes' cwd = `releases/<name>` and `releases/<name>/web`.
3. **Deploy 2 (broken dashboard): `ROLLED_BACK` in 106 s.**
   - The health gate failed (`web: unreachable`) at its deadline.
   - The release was marked FAILED, P1 `deploy_failed` was raised, `current` flipped back, both
     services restarted, and health passed again on release 1.
4. A release is ≈ 586 MB: it holds both `node_modules` plus the bun and node copies (≈ 230 MB). Keeping
   5 releases ≈ 3 GB of the 235 GB free.

The first dry run (at ae4674b) caught a real bug: the dashboard answers `/login` with `307 →
/login?redirect=%2F`. Fixed in 084e266, with a test.

## 2. The commits (33, excluding the two `feat/v2` merges)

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

## 3. Every file produced

**Tools (`scripts/ops/`):**

| File | What it is |
|---|---|
| `deploy.ts` | deploy a pushed tag/commit as a release folder; guard, pre-flight, DB snapshot, migration on a copy, switch, health gate, auto-rollback; `--emergency --reason`, `--skip-tests --tests-reason`, `--with-sims`, `--with-web-tests`, `--build-only`, `--keep` |
| `rollback.ts` | `--list`; roll back to the previous healthy release or `--to`; `--restore-db` (typed confirmation); guard + `--emergency` |
| `backup.ts` | nightly / on-change encrypted backups of both DBs (`--allow-market-hours`, `--on-change`, `--labels`, `--target`) |
| `restore-drill.ts` | the drill: structural on the server, full with `--key` / `--key-stdin` |
| `decrypt.ts` | decrypt one backup on Prince's machine |
| `snapshot-db.ts` | a `VACUUM INTO` copy + integrity check (manual steps) |
| `disk-check.ts` | disk-free + release-integrity checks (P1 `disk_low`, `release_damaged`) |
| `schedule.ts` | print the effective ops schedule; `--render-timers` writes timer drop-ins |
| `dry-run-deploy.ts` | the full dry run under /tmp |

**Libraries (`scripts/ops/lib/`):**

| File | What it is |
|---|---|
| `schedule.ts` | the ops schedule |
| `marketGuard.ts` | the quiet-window guard over the core's NSE calendar |
| `releases.ts` | layout, names, flip, markers, rollback selection, pruning, read-only |
| `deployer.ts` | the deploy and rollback orchestration |
| `build.ts` | the real builder + pre-flight |
| `git.ts` | the origin-only source + export |
| `health.ts` | the health gate |
| `services.ts` | systemd / child-process controllers + START |
| `dbstep.ts` | the pre-deploy snapshot, the migration on a copy, the DB swap |
| `snapshot.ts` | `VACUUM INTO`, integrity, counts |
| `crypto.ts` | the envelope + age backends |
| `retention.ts` | tiers, ages, debounce |
| `targets.ts` | Blob REST + SAS, az CLI, directory |
| `backup.ts` | the backup + on-change jobs |
| `backupConfig.ts` | `ops.env` parsing |
| `restoreDrill.ts` | the drill |
| `diskCheck.ts` | the disk and release-integrity checks |
| `alert.ts` | typed ops alert kinds; audit-row + stderr sink |
| `cli.ts` | CLI plumbing |
| `tradingview.ts` | TradingView's IPs and certificate, cited |

**Templates (`deploy/`, never installed by any script):**
- `systemd/bastrade.service`, `bastrade-web.service`
- `systemd/bastrade-backup.{service,timer}`, `bastrade-backup-onchange.{service,timer}`,
  `bastrade-restore-drill.{service,timer}`, `bastrade-disk-check.{service,timer}`
- `caddy/bastrade.caddy`
- `journald/50-bastrade.conf`
- `host/apt-daily-upgrade.timer.override.conf`, `host/needrestart-bastrade.conf`,
  `host/caddy-restart.conf` (a reference copy; R0 already installed one)
- `azure/lifecycle-policy.json`
- `ops-schedule.json`
- `ops.env.example`

**Docs:**
- `docs/runbooks/deploy.md`
- `docs/runbooks/first-migration.md`
- `docs/runbooks/backups.md`
- this report
- a pointer section in `docs/deploy/README.md`

**Tests:**
- `tests/unit/ops.*.test.ts` (11 files)
- `tests/integration/ops.*.test.ts` (4 files)
- `tests/helpers/fakeBlob.ts` (an in-memory Blob stand-in)
- `tests/helpers/fakeRelease.ts`
- `tests/sim/world.test.ts` (the path fix)

**Edits outside R5's area (minimal):**
- `src/server/lifecycle.ts`: the comment at line 23 (`stopServer` does not wait for keep-alive requests).
- `web/app/lib/trader-labels.ts`: labels for the 6 ops alert kinds, in a block of their own (R4's request).

## 4. What it does, briefly

- **Release folders.** `/home/prince/bastrade/releases/<UTC stamp>-<sha12>/` holds the commit's tree
  (`git archive`, so never a working copy), its own `node_modules`, the web build, and `runtime/bun` +
  `runtime/node` (copies of the pinned binaries). It also has `RELEASE.json`: sha, ref, runtimes and
  node ABI, lockfile hashes, pre-flight results, start commands.
- **Shared state** lives in `/home/prince/bastrade/shared/` and is symlinked in: `.env`, `data/` (the
  core DB, scrip cache, recordings), `web/.env`, `web/data/` (the auth DB).
- **Immutable releases.** A release is made read-only, so an accidental `rm -rf node_modules` by
  `prince` fails. The disk-check timer raises P1 `release_damaged` within 10 min if `current` loses
  anything it needs. `current` flips atomically (rename of a relative symlink).
- **Quiet windows: config, not code.** They come from `deploy/ops-schedule.json`, overridden by
  `OPS_QUIET_WINDOWS` / `OPS_BACKUP_TIMES` / `OPS_RESTORE_DRILL` in `shared/ops.env`.
  - The default is NSE: 08:40–15:40 on NSE trading days, using the core's calendar + `NSE_HOLIDAYS`;
    weekend special sessions are blocked open − 35 min to close + 10 min.
  - With MCX it becomes about **08:40–23:59 on weekdays**
    (`OPS_QUIET_WINDOWS=nse-trading@08:40-15:40,weekdays@08:40-24:00`), leaving deploys only
    00:00–08:40.
  - The MCX audit's narrower "allow when MCX is flat" rule is Prince's call and is **not** built.
  - The windows gate deploys, rollbacks and the nightly backup's skip.
  - The override is `--emergency --reason`, logged.
- **Health gate.** The core must be ready: R4's loopback `/health/ready` is 200 iff ready (503 reports
  its reasons); before R4, or on a 403/404, `/health` must show `service:"bastrade"` and
  `ready:true`. The dashboard must serve `/login` as 200 HTML, following its same-origin 307.
- **Hardened units.** `Restart=on-failure` with 10 starts per 5 min; 30 s stop with `KillMode=mixed`
  (covers the 20 s drain); the core gets `OOMScoreAdjust=-800`, `CPUWeight=1000`, `MemoryMax=1G`.
  Sandbox: `ProtectSystem=strict` with `shared/` as the only writable path, `ProtectHome=read-only`,
  `PrivateTmp`, `NoNewPrivileges`, no capabilities, and a syscall filter that answers EPERM rather
  than killing. `systemd-analyze security --offline`: live 9.0 UNSAFE → 1.6 OK. Both units pass
  `systemd-analyze verify`. R4's `r4-alerting.conf` drop-ins provide `OnFailure`.
- **Caddy.** `POST /webhook` is allowed only from TradingView's 4 published IPv4s
  ([source](https://www.tradingview.com/support/solutions/43000529348-about-webhooks/)); everything
  else on `/webhook` gets 403. Body ≤ 16 KB; dial 500 ms; response headers 2.5 s; a 2 s retry window
  holds alerts across a core restart (`buffer_requests` on 2.6). Only `/health` and `/health/live` are
  public. Security headers are set. A TradingView client-certificate check on a dedicated host is a
  documented, commented-out option.
- **Backups.**
  - **How:** both DBs → `VACUUM INTO` (a read transaction; never a write lock) → `integrity_check` →
    gzip → encryption to Prince's PUBLIC key → `shared/backups/store/` + Azure Blob as
    `<tier>/<label>/<file>`. Uploads never overwrite, and every upload is recorded in a ledger.
  - **Encryption:** RSA-OAEP-256 wraps a per-file AES-256-GCM key; the header is authenticated. `age`
    is used instead if it is installed and configured; it is not installed today.
  - **Upload:** the Blob REST API + SAS. The VM's `az` is broken (old azure-cli on Python 3.11); an az
    target is implemented too.
  - **When:** **00:30** (after every session, MCX included) and **08:15** IST; plus debounced
    on-change backups (the config fingerprint is checked every 2 min).
  - **Retention:** daily 14 d, weekly 8 w, monthly 6 m. On Azure this is a lifecycle rule, so the
    server's SAS has no delete right.
  - **Restore drill:** monthly, the 1st at 07:30 IST. Structural on the server (no key there); full
    with Prince's key streamed over SSH. It never touches live data.
- **Alerts reach the phone.** `backup_failed`, `restore_drill_failed`, `disk_low`, `release_damaged`,
  `deploy_failed` and `rollback_failed` are `alert:P1` audit rows (R4's Notifier tails them), carry
  `why` + `fix`, and have trader labels.
- **journald cap.** `SystemMaxUse=2G`, `SystemKeepFree=20G`. ⚠ This is system-wide: it trims every
  project's logs on the VM; the journal holds about 3.4 GB today.

## 5. The first-migration runbook (summary)

`docs/runbooks/first-migration.md` is **not executed**; the lead runs it with Prince. It starts from
the production layout of **3 Dec 2026** (v2 deployed by hand, tag `prod-v2-20261203` = 23a91b2):

- **Core:** the dev checkout `/home/prince/BasTrade` (main @ 23a91b2), `bun run start`, `.env` there
  (`RECORDER_ENABLED=1`), `data/bastrade.db` in WAL mode, recordings in `data/recordings/`.
- **Dashboard:** the detached worktree `/home/prince/BasTrade/.worktrees/prod/web`, built in place.
  Its `.env` has `AUTH_DB_PATH` → the OLD worktree's
  `.worktrees/tanstack-control-plane/web/data/auth.db`.
- **Units:** `bastrade.service` (unchanged since June); `bastrade-web.service` + the drop-in
  `bastrade-web.service.d/20-prod-v2.conf` (WorkingDirectory + EnvironmentFile).
- **Manual backups:** `/home/prince/bastrade-backups/` — left untouched.

Steps (each has exact commands and its own rollback; nothing is deleted):

| # | Step | Impact |
|---|---|---|
| 0 | Tag and push the merged `feat/v2` (it must contain R5; `prod-v2-20261203` does not) | none |
| 1 | Create `/home/prince/bastrade/{releases,logs,shared/…}` | none |
| 2 | Add a clean deploy-source worktree `$R/src`; `deploy.ts --build-only` (builds, tests, finalizes; no switch) | none |
| 3 | Snapshot both DBs (`snapshot-db.ts`, read-only); copy the units, the drop-in and the Caddyfile to `shared/backups/pre-migration/` | none |
| 4 | Stop `bastrade-web` and `bastrade` | **downtime starts** |
| 5 | Move the state: both `.env`s, both DBs (`VACUUM INTO`), the scrip cache, `mv` the recordings (same disk); absolute paths in `shared/.env`; `AUTH_DB_PATH` → `shared/web-data/auth.db` | |
| 6 | Install the new core unit; `current` → the release; start; check `/health`, the cwd, no EPERM (with a fallback if the syscall filter blocks bun); R4's alerting drop-in + watchdog | |
| 7 | **Rename `20-prod-v2.conf` to `.disabled-r5`** (left in place it would keep the dashboard on the old worktree); install the new web unit; verify with `systemctl cat`; start; login 200 | **downtime ends** (~10 min) |
| 8 | Prove one deploy + one rollback on the new layout (optional) | brief restarts |
| 9 | Caddy: install `/etc/caddy/bastrade.caddy`, replace the inline block with one `import`, validate, reload; test 403 from the VM and a TradingView test alert | |
| 10 | Backups: `ops.env`, the first backup + drill by hand, then the timers (render the drop-ins if the schedule changed) | none |
| 11 | Host: journald cap (system-wide), apt timer to weekends, needrestart exclusions | system-wide |
| 12 | Optional sudoers for deploy, rollback and R4's watchdog | |

Also in the runbook:
- **Full rollback** back to the 3 Dec layout (units, drop-in, Caddyfile, recordings), with notes on
  data written since the migration (both layouts run the same v2 schema).
- **"After a week":** remove the old worktrees and the disabled drop-in; retire the manual backups.
- **Appendix:** a diff of the live units (web with its drop-in in effect) vs the templates.

## 6. What Prince must create

### 6.1 The backup key pair — on Prince's OWN machine; the private key never goes to the VM

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -aes-256-cbc -out bastrade-backup.key   # asks for a passphrase
openssl pkey -in bastrade-backup.key -pubout -out bastrade-backup.pub
openssl pkey -pubin -in bastrade-backup.pub -noout -text | head -1      # "Public-Key: (4096 bit)"
scp bastrade-backup.pub prince@<vm>:/home/prince/bastrade/shared/keys/backup-recipient.pub
```

- Keep `bastrade-backup.key` + its passphrase in **two** places: the password manager and an offline
  copy. Without them the backups cannot be read by anyone.
- **The age alternative:** `age-keygen -o bastrade-backup.agekey` gives an `age1…` recipient. It
  needs `age` installed on the VM (`sudo apt install age`); it is not installed today, so the RSA key
  above is the default.

### 6.2 The storage account, container, lifecycle rule and SAS

Run these from Prince's machine or the portal; the VM's `az` is broken.

```bash
RG=rg-bastrade-backup; SA=<globally-unique name>; LOC=southindia     # a different region from the VM (Central India)
az group create -n $RG -l $LOC
az storage account create -n $SA -g $RG -l $LOC --kind StorageV2 --sku Standard_LRS \
  --https-only true --min-tls-version TLS1_2 --allow-blob-public-access false
az storage account blob-service-properties update -n $SA -g $RG \
  --enable-versioning true --enable-delete-retention true --delete-retention-days 30 \
  --enable-container-delete-retention true --container-delete-retention-days 30
az storage container create -n bastrade-backups --account-name $SA --auth-mode login --public-access off
az storage account management-policy create --account-name $SA -g $RG --policy @deploy/azure/lifecycle-policy.json
KEY=$(az storage account keys list -n $SA -g $RG --query '[0].value' -o tsv)
az storage container policy create --container-name bastrade-backups --name bastrade-server \
  --permissions rcwl --expiry 2027-12-31T00:00Z --account-name $SA --account-key "$KEY"     # revocable: delete the policy
az storage container generate-sas --name bastrade-backups --policy-name bastrade-server \
  --https-only --account-name $SA --account-key "$KEY" -o tsv                               # → BACKUP_AZURE_SAS
```

- The permissions are **r c w l** — no delete. Retention is Azure's lifecycle rule; versioning and
  soft delete keep the history.
- Set a reminder before the SAS expiry. After it expires, `backup_failed` fires.
- **Cost:** cents per month. The DBs are under 1 MB.

### 6.3 `shared/ops.env` on the VM (mode 600, from `deploy/ops.env.example`)

```
BACKUP_RECIPIENT=/home/prince/bastrade/shared/keys/backup-recipient.pub
BACKUP_TARGET=azure
BACKUP_AZURE_ACCOUNT=<SA>
BACKUP_AZURE_CONTAINER=bastrade-backups
BACKUP_AZURE_SAS=<the SAS from 6.2>
```

### 6.4 Optional

- A short-lived **read + list** SAS for drills from Prince's machine (or download in the portal).
- The full monthly drill, from Prince's machine:
  ```bash
  openssl pkey -in ~/keys/bastrade-backup.key | ssh prince@<vm> \
    'cd /home/prince/bastrade/current && runtime/bun scripts/ops/restore-drill.ts --root /home/prince/bastrade --key-stdin'
  ```

## 7. Open points for Prince and the lead

1. **MCX deploy rule:** widen the quiet windows to about 08:40–23:59 (one env line), or build the
   audit's "allow in MCX hours when MCX is flat" check. Not built; Prince decides.
2. **After 7 Dec 2026** F&O trades until 15:45. The NSE default window still ends at 15:40, as
   decided. `OPS_QUIET_WINDOWS=nse-trading@08:40-15:50` if Prince wants margin.
3. **The journald cap is system-wide.** Agree it with the VM's other projects first.
4. **`Restart=on-failure`** as the brief asked. R4 suggested `Restart=always`. `OnFailure` works with
   either, once the start limit trips.
5. **The VM's `az` is broken.** The backups do not need it; fix it only if `BACKUP_TARGET=azure-cli`
   is wanted.
6. **First start of the hardened units:** watch for `EPERM` from the syscall filter. Runbook step 6
   has the one-line fallback.
