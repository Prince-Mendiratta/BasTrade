# Runbook: encrypted backups, the restore drill, and a real restore

> **PARKED (Prince, 3 Dec 2026): no backups. Azure already backs up the VM disk.** This runbook and
> its tools (`scripts/ops/backup.ts`, `restore-drill.ts`, `decrypt.ts`; `deploy/parked/`) are kept
> for later. They are not installed, and nothing else refers to them.

Wave 2 R5 (audit 05 R14, §4.7). Code: `scripts/ops/backup.ts`, `restore-drill.ts`, `decrypt.ts`,
`snapshot-db.ts`. Templates: `deploy/systemd/bastrade-backup*`, `bastrade-restore-drill.*`,
`deploy/azure/lifecycle-policy.json`, `deploy/ops.env.example`.

**Prince's decisions:** nightly encrypted backups to **Azure Blob**; **Prince holds the key**. The
server only ever has the PUBLIC key, so the server can make backups but cannot read them.

## 1. What is backed up, when, and where

| | |
|---|---|
| **What** | The core DB (`shared/data/bastrade.db`: positions, orders, lockouts, P&L, settings, symbols, the inbox) and the dashboard login DB (`shared/web-data/auth.db`). **Not backed up:** recordings (large; re-recordable), the scrip-master cache (re-downloaded daily), the `.env` files (keep the secrets in Prince's password manager). |
| **How** | `VACUUM INTO` a private work dir. This is a read transaction: in WAL mode it never blocks the core's writer. Then `PRAGMA integrity_check` (a corrupt snapshot is never shipped), gzip, and encryption to Prince's public key. The plaintext snapshot is deleted. |
| **Encryption** | Built-in envelope (`.btbk`): a fresh AES-256-GCM key per file, wrapped with RSA-OAEP-SHA256 (≥ 3072-bit key). The header (with the key id) is authenticated. `age` is used instead if Prince prefers an `age1…` key **and** installs `age` on the VM (not installed today). |
| **Nightly** | `bastrade-backup.timer`: **00:30 IST** (after every session, MCX's 23:30/23:55 close included) and 08:15 IST (before the 08:40 window). Inside a quiet window (default 08:40–15:40 on NSE trading days) it logs `skipped` and exits 0. The times are config: `deploy/ops-schedule.json` `backupTimes` or `OPS_BACKUP_TIMES`, applied with `bun scripts/ops/schedule.ts --render-timers <dir>` + the drop-in. |
| **On change** | `bastrade-backup-onchange.timer`, every 2 min. It reads a fingerprint of `settings`, `symbols` and the last 3 days' capital confirm. A change that stays stable for 60 s (max wait 10 min) is backed up to the `onchange/` tier. This runs during market hours too (the capital confirm is ~09:00); the snapshot is read-only. |
| **Where** | Azure Blob container `bastrade-backups`, as `<tier>/<label>/<label>-<UTC stamp>.sqlite.gz.btbk`. A local copy of every file sits in `shared/backups/store/`, and `shared/backups/ledger.jsonl` records each file's tiers, sha256, size, key id and upload result. |
| **Alerts** | `alert:P1:backup_failed` (snapshot, integrity, encryption or upload) and `alert:P1:restore_drill_failed`. Both are audit rows paged by R4's Notifier, plus a journald line. |

### Retention: daily 14, weekly 8, monthly 6

| Tier | Gets a copy | Kept |
|---|---|---|
| `daily/` | every nightly backup | 14 days |
| `weekly/` | the first backup of each ISO week (IST) | 56 days (8 weeks) |
| `monthly/` | the first backup of each month (IST) | 183 days (6 months) |
| `onchange/` | each debounced config change | 14 days |

- **On Azure,** deletion is a **lifecycle rule** (`deploy/azure/lifecycle-policy.json`), enforced by
  Azure itself. So the server's SAS has **no delete permission**: a compromised VM cannot wipe the
  backups.
- **Locally,** the same ages are applied to `shared/backups/store/`. A tier never loses the newest copy
  of a DB.
- A year of nightly runs leaves 14 daily, 8 weekly and 6–7 monthly copies (`tests/unit/ops.retention.test.ts`).

## 2. One-time setup (Prince)

### 2.1 The key pair — on Prince's OWN machine, never on the VM

```bash
# A 4096-bit RSA key, encrypted with a passphrase you choose (keep it in your password manager):
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -aes-256-cbc -out bastrade-backup.key
openssl pkey -in bastrade-backup.key -pubout -out bastrade-backup.pub
openssl pkey -pubin -in bastrade-backup.pub -noout -text | head -1     # "Public-Key: (4096 bit)"
```

- Store `bastrade-backup.key` + its passphrase in **two** places (the password manager, and an
  offline copy such as an encrypted USB stick). Without it, the backups are unreadable to everyone,
  including us.
- Copy **only** the public key to the VM:
  ```bash
  scp bastrade-backup.pub prince@<vm>:/home/prince/bastrade/shared/keys/backup-recipient.pub
  ```
- The backup refuses a private key given as the recipient, and any RSA key under 3072 bits.

### 2.2 The storage account, the container, the lifecycle rule and the SAS

Do this from Prince's machine or the Azure portal. **The VM's `az` is broken** (an old azure-cli
under Python 3.11: `time.clock`). The backups do not need it: they use the Blob REST API directly.

```bash
RG=rg-bastrade-backup
SA=<globally-unique-name, e.g. bastradebk7q2>
LOC=southindia          # a DIFFERENT region from the VM (Central India) survives a regional outage

az group create -n $RG -l $LOC
az storage account create -n $SA -g $RG -l $LOC --kind StorageV2 --sku Standard_LRS \
  --https-only true --min-tls-version TLS1_2 --allow-blob-public-access false
az storage account blob-service-properties update -n $SA -g $RG \
  --enable-versioning true --enable-delete-retention true --delete-retention-days 30 \
  --enable-container-delete-retention true --container-delete-retention-days 30
az storage container create -n bastrade-backups --account-name $SA --auth-mode login --public-access off
az storage account management-policy create --account-name $SA -g $RG --policy @deploy/azure/lifecycle-policy.json

# A REVOCABLE SAS: a stored access policy on the container (delete the policy = revoke the SAS).
KEY=$(az storage account keys list -n $SA -g $RG --query '[0].value' -o tsv)
az storage container policy create --container-name bastrade-backups --name bastrade-server \
  --permissions rcwl --expiry 2027-12-31T00:00Z --account-name $SA --account-key "$KEY"
az storage container generate-sas --name bastrade-backups --policy-name bastrade-server \
  --https-only --account-name $SA --account-key "$KEY" -o tsv          # → the SAS token
```

- Permissions **r c w l** only: read, create, write, list. **No `d`.** Uploads never overwrite (they
  use `If-None-Match: *`), and versioning + 30-day soft delete keep the history even if something
  did.
- Put a calendar reminder for the SAS expiry. After it expires every backup fails with HTTP 403, and
  P1 `backup_failed` fires.
- **Cost:** two DBs of well under 1 MB each, about 2–3 copies a day plus the on-change ones. A few
  hundred MB-months at most: cents per month.

### 2.3 `ops.env` on the VM

```bash
install -m 600 /home/prince/bastrade/current/deploy/ops.env.example /home/prince/bastrade/shared/ops.env
"${EDITOR:-nano}" /home/prince/bastrade/shared/ops.env     # BACKUP_AZURE_ACCOUNT, BACKUP_AZURE_SAS
```

### 2.4 The first backup, the first drill, then the timers

```bash
R=/home/prince/bastrade
$R/current/runtime/bun $R/current/scripts/ops/backup.ts --root $R         # OK + the files and tiers
$R/current/runtime/bun $R/current/scripts/ops/restore-drill.ts --root $R  # structural drill: PASSED
# timers: first-migration.md step 10
```

Then do the first **full** drill from Prince's machine (§4).

## 3. The rules around market hours

- Backups only ever READ the live DB, and `VACUUM INTO` under WAL never blocks the core's writer.
  The only write an ops job makes to the live DB is one autocommit `INSERT` of an `alert:P1` row,
  under `busy_timeout`.
- **No long write transactions from other tools during market hours** (R2 review): bun:sqlite blocks
  the core's event loop for up to `busy_timeout` while another connection holds the write lock. Never
  leave a `sqlite3` shell open on the live DB. For a copy, use
  `scripts/ops/snapshot-db.ts <live.db> <new-file.db>`.
- The nightly run skips the ops schedule's quiet windows (default 08:40–15:40 IST on NSE trading days;
  wider with MCX, see `docs/runbooks/deploy.md` §2). `backup.ts --allow-market-hours` takes a
  read-only snapshot during the session; the on-change timer always passes it.

## 4. The restore drill

**Monthly, automatic (structural).** `bastrade-restore-drill.timer` runs on the 1st at 07:30 IST:
after the 00:30 backup, before 08:40, and outside MCX hours too (`restoreDrill` in the schedule). The
server has no private key, so for each DB it checks:
- the newest backup's age (< 36 h);
- its sha256 against the ledger (the copy in storage is the one uploaded);
- its key id against the configured public key.

A failure raises P1 `restore_drill_failed`.

**Monthly, by Prince (full).** Stream the private key over SSH, so it is never written to the VM's
disk. `openssl pkey` asks for the passphrase on Prince's machine:

```bash
openssl pkey -in ~/keys/bastrade-backup.key \
  | ssh prince@<vm> 'cd /home/prince/bastrade/current && runtime/bun scripts/ops/restore-drill.ts --root /home/prince/bastrade --key-stdin'
```

For each DB, in a private temp dir (never over live data):
1. download the newest backup;
2. verify it;
3. decrypt and gunzip it;
4. run `PRAGMA integrity_check`;
5. open it with the **core's own `openDb`** (today's migrations run on the copy);
6. compare its row counts with the live DB. A backup is older, so each table's count is ≤ live; a
   missing table or a higher count is a problem.

