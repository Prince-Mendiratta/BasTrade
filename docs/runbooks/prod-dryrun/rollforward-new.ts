// Roll forward: reopen a copy the OLD code wrote with the NEW code's openDb and repositories.
//   bun rollforward-new.ts <repo> <copy.db>
import { Database } from "bun:sqlite";
const [repo, path] = process.argv.slice(2) as [string, string];
const { openDb, closeDb } = await import(`${repo}/src/store/db.ts`);
const R = await import(`${repo}/src/store/repositories.ts`);
const db: Database = openDb(path);
const out: Record<string, unknown> = {};
out.symbols = R.symbolsRepo.list(db).map((s: Record<string, unknown>) => ({ symbol: s.symbol, signalMode: s.signalMode ?? "(v2)", targetMode: s.targetMode ?? null, slPoints: s.slPoints ?? null }));
out.active = R.positionsRepo.getActive(db).map((p: Record<string, unknown>) => ({ id: p.id, symbol: p.symbol, status: p.status, targetPrice: p.targetPrice }));
out.positions_raw = db.query("SELECT id, symbol, status, exit_reason, order_policy, target_mode FROM positions ORDER BY id").all();
out.maxOpenPositions = R.settingsRepo.get(db).maxOpenPositions;
closeDb(db);
const c = new Database(path, { readonly: true });
out.integrity_check = c.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all().map((r) => r.integrity_check).join("; ");
c.close();
console.log(JSON.stringify(out, null, 2));
