// Tests PARKED code (backups; Prince, 3 Dec 2026) — kept running so it does not rot.
// R5 — nightly / on-change encrypted backups and the restore drill, end to end against a local
// directory target (the stand-in for the Blob container). Nothing here contacts Azure.
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb } from "../../src/store/db.ts";
import { TradingCalendar } from "../../src/util/calendar.ts";
import { encryptorFromRecipient, decryptorFromKey, openBackup } from "../../scripts/ops/lib/crypto.ts";
import { DirTarget } from "../../scripts/ops/lib/targets.ts";
import { configFingerprint, runBackup, runOnChange, type BackupDeps } from "../../scripts/ops/lib/backup.ts";
import { restoreDrill } from "../../scripts/ops/lib/restoreDrill.ts";
import type { AlertSink } from "../../scripts/ops/lib/alert.ts";
import { loadSchedule } from "../../scripts/ops/lib/schedule.ts";

const ist = (date: string, time: string): Date => new Date(`${date}T${time}+05:30`);
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
const PUB = publicKey.export({ type: "spki", format: "pem" }).toString();
const PRIV = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Rig {
  root: string;
  coreDb: string;
  authDb: string;
  local: string;
  remote: string;
  alerts: { kind: string; payload: Record<string, unknown> }[];
  deps(now: Date, over?: Partial<BackupDeps>): BackupDeps;
}

function rig(): Rig {
  const root = mkdtempSync(join(tmpdir(), "r5-backup-"));
  dirs.push(root);
  mkdirSync(join(root, "shared", "data"), { recursive: true });
  mkdirSync(join(root, "shared", "web-data"), { recursive: true });
  const coreDb = join(root, "shared", "data", "bastrade.db");
  const db = openDb(coreDb);
  db.exec("INSERT INTO symbols (symbol, qty, enabled) VALUES ('RELIANCE', 5, 1), ('TCS', 2, 1)");
  db.exec("UPDATE settings SET total_capital = 100000");
  closeDb(db);
  const authDb = join(root, "shared", "web-data", "auth.db");
  const a = new Database(authDb);
  a.exec("CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT); INSERT INTO user VALUES ('u1', 'op@example.test');");
  a.close();
  writeFileSync(join(root, "backup.pub"), PUB);
  writeFileSync(join(root, "backup.key"), PRIV);
  const local = join(root, "shared", "backups");
  const remote = join(root, "remote");
  const alerts: Rig["alerts"] = [];
  const alert: AlertSink = async (kind, payload) => {
    alerts.push({ kind, payload });
  };
  return {
    root,
    coreDb,
    authDb,
    local,
    remote,
    alerts,
    deps: (now, over = {}) => ({
      sources: [
        { label: "core", path: coreDb, required: true },
        { label: "auth", path: authDb, required: false },
      ],
      encryptor: encryptorFromRecipient(join(root, "backup.pub")),
      localDir: local,
      target: new DirTarget(remote),
      remotePrune: true,
      now: () => now,
      calendar: new TradingCalendar(),
      alert,
      log: () => {},
      ...over,
    }),
  };
}

const files = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, pre: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), `${pre}${e.name}/`);
      else out.push(`${pre}${e.name}`);
    }
  };
  walk(dir, "");
  return out.sort();
};

