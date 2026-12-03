#!/usr/bin/env bun
// Ops render — render BasTrade's systemd units for one Linux user and one release root.
//
//   bun scripts/ops/render-units.ts --user prince-dev --root /home/prince-dev/bastrade --out /tmp/bt-units
//
// Reads deploy/systemd/ beside this script (--templates <dir> to use another tree): the five
// *.service.in templates get @USER@ / @ROOT@ replaced; the timers and drop-ins are copied as they are.
// Every release build already does this into <release>/units/ (for the deploy's root and user); use
// this CLI to render for another user or root, or before a release exists. It only writes --out:
// installing is the operator's step (docs/runbooks/deploy.md §9), printed at the end.
//
// Refuses: a user that is not a safe login name (or root); a root that is not under that user's home
// (getent passwd), unless --allow-foreign-root; a root that is not a clean absolute path
// (no spaces, quotes, %, $, \, @); an unreplaced @PLACEHOLDER@; the old hard-coded home (units.ts
// LEGACY_HOME) left over when the root is elsewhere; a service whose User= is not --user or that lacks Environment=BASTRADE_ROOT=<root>;
// a non-empty --out.
// Exit: 0 rendered · 1 a template is broken · 2 usage.

import { resolve } from "node:path";
import { UsageError, bool, parseArgs, rejectUnknown, str } from "./lib/cli.ts";
import { UnitRenderError, checkRootForUser, renderUnits, validateUnitRoot, validateUnitUser, writeUnits } from "./lib/units.ts";

const DEFAULT_TEMPLATES = resolve(import.meta.dir, "..", "..", "deploy", "systemd");

function main(): number {
  const a = parseArgs(process.argv.slice(2), ["help", "allow-foreign-root"]);
  rejectUnknown(a, ["help", "allow-foreign-root", "user", "root", "out", "templates"]);
  if (bool(a, "help")) {
    console.log("usage: bun scripts/ops/render-units.ts --user <login> --root <absolute path under the user's home> --out <new dir> [--templates <dir>] [--allow-foreign-root]");
    return 0;
  }
  const user = str(a, "user");
  const root = str(a, "root");
  const outArg = str(a, "out");
  if (!user) throw new UsageError("--user is required (the Linux user the services run as, e.g. prince-dev)");
  if (!root) throw new UsageError("--root is required (the release root, e.g. /home/prince-dev/bastrade)");
  if (!outArg) throw new UsageError("--out is required (a new or empty directory)");
  try {
    validateUnitUser(user);
    validateUnitRoot(root);
    checkRootForUser(user, root, { allowForeignRoot: bool(a, "allow-foreign-root") });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const out = resolve(outArg);
  const files = renderUnits(resolve(str(a, "templates") ?? DEFAULT_TEMPLATES), { user, root });
  try {
    writeUnits(out, files);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const services = [...files.keys()].filter((f) => f.endsWith(".service") || f.endsWith(".timer"));
  console.log(`rendered ${files.size} files for user ${user}, root ${root} → ${out}`);
  for (const f of [...files.keys()].sort()) console.log(`  ${f}`);
  console.log(
    [
      "",
      "Install (an operator step; nothing above touched systemd):",
      `  cd ${out} && systemd-analyze verify --man=no ${services.join(" ")}`,
      "     (it checks the binaries under the root exist: verify once the release is in place)",
      `  sudo install -m 0644 -t /etc/systemd/system <the .service / .timer files you are installing>`,
      `  sudo install -D -m 0644 <unit>.service.d/r4-alerting.conf /etc/systemd/system/<unit>.service.d/r4-alerting.conf`,
      "  sudo systemctl daemon-reload",
      "Runbook: docs/runbooks/deploy.md §9 (first time: docs/runbooks/first-migration.md).",
    ].join("\n"),
  );
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  if (e instanceof UsageError) {
    console.error(`usage: ${e.message}`);
    process.exit(2);
  }
  console.error(`render-units: ${e instanceof UnitRenderError ? "refused: " : ""}${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
