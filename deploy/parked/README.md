# PARKED — deploy templates kept for later

**Prince's decision, 3 Dec 2026:** no backups (Azure already backs up the VM disk) and no hardening
for now. Everything in this folder is PARKED:

- it is kept in the repo for later;
- it is **not installed**;
- it is **not referenced** by `docs/runbooks/deploy.md`, `docs/runbooks/first-migration.md` or the
  deployer.

| File | What it was for |
|---|---|
| `systemd/bastrade.service.hardened`, `systemd/bastrade-web.service.hardened` | The hardened units: `ProtectSystem=strict`, `ReadWritePaths`, `MemoryMax`, `NoNewPrivileges`, syscall filter, start limit and so on. `systemd-analyze security` scored them 1.6 "OK", against 9.0 for the live units. |
| `systemd/bastrade-backup*.{service,timer}`, `systemd/bastrade-restore-drill.*` | The nightly / on-change encrypted backups and the monthly restore drill (`scripts/ops/backup.ts`, `restore-drill.ts`; `docs/runbooks/backups.md`, also PARKED). |
| `caddy/bastrade.caddy` | The Caddy site: TradingView IP allowlist on `/webhook`, 16 KB body cap, a 2 s retry window, security headers, an optional client-certificate host. **Known bug, fixed:** the first version relied on `handle` order, but Caddy sorts `handle` blocks (path matchers by length), so `handle /webhook*` (403) ran before `handle @tradingview` and **every TradingView alert would have been refused** (review-r5 CRITICAL-1). It now wraps the blocks in `route { }`, and `tests/unit/ops.templates.test.ts` checks the order in the adapted JSON. It parses with `caddy adapt` on Caddy 2.6.2, but has **never been run against real traffic**: test it before un-parking. |
| `journald/50-bastrade.conf` | A system-wide journald size cap. |
| `host/*` | apt upgrades moved to weekends, needrestart exclusions, the Caddy restart drop-in (R0 installed one already). |
| `azure/lifecycle-policy.json` | Blob retention for the parked backups (daily 14 d, weekly 8 w, monthly 6 m). |
| `ops.env.backup.example` | The backup settings for `shared/ops.env`. |

The code they use stays in `scripts/ops/` and is marked PARKED at the top of each file. Its tests
still run in `bun test`, so it does not rot while parked.

## Fix before reviving (review-r5)

| Item | What to fix |
|---|---|
| Caddy body cap | `max_size 16KB` is 16 000 bytes in Caddy; the core caps at 16 KiB (16 384). Align them (e.g. `16KiB`) so Caddy is never the stricter, surprising limit. |
| Azure lifecycle vs "keep the newest" | The local prune never deletes the newest copy of a tier, but Azure's lifecycle rule does (age only). If backups stop, Azure ends up empty after 183 days. Add a staleness alert, or a rule that keeps the last N. |
| SAS permissions | Use **`rcl`**, not `rcwl`. `c` (create) is enough for `If-None-Match: *` uploads of new blobs, and `w` would allow overwriting existing backups. |
| On-change backup backoff | A failing on-change backup retries every 2 min and pages each time. Add a backoff (exponential, capped) and dedupe the P1. |
| Restore-drill row counts | "Backup has more rows than live" is a false failure after a legitimate delete or prune (trace retention, inbox cleanup). Compare only append-only / money tables, or allow the known pruned ones. |
| `--key-stdin` | It puts Prince's PRIVATE key into the VM's process memory (and possibly swap). Prefer the full drill on Prince's own machine against a downloaded copy, and document the trade-off. |