describe("runBackup", () => {
  test("first nightly run: both DBs → daily + weekly + monthly, locally and on the target; decryptable", async () => {
    const r = rig();
    const res = await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    expect(res.status).toBe("ok");
    const remote = files(r.remote);
    expect(remote).toEqual([
      "daily/auth/auth-20261203T104000Z.sqlite.gz.btbk",
      "daily/core/core-20261203T104000Z.sqlite.gz.btbk",
      "monthly/auth/auth-20261203T104000Z.sqlite.gz.btbk",
      "monthly/core/core-20261203T104000Z.sqlite.gz.btbk",
      "weekly/auth/auth-20261203T104000Z.sqlite.gz.btbk",
      "weekly/core/core-20261203T104000Z.sqlite.gz.btbk",
    ]);
    expect(files(join(r.local, "store"))).toEqual(remote);
    // No plaintext left behind anywhere under the backups dir.
    for (const f of files(r.local)) expect(f.endsWith(".db")).toBe(false);
    // Decrypt with the PRIVATE key (Prince's machine) → a valid SQLite DB with the rows.
    const blob = readFileSync(join(r.remote, "daily/core/core-20261203T104000Z.sqlite.gz.btbk"));
    const plain = await openBackup(blob, decryptorFromKey(join(r.root, "backup.key")));
    const out = join(r.root, "restored.db");
    writeFileSync(out, plain);
    const db = new Database(out, { readonly: true });
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM symbols").get()?.n).toBe(2);
    db.close();
    // The ledger records what went where.
    const ledger = readFileSync(join(r.local, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ledger.map((l) => [l.label, l.tiers])).toEqual([
      ["core", ["daily", "weekly", "monthly"]],
      ["auth", ["daily", "weekly", "monthly"]],
    ]);
    expect(ledger[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.alerts).toEqual([]);
  });

  test("the second run in the same week is daily only", async () => {
    const r = rig();
    await runBackup(r.deps(ist("2026-12-01", "16:10:00")), { allowMarketHours: false, onChange: false });
    await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    expect(files(r.remote).filter((f) => f.includes("20261203"))).toEqual([
      "daily/auth/auth-20261203T104000Z.sqlite.gz.btbk",
      "daily/core/core-20261203T104000Z.sqlite.gz.btbk",
    ]);
  });

  test("refuses inside market hours unless explicitly allowed (a read-only snapshot)", async () => {
    const r = rig();
    const skipped = await runBackup(r.deps(ist("2026-12-03", "11:00:00")), { allowMarketHours: false, onChange: false });
    expect(skipped.status).toBe("skipped");
    expect(skipped.reason).toContain("market");
    expect(files(r.remote)).toEqual([]);
    const ok = await runBackup(r.deps(ist("2026-12-03", "11:00:00")), { allowMarketHours: true, onChange: false });
    expect(ok.status).toBe("ok");
  });

  test("the nightly skip follows the ops schedule: an MCX evening window skips 20:00; 00:30 is outside every window", async () => {
    const r = rig();
    const mcx = loadSchedule({ env: { OPS_QUIET_WINDOWS: "nse-trading@08:40-15:40,weekdays@08:40-24:00" } });
    const skipped = await runBackup(r.deps(ist("2026-12-03", "20:00:00"), { schedule: mcx }), { allowMarketHours: false, onChange: false });
    expect(skipped.status).toBe("skipped");
    const ok = await runBackup(r.deps(ist("2026-12-04", "00:30:00"), { schedule: mcx }), { allowMarketHours: false, onChange: false });
    expect(ok.status).toBe("ok");
  });

  test("expired copies are pruned locally and on a prunable target; the newest of a tier is kept", async () => {
    const r = rig();
    await runBackup(r.deps(ist("2026-11-01", "16:10:00")), { allowMarketHours: false, onChange: false });
    await runBackup(r.deps(ist("2026-11-02", "16:10:00")), { allowMarketHours: false, onChange: false });
    await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    const remote = files(r.remote).filter((f) => f.startsWith("daily/core/"));
    // 1 and 2 Nov are > 14 days old by 3 Dec: gone from daily; the newest (3 Dec) stays.
    expect(remote).toEqual(["daily/core/core-20261203T104000Z.sqlite.gz.btbk"]);
    // monthly copies of 1 Nov (first of Nov) and 3 Dec stay (183 days).
    expect(files(r.remote).filter((f) => f.startsWith("monthly/core/"))).toHaveLength(2);
    expect(files(join(r.local, "store")).filter((f) => f.startsWith("daily/core/"))).toEqual(remote);
  });

  test("a failed integrity check raises a P1 and uploads nothing for that DB", async () => {
    const r = rig();
    const res = await runBackup(
      r.deps(ist("2026-12-03", "16:10:00"), {
        snapshot: (_src, dest) => {
          writeFileSync(dest, Buffer.concat([Buffer.from("SQLite format 3\u0000"), Buffer.alloc(8192, 9)]));
          return { bytes: 8208, ms: 1 };
        },
      }),
      { allowMarketHours: false, onChange: false },
    );
    expect(res.status).toBe("failed");
    expect(r.alerts.map((a) => a.kind)).toContain("backup_failed");
    // R4's Notifier shows only known detail keys (why, fix, …) on the phone.
    expect(String(r.alerts[0]!.payload.why)).toContain("integrity_check");
    expect(String(r.alerts[0]!.payload.fix)).toContain("backups.md");
    expect(files(r.remote)).toEqual([]);
  });

  test("a missing REQUIRED DB fails loudly; a missing optional one is skipped", async () => {
    const r = rig();
    rmSync(r.authDb);
    const res = await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    expect(res.status).toBe("ok");
    expect(files(r.remote).some((f) => f.includes("/auth/"))).toBe(false);
    rmSync(r.coreDb);
    const bad = await runBackup(r.deps(ist("2026-12-04", "16:10:00")), { allowMarketHours: false, onChange: false });
    expect(bad.status).toBe("failed");
    expect(r.alerts.map((a) => a.kind)).toContain("backup_failed");
  });

  test("an upload failure keeps the local encrypted copy, raises a P1 and reports failed", async () => {
    const r = rig();
    const target = new DirTarget(r.remote);
    const broken = { describe: () => "broken", put: async () => Promise.reject(new Error("network down")), list: target.list.bind(target), get: target.get.bind(target) };
    const res = await runBackup(r.deps(ist("2026-12-03", "16:10:00"), { target: broken }), { allowMarketHours: false, onChange: false });
    expect(res.status).toBe("failed");
    expect(files(join(r.local, "store")).length).toBeGreaterThan(0);
    expect(r.alerts.map((a) => a.kind)).toContain("backup_failed");
  });
});

describe("on-change backups", () => {
  test("baseline, then nothing, then a symbol edit is backed up after the debounce (onchange tier)", async () => {
    const r = rig();
    const o = { debounceMs: 60_000, maxWaitMs: 600_000 };
    const t0 = ist("2026-12-03", "09:01:00");
    let res = await runOnChange(r.deps(t0), { ...o, allowMarketHours: true });
    expect(res.action).toBe("backup");
    res = await runOnChange(r.deps(new Date(t0.getTime() + 120_000)), { ...o, allowMarketHours: true });
    expect(res.action).toBe("none");
    const db = new Database(r.coreDb);
    db.exec("UPDATE symbols SET qty = 7 WHERE symbol = 'TCS'");
    db.close();
    res = await runOnChange(r.deps(new Date(t0.getTime() + 240_000)), { ...o, allowMarketHours: true });
    expect(res.action).toBe("wait");
    res = await runOnChange(r.deps(new Date(t0.getTime() + 320_000)), { ...o, allowMarketHours: true });
    expect(res.action).toBe("backup");
    expect(files(r.remote).filter((f) => f.startsWith("onchange/core/"))).toHaveLength(2);
    // On-change backs up the core DB only.
    expect(files(r.remote).some((f) => f.includes("/auth/"))).toBe(false);
  });

  test("inside market hours without the explicit flag the change stays pending (retried later)", async () => {
    const r = rig();
    const o = { debounceMs: 0, maxWaitMs: 600_000 };
    const res = await runOnChange(r.deps(ist("2026-12-03", "10:00:00")), { ...o, allowMarketHours: false });
    expect(res.action).toBe("skipped");
    const later = await runOnChange(r.deps(ist("2026-12-03", "16:00:00")), { ...o, allowMarketHours: false });
    expect(later.action).toBe("backup");
  });

  test("the fingerprint covers settings, symbols and the day's capital confirm — not positions", () => {
    const r = rig();
    const f0 = configFingerprint(r.coreDb);
    const db = new Database(r.coreDb);
    db.exec("INSERT INTO audit_log (ts, type) VALUES ('2026-12-03T00:00:00Z', 'webhook')");
    expect(configFingerprint(r.coreDb)).toBe(f0);
    db.exec("INSERT INTO day_state (date, capital_confirmed) VALUES ('2026-12-03', 1)");
    expect(configFingerprint(r.coreDb)).not.toBe(f0);
    db.close();
  });
});

describe("restoreDrill", () => {
  test("full drill: newest backup per DB downloaded, decrypted, integrity ok, opened by the core's openDb, counts compared", async () => {
    const r = rig();
    await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    const rep = await restoreDrill({
      target: new DirTarget(r.remote),
      decryptor: decryptorFromKey(join(r.root, "backup.key")),
      recipientFingerprint: encryptorFromRecipient(join(r.root, "backup.pub")).fingerprint,
      ledgerPath: join(r.local, "ledger.jsonl"),
      liveDbs: { core: r.coreDb, auth: r.authDb },
      labels: ["core", "auth"],
      now: () => ist("2026-12-04", "10:00:00"),
    });
    expect(rep.ok).toBe(true);
    const core = rep.items.find((i) => i.label === "core")!;
    expect(core.remoteName).toBe("daily/core/core-20261203T104000Z.sqlite.gz.btbk");
    expect(core.integrity).toBe("ok");
    expect(core.openDb).toBe("ok");
    expect(core.ledgerMatch).toBe(true);
    expect(core.kidMatch).toBe(true);
    expect(core.counts?.symbols).toBe(2);
    expect(core.countDiffs).toEqual([]);
    expect(core.ageHours).toBeCloseTo(17.8, 0);
    // The drill never touched the live DBs.
    const live = new Database(r.coreDb, { readonly: true });
    expect(live.query<{ n: number }, []>("SELECT count(*) AS n FROM symbols").get()?.n).toBe(2);
    live.close();
  });

  test("structural drill (no private key on the server): downloads, checks the key id and the ledger hash", async () => {
    const r = rig();
    await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    const rep = await restoreDrill({
      target: new DirTarget(r.remote),
      decryptor: null,
      recipientFingerprint: encryptorFromRecipient(join(r.root, "backup.pub")).fingerprint,
      ledgerPath: join(r.local, "ledger.jsonl"),
      labels: ["core"],
      now: () => ist("2026-12-04", "10:00:00"),
    });
    expect(rep.ok).toBe(true);
    expect(rep.items[0]).toMatchObject({ decrypted: false, kidMatch: true, ledgerMatch: true });
  });

  test("fails on a wrong key, a stale backup and an empty target", async () => {
    const r = rig();
    await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    const other = generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const wrong = await restoreDrill({ target: new DirTarget(r.remote), decryptor: decryptorFromKey(other), labels: ["core"], now: () => ist("2026-12-04", "10:00:00") });
    expect(wrong.ok).toBe(false);
    const stale = await restoreDrill({ target: new DirTarget(r.remote), decryptor: null, labels: ["core"], now: () => ist("2026-12-10", "10:00:00"), maxAgeHours: 48 });
    expect(stale.ok).toBe(false);
    expect(stale.items[0]!.problems.join(" ")).toContain("old");
    const empty = await restoreDrill({ target: new DirTarget(join(r.root, "nothing")), decryptor: null, labels: ["core"], now: () => new Date() });
    expect(empty.ok).toBe(false);
  });

  test("refuses a work directory inside a live data directory", async () => {
    const r = rig();
    await runBackup(r.deps(ist("2026-12-03", "16:10:00")), { allowMarketHours: false, onChange: false });
    await expect(
      restoreDrill({
        target: new DirTarget(r.remote),
        decryptor: decryptorFromKey(PRIV),
        labels: ["core"],
        liveDbs: { core: r.coreDb },
        workRoot: join(r.root, "shared", "data"),
        now: () => new Date(),
      }),
    ).rejects.toThrow(/live/);
  });
});
