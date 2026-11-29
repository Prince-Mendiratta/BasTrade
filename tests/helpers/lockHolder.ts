// Wave 2 R2 review N1 — a SECOND PROCESS on the same SQLite file: takes the write lock (BEGIN
// IMMEDIATE), inserts a pending S1 entry, prints LOCKED, holds the lock for argv[3] ms, commits.
import { Database } from "bun:sqlite";

const [, , path, holdMs] = process.argv;
const db = new Database(path!);
db.exec("PRAGMA busy_timeout = 5000");
db.exec("BEGIN IMMEDIATE");
db.query(
  "INSERT INTO positions (symbol, qty, product, status, mode, side, entry_qty, capital_charge) VALUES ('S1', 10, 'MIS', 'pending', 'live', 'LONG', 10, 25000)",
).run();
process.stdout.write("LOCKED\n");
await Bun.sleep(Number(holdMs ?? 300));
db.exec("COMMIT");
db.close();