It ends `PASSED` / `FAILED` (`--json` for the full report).

Fully offline, on Prince's machine (download the container in the portal, or with a read SAS):

```bash
bun scripts/ops/restore-drill.ts --key ~/keys/bastrade-backup.key --passphrase-env BT_KEY_PASS \
  --source dir:/path/to/downloaded/bastrade-backups --no-live
```

## 5. A real restore

Use it only when the live DB is lost or damaged. The DB is the system's memory of positions, lockouts
and P&L, but **the broker is the truth for positions**: after a restore the supervisor reconciles
against Angel at boot.

1. **Pick the file.** Usually the newest `daily/core/…` or `onchange/core/…`; the drill output and
   `ledger.jsonl` list them. Download it (portal, or `restore-drill.ts --keep-work-dir`).
2. **Decrypt it on Prince's machine:**
   ```bash
   bun scripts/ops/decrypt.ts --key ~/keys/bastrade-backup.key --passphrase-env BT_KEY_PASS core-20261203T104000Z.sqlite.gz.btbk core.db
   ```
   It prints `integrity_check ok`. Copy `core.db` to the VM, for example to `/home/prince/restore/core.db`.
3. **On the VM, outside market hours if at all possible:**
   ```bash
   R=/home/prince/bastrade
   sudo systemctl stop bastrade-web bastrade
   KEEP=$R/shared/backups/prerestore/manual-$(date -u +%Y%m%dT%H%M%SZ) && mkdir -p $KEEP
   [ -f $R/shared/data/bastrade.db ] && $R/current/runtime/bun $R/current/scripts/ops/snapshot-db.ts \
       $R/shared/data/bastrade.db $KEEP/core.db                                      # keep what was there
   rm -f $R/shared/data/bastrade.db-wal $R/shared/data/bastrade.db-shm               # the OLD file's WAL must go
   install -m 644 /home/prince/restore/core.db $R/shared/data/bastrade.db.restore-tmp
   mv $R/shared/data/bastrade.db.restore-tmp $R/shared/data/bastrade.db
   sudo systemctl start bastrade && sudo systemctl start bastrade-web
   journalctl -u bastrade -n 80 --no-pager      # the boot supervisor pass: reconcile against Angel
   ```
