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
