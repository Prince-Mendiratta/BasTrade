// Ops render — the systemd units, rendered for ONE release root and ONE Linux user.
//
// deploy/systemd/ is the single source of truth: the five active services are TEMPLATES
// (<name>.service.in) with two placeholders, @USER@ (User=) and @ROOT@ (the release root, e.g.
// /home/prince-dev/bastrade); the timers and the R4 drop-ins carry no user or path and are copied as
// they are. No rendered .service is committed. Rendering happens:
//   • in every release build (build.ts → renderReleaseUnits): <release>/units/, for the deploy's root
//     and user, from the release's OWN templates, so the units always match the code they run;
//   • by hand: scripts/ops/render-units.ts --user <u> --root <abs path> --out <dir>.
// Installing is an operator step (systemd-analyze verify, copy to /etc/systemd/system, daemon-reload):
// docs/runbooks/deploy.md §9. Nothing here touches /etc or systemd.
//
// The render refuses (UnitRenderError) rather than produce a unit that would run as the wrong user or
// from the wrong place: a bad user or root, an unreplaced @PLACEHOLDER@, the old hard-coded home
// (LEGACY_HOME) left over when the root is elsewhere, a service whose User= is not the given user or that lacks
// Environment=BASTRADE_ROOT=<root>, a missing template, or a rendered .service beside the templates.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Log } from "./deployer.ts";

/** The five active units, each rendered from deploy/systemd/<name>.in. */
export const ACTIVE_UNITS = ["bastrade.service", "bastrade-web.service", "bastrade-watchdog.service", "bastrade-disk-check.service", "bastrade-alert@.service"] as const;

/** Where a release keeps its rendered units, relative to the release root. */
export const RELEASE_UNITS_DIR = "units";

/** The home the units used to hard-code (the one allowed mention, for this guard). A root outside it must leave no trace of it. */
export const LEGACY_HOME = "/home/prince/";
const PLACEHOLDER = /@[A-Z][A-Z0-9_]*@/;

export class UnitRenderError extends Error {}

/**
 * A safe login name for User=: lower-case letters, digits, `_` and `-`, starting with a letter or `_`,
 * at most 32 characters; never root (BasTrade never runs as root).
 */
export function validateUnitUser(user: string): string {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) {
    throw new UnitRenderError(`user ${JSON.stringify(user)} is not a safe login name ([a-z_][a-z0-9_-]*, at most 32 characters)`);
  }
  if (user === "root") throw new UnitRenderError("user root refused: BasTrade never runs as root");
  return user;
}

/**
 * The release root: absolute, normalised (no `.`/`..` segment, no `//`, no trailing `/`), and only
 * `[A-Za-z0-9._-]` between the slashes — no spaces or quotes (systemd would split the path), no `%`
 * (a systemd specifier), no `$` (environment expansion in ExecStart), no `\`, no `@`.
 */
export function validateUnitRoot(root: string): string {
  if (!root.startsWith("/")) throw new UnitRenderError(`root ${JSON.stringify(root)} must be an absolute path`);
  const segs = root.slice(1).split("/");
  if (root === "/" || segs.some((s) => s === "" || s === "." || s === "..")) {
    throw new UnitRenderError(`root ${JSON.stringify(root)} must be a normalised absolute path (no //, ., .. or trailing /), not /`);
  }
  if (!segs.every((s) => /^[A-Za-z0-9._-]+$/.test(s))) {
    throw new UnitRenderError(`root ${JSON.stringify(root)} may only hold [A-Za-z0-9._-] between slashes (no spaces, quotes, %, $, \\ or @)`);
  }
  return root;
}

/**
 * The user's home from the passwd database (`getent passwd`, so LDAP / NSS users count too); null when
 * the user does not exist on this host (or getent is missing).
 */
export function passwdHome(user: string): string | null {
  try {
    const p = Bun.spawnSync(["getent", "passwd", user], { stdout: "pipe", stderr: "ignore" });
    if (p.exitCode !== 0) return null;
    const home = p.stdout.toString().split("\n")[0]?.split(":")[5]?.trim();
    return home || null;
  } catch {
    return null;
  }
}

/**
 * The root must lie strictly under the user's home. Otherwise the units could run one user's services
 * out of another user's home (EACCES on a 750 home or, worse, state shared between users).
 * Used by render-units.ts and deploy.ts (not by the build hook: dry runs build under /tmp). An unknown
 * user is refused too (a typo in --user). `allowForeignRoot` skips the check, for a deliberate choice.
 */
export function checkRootForUser(user: string, root: string, o: { allowForeignRoot?: boolean; home?: (user: string) => string | null } = {}): void {
  if (o.allowForeignRoot) return;
  const home = (o.home ?? passwdHome)(user);
  if (!home) {
    throw new UnitRenderError(`user ${user} is not in this host's passwd database (getent passwd ${user}), so its home is unknown — is the name right? (--allow-foreign-root renders anyway)`);
  }
  const homes = [home.replace(/\/+$/, "")];
  try {
    homes.push(realpathSync(home));
  } catch {
    /* the home does not exist (yet): compare with the passwd entry only */
  }
  if (!homes.some((h) => h !== "" && root.startsWith(`${h}/`))) {
    throw new UnitRenderError(
      `root ${root} is not under ${user}'s home ${home}: the services would run as ${user} out of another place (another user's home?). Wrong --user or --root? (--allow-foreign-root if this is deliberate)`,
    );
  }
}