4. **Check by hand:**
   - open positions in the dashboard vs the Angel app;
   - today's lockouts;
   - `settings` / `symbols`;
   - **re-confirm today's capital** (a locked rule).

   Anything the backup missed since it was taken (fills, exits) is reconciled by the supervisor from
   the broker, or flagged for a human.

The auth DB is restored the same way: decrypt, stop `bastrade-web`, replace
`shared/web-data/auth.db`, start. Or re-seed the operator.

**The whole VM is lost:** build a new VM. Follow `first-migration.md`, using the restored `core.db` and
`auth.db` as the shared state, and register the new static IP with SmartAPI (CLAUDE.md, Infra).

## 6. What Prince must create (checklist)

- [ ] The RSA key pair (§2.1). The private key + passphrase are stored twice and never go to the VM;
      the public key goes to `shared/keys/backup-recipient.pub`.
- [ ] A storage account in a different region from the VM, with versioning and 30-day soft delete
      (blobs and containers) (§2.2).
- [ ] The container `bastrade-backups` (private) and the lifecycle policy from
      `deploy/azure/lifecycle-policy.json`.
- [ ] The stored access policy `bastrade-server` (rcwl, ≤ 1 year), its SAS in `shared/ops.env`, and
      a reminder for its expiry.
- [ ] Optional: a separate short-lived **read+list** SAS for drills from Prince's machine (or use the
      portal download).
- [ ] The first full drill (§4) — then monthly.
