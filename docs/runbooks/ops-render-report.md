# Report: user- and root-agnostic deploy tooling (ops render), 3 Dec 2026

Branch `feat/v2-ops-render`, from `feat/v2` at 12e26d5. It exists for the move of production from
user `prince` to `prince-dev`, on Sat 5 Dec. Nothing here touched the live system:

- no systemctl, no sudo, nothing in /etc;
- no production data, no `.env`;
- no Angel.

## Findings fixed

1. **Hand-edited units failed R5's pre-flight tests.**
   - The units are now templates: `deploy/systemd/*.service.in`, with `@USER@` and `@ROOT@`. They are
     the only source; the committed `.service` files are gone.
   - Every unit sets `Environment=BASTRADE_ROOT=<root>`.
   - The template tests render with a fixture user and root instead of pinning `prince`.
2. **The maintenance flag could split.** `scripts/ops/lib/root.ts` holds the root and the flag path:
   - `defaultRoot()` is `$BASTRADE_ROOT`, else `~/bastrade`;
   - `maintenancePath()` gives the flag.

   The watchdog and deploy / rollback call these same functions. `health-watchdog.ts
   --print-maintenance-file` prints the flag it obeys, and exits before it probes anything. A
   `shared/.env` that sets `BASTRADE_ROOT` to another root is refused, because systemd would hand that
   value to the watchdog.
3. **The disk check checked the wrong root.**
   - Its unit now passes `--root <root>` and sets `BASTRADE_ROOT`.
   - `cli.ts`'s `DEFAULT_ROOT` comes from `root.ts`.
   - A root with no `shared/` now exits 2, which makes the unit FAIL. Before, it exited 1, which
     the unit counts as success.

## Built

- **`scripts/ops/render-units.ts --user <login> --root <abs path> --out <new dir>`** (code in
  `scripts/ops/lib/units.ts`). It writes the full installed set: the 5 units, the 2 timers, and both
  `r4-alerting.conf` drop-ins.
  - It refuses with exit 2:
    - a user that is not a safe login name, or `root`;
    - a root that is not a clean absolute path (spaces, quotes, `%`, `$`, `\`, `@`, `..`);
    - a non-empty `--out`.
  - It refuses with exit 1:
    - an unreplaced `@PLACEHOLDER@`;
    - `/home/prince/` left over when the root is elsewhere;
    - a `User=` that is not the given user;
    - a unit with no `BASTRADE_ROOT`;
    - a missing template;
    - a rendered `.service` committed beside its template.
- **The release build** renders the release's own templates into `<release>/units/` as its first step.
  - The user is `deploy.ts --unit-user`, else `$BASTRADE_USER`, else the deploying user.
  - `RELEASE.json` records the user and root under `build.units`.
  - A tree from before the templates builds without units, and logs `units_not_rendered`.
  - The dry run checks `current/units/`.
- **Docs:**
  - `deploy.md` §9 covers the units. The operator installs them: `systemd-analyze verify`, then copy to
    `/etc/systemd/system`, then `daemon-reload`.
  - `first-migration.md` runs as the production user (`$U`, `$R`, `BASTRADE_ROOT`). It installs the
    release's rendered units in steps 6, 7 and 9.
  - `alerts.md`, `backups.md`, `live-canary.md` and `practice-session.md` use placeholders.
- **No `/home/prince` path is left in `scripts/`, `src/`, or `deploy/` outside `parked/`.** The one
  exception is the render's own guard constant. A test pins this.
- **The move runbook** is now `docs/runbooks/2026-12-05-move-to-prince-dev.md`, revision 3, with
  review-move's rev-2 findings 1 to 8 applied.

## Results

- **TDD:** test commits 153e1f4 and 93934c2, the fix 5253d0a, docs 7e1a1c8, the move runbook 6ab9eff
  (imported verbatim) and b0180c6 (revision 3).
- **`bun run test:quick`:** PASS.
- **`bun run test:core`:** PASS at the final tree. 3563 pass, 0 fail, 1 skip (the `age` round-trip;
  `age` is not installed), typecheck clean. The latency lane: 10 pass.
- **The new tests run alone 5 times:** 38/38 each run.
- **`systemd-analyze verify` (systemd 255)** runs in `tests/unit/ops.units.test.ts`. It verifies all
  7 rendered services and timers, silently.
- **`bun scripts/ops/dry-run-deploy.ts`** at 7e1a1c8, all under `/tmp`: PASS.
  - The good release DEPLOYED in 175 s, with the pre-flight `bun test` and typecheck.
  - The broken dashboard ROLLED_BACK in 49 s.
  - `current/units` held 5 services for the user, with `BASTRADE_ROOT` and every path under the root.

## Notes for the lead

- **Never set `BASTRADE_ROOT` in `shared/.env`.** Deploy and rollback refuse it when it names another
  root. That includes an `--emergency` rollback, and the fix is removing one line.
- **`/home/prince-dev` is not `/home/prince`.** The guard matches `/home/prince/` (with the slash), and
  the test regex excludes `prince-dev`.
- **The dated reports** (`r4-report.md`, `r5-report.md`) keep their `/home/prince` paths as the
  record.
- **Not done (out of scope):** an `OnFailure=` for the disk check. Today a failed run (for example a
  wrong root) shows only in `systemctl --failed` and the journal.