/** Every file under `dir`, as `/`-separated paths relative to it. */
function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

const directive = (text: string, key: string): string[] =>
  text
    .split("\n")
    .filter((l) => l.startsWith(`${key}=`))
    .map((l) => l.slice(key.length + 1));

/** True when `templatesDir` holds unit templates (an older release tree has rendered .service files only). */
export function hasUnitTemplates(templatesDir: string): boolean {
  return existsSync(templatesDir) && readdirSync(templatesDir).some((f) => f.endsWith(".service.in"));
}

/**
 * Render the unit set for one user and root: every `<name>.in` with @USER@ / @ROOT@ replaced (and a
 * GENERATED header), every other file (timers, drop-ins) as it is. Keys are paths relative to the
 * output dir, e.g. "bastrade.service", "bastrade.service.d/r4-alerting.conf".
 */
export function renderUnits(templatesDir: string, o: { user: string; root: string }): Map<string, string> {
  const user = validateUnitUser(o.user);
  const root = validateUnitRoot(o.root);
  const files = listFiles(templatesDir).sort();
  for (const u of ACTIVE_UNITS) {
    if (!files.includes(`${u}.in`)) throw new UnitRenderError(`template ${join(templatesDir, `${u}.in`)} is missing`);
  }
  const out = new Map<string, string>();
  for (const f of files) {
    if (f.endsWith(".service") && files.includes(`${f}.in`)) {
      throw new UnitRenderError(`${join(templatesDir, f)} is a rendered unit beside its template: the units are rendered from ${f}.in only (one source of truth) — delete it`);
    }
    const text = readFileSync(join(templatesDir, f), "utf8");
    if (!f.endsWith(".in")) {
      out.set(f, text);
      continue;
    }
    const name = f.slice(0, -".in".length);
    const header = `# GENERATED by scripts/ops/render-units.ts from deploy/systemd/${f} for user ${user}, root ${root}. Do not edit: re-render (docs/runbooks/deploy.md §9).\n`;
    out.set(name, header + text.replaceAll("@USER@", user).replaceAll("@ROOT@", root));
  }
  const rootIsLegacy = `${root}/`.startsWith(LEGACY_HOME);
  for (const [name, text] of out) {
    const left = PLACEHOLDER.exec(text);
    if (left) throw new UnitRenderError(`${name}: unreplaced placeholder ${left[0]} (only @USER@ and @ROOT@ exist)`);
    if (!rootIsLegacy && text.includes(LEGACY_HOME)) {
      const line = text.split("\n").find((l) => l.includes(LEGACY_HOME))!;
      throw new UnitRenderError(`${name}: still names ${LEGACY_HOME} although the root is ${root}: ${line.trim()}`);
    }
    if (!name.endsWith(".service")) continue;
    const users = directive(text, "User");
    if (users.length !== 1 || users[0] !== user) throw new UnitRenderError(`${name}: User= must be exactly ${user} (found ${users.length ? users.map((u) => `User=${u}`).join(", ") : "no User="})`);
    if (!directive(text, "Environment").includes(`BASTRADE_ROOT=${root}`)) throw new UnitRenderError(`${name}: Environment=BASTRADE_ROOT=${root} is missing (every unit must carry its root)`);
  }
  return out;
}

/** Write a rendered set into `outDir` (created if missing; it must be empty, so no stale unit is mixed in). */
export function writeUnits(outDir: string, files: Map<string, string>): void {
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) throw new UnitRenderError(`${outDir} is not a directory`);
    if (readdirSync(outDir).length > 0) throw new UnitRenderError(`${outDir} is not empty: render into a new or empty directory`);
  }
  mkdirSync(outDir, { recursive: true });
  for (const [rel, text] of files) {
    const p = join(outDir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text, { mode: 0o644 });
  }
}

export interface ReleaseUnits {
  user: string;
  root: string;
  /** Relative to the release root. */
  dir: string;
  files: string[];
}

/**
 * The release build's step: render the release's own deploy/systemd templates into <release>/units/
 * for the deploy's root and user. A tree from before the templates (rendered .service files only)
 * builds without units: null, and a `units_not_rendered` log line. A bad user / root or a broken
 * template throws (the build fails before anything is switched).
 */
export function renderReleaseUnits(releaseDir: string, o: { user: string; root: string }, log: Log): ReleaseUnits | null {
  validateUnitUser(o.user);
  validateUnitRoot(o.root);
  const templates = join(releaseDir, "deploy", "systemd");
  if (!hasUnitTemplates(templates)) {
    log("units_not_rendered", { reason: "this tree has no deploy/systemd/*.service.in templates (it predates them)" });
    return null;
  }
  const files = renderUnits(templates, o);
  writeUnits(join(releaseDir, RELEASE_UNITS_DIR), files);
  const info: ReleaseUnits = { user: o.user, root: o.root, dir: RELEASE_UNITS_DIR, files: [...files.keys()] };
  log("units_rendered", { user: o.user, root: o.root, dir: RELEASE_UNITS_DIR, files: info.files.length });
  return info;
}
