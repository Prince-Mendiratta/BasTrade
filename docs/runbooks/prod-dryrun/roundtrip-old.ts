// Code-only rollback check: reopen a MIGRATED copy with the OLD code (23a91b2) and read it through
// its own repositories; with --write, also write through them (settings, a symbol, a position opened
// and closed, and closing a row the NEW code opened). Secrets redacted.
//   bun roundtrip-old.ts <oldRepo> <copy.db> [--write]
import { Database } from "bun:sqlite";

const [oldRepo, path, flag] = process.argv.slice(2) as [string, string, string | undefined];
const { openDb, closeDb } = await import(`${oldRepo}/src/store/db.ts`);
const R = await import(`${oldRepo}/src/store/repositories.ts`);

const t0 = performance.now();
const db: Database = openDb(path);
const out: Record<string, unknown> = { open_ms: Math.round(performance.now() - t0) };
const { webhookSecret, ...settings } = R.settingsRepo.get(db);
out.settings_old_code = { ...settings, webhookSecret: webhookSecret ? "<redacted: set>" : "<EMPTY>" };
out.futures_settings_old_code = R.futuresSettingsRepo?.get ? R.futuresSettingsRepo.get(db) : "n/a";
out.symbols_old_code = R.symbolsRepo.list(db);
const active = () => {
  try {
    return R.positionsRepo.getActive(db).map((p: Record<string, unknown>) => ({ symbol: p.symbol, qty: p.qty, side: p.side, status: p.status, entryPrice: p.entryPrice, slPrice: p.slPrice, targetPrice: p.targetPrice, mode: p.mode }));
  } catch (e) {
    return { THREW: e instanceof Error ? e.message : String(e) };
  }
};
out.active_positions_old_code = active();
out.positions_raw = db.query("SELECT id, symbol, status, mode, side, exit_reason, order_policy, target_mode, inst_exchange FROM positions ORDER BY id").all();
out.day_state_rows = db.query("SELECT count(*) n FROM day_state").get();

if (flag === "--write") {
  R.settingsRepo.update(db, { maxOpenPositions: 6 });
  R.symbolsRepo.upsert(db, { symbol: "OLDSYM", enabled: true, product: "MIS", qty: 3, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, paperMode: false, allowLong: true, allowShort: false });
  const id = R.positionsRepo.insertOpen(db, { symbol: "OLDSYM", qty: 3, entryPrice: 100, slPrice: 99, targetPrice: 102, product: "MIS", openedAt: new Date("2026-12-07T04:00:00Z"), entryOrderId: "old-e1", slOrderId: "old-s1", targetOrderId: "old-t1", mode: "live", side: "LONG" });
  const id2 = R.positionsRepo.insertOpen(db, { symbol: "OLDSYM", qty: 3, entryPrice: 100, slPrice: 99, targetPrice: 102, product: "MIS", openedAt: new Date("2026-12-07T04:05:00Z"), entryOrderId: "old-e2", slOrderId: "old-s2", targetOrderId: "old-t2", mode: "live", side: "LONG" });
  R.positionsRepo.close(db, id2, "target", 6, new Date("2026-12-07T04:10:00Z"));
  // A row the NEW code opened (limit_sll), closed by the old code.
  const newRow = db.query<{ id: number }, []>("SELECT id FROM positions WHERE order_policy = 'limit_sll' AND status = 'open' ORDER BY id LIMIT 1").get();
  if (newRow) R.positionsRepo.close(db, newRow.id, "stop_loss", -20, new Date("2026-12-07T04:15:00Z"));
  out.wrote = { settings: { maxOpenPositions: 6 }, symbol: "OLDSYM (v2, via old upsert)", opened_by_old: id, opened_and_closed_by_old: id2, new_row_closed_by_old: newRow?.id ?? null };
  out.positions_raw_after_write = db.query("SELECT id, symbol, status, mode, side, exit_reason, pnl, order_policy, target_mode FROM positions ORDER BY id").all();
  out.active_positions_old_code_after_write = active();
  out.symbols_raw_after_write = db.query("SELECT symbol, paper_mode, allow_short, signal_mode, target_mode, sl_points FROM symbols ORDER BY symbol").all();
}
closeDb(db);
const c = new Database(path, { readonly: true });
out.integrity_check = c.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all().map((r) => r.integrity_check).join("; ");
c.close();
console.log(JSON.stringify(out, null, 2));
