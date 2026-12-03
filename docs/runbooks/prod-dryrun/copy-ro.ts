// Copy a live SQLite DB read-only: open with { readonly: true } ONLY (no read-write fallback),
// VACUUM INTO a new private file, chmod 600, integrity_check the copy. Prints no row data.
//   bun copy-ro.ts <src> <dest>
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, statSync } from "node:fs";

const [src, dest] = process.argv.slice(2);
if (!src || !dest) throw new Error("usage: copy-ro.ts <src> <dest>");
if (existsSync(dest) || existsSync(`${dest}-wal`) || existsSync(`${dest}-shm`)) throw new Error(`refusing: ${dest} (or -wal/-shm) exists`);
const t0 = performance.now();
const db = new Database(src, { readonly: true });
try {
  db.exec("PRAGMA busy_timeout = 5000");
  db.query("SELECT count(*) FROM sqlite_master").get();
  db.query("VACUUM INTO ?").run(dest);
} finally {
  db.close();
}
chmodSync(dest, 0o600);
const c = new Database(dest, { readonly: true });
const ic = c.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all().map((r) => r.integrity_check).join("; ");
const jm = c.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
c.close();
console.log(JSON.stringify({ src, dest, bytes: statSync(dest).size, mode: (statSync(dest).mode & 0o777).toString(8), ms: Math.round(performance.now() - t0), integrity: ic, journal_mode: jm }));
