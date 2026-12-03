// The REAL BasTrade core for the futures Playwright stack (run with bun by
// playwright.futures.config.ts). It is wired by wireApp — the production wiring — on a THROWAWAY
// sqlite file in the OS temp dir, against the hermetic mock SmartAPI on an OS-picked loopback port.
// It never talks to Angel and never opens the production DB. Background loops (supervisor, feeds,
// session auto-mint) are NOT started: the seeded rows stay exactly as seeded.
//
// Seeds: futures OFF (no futures settings), a NIFTY contract ~4 weeks out (+ BANKNIFTY), a paper
// FUT symbol, two open paper NIFTY/BANKNIFTY positions (stop working / act by hand), a BANKNIFTY
// futures lockout, today's Angel session (so the margin cache prices NIFTY from the mock).

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { wireApp } from "../../../src/bootstrap.ts";
import { buildResolver, type ScripMasterRow } from "../../../src/broker/instruments.ts";
import { MockSmartApi } from "../../../src/sim/mockSmartApi.ts";
import { angelSessionRepo, lockoutRepo, settingsRepo, symbolsRepo } from "../../../src/store/repositories.ts";
import { istDate } from "../../../src/util/calendar.ts";

const PORT = Number(process.env.E2E_F_CORE_PORT ?? "47616");
const PASSWORD = process.env.CORE_DASHBOARD_PASSWORD ?? "e2e-futures-core-password";
if (!Number.isInteger(PORT) || [80, 443, 3000, 8080, 8787].includes(PORT)) {
  console.error(`real-core: refusing port ${PORT}`);
  process.exit(1);
}
if (process.env.BASTRADE_INSTANCE !== "test") {
  console.error("real-core: BASTRADE_INSTANCE must be 'test'");
  process.exit(1);
}

// Temp dirs are TAGGED: an owner file names this launcher and its pid. A sweep removes only dirs that
// carry that tag AND whose launcher is gone (a crashed run) — never anything else in the temp dir.
const PREFIX = "bastrade-f6-e2e-";
const OWNER = "f6-real-core.owner.json";
const TOOL = "bastrade-web-e2e-futures-real-core";
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
for (const name of readdirSync(tmpdir())) {
  if (!name.startsWith(PREFIX)) continue;
  const owner = join(tmpdir(), name, OWNER);
  if (!existsSync(owner)) continue;
  try {
    const o = JSON.parse(readFileSync(owner, "utf8")) as { tool?: string; pid?: number };
    if (o.tool === TOOL && typeof o.pid === "number" && !alive(o.pid)) rmSync(join(tmpdir(), name), { recursive: true, force: true });
  } catch {
    /* not ours / unreadable: leave it */
  }
}
const dir = mkdtempSync(join(tmpdir(), PREFIX));
writeFileSync(join(dir, OWNER), JSON.stringify({ tool: TOOL, pid: process.pid, startedAt: new Date().toISOString() }));
const dbPath = join(dir, "core.db");
if (!resolve(dbPath).startsWith(resolve(tmpdir())) || dbPath.includes("BasTrade/data")) {
  console.error(`real-core: refusing DB path ${dbPath}`);
  process.exit(1);
}

// A NIFTY / BANKNIFTY contract ~4 weeks out, so the stack never depends on today's date.
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const exp = new Date(Date.now() + 28 * 86_400_000);
const dd = String(exp.getUTCDate()).padStart(2, "0");
const mmm = MONTHS[exp.getUTCMonth()]!;
const yyyy = String(exp.getUTCFullYear());
const fut = (token: string, name: string, lot: string, tick: string, freeze: string): ScripMasterRow => ({
  token,
  symbol: `${name}${dd}${mmm}${yyyy.slice(2)}FUT`,
  name,
  exch_seg: "NFO",
  tick_size: tick,
  expiry: `${dd}${mmm}${yyyy}`,
  lotsize: lot,
  instrumenttype: "FUTIDX",
  strike: "-1.000000",
  freeze_qty: freeze,
});
const ROWS: ScripMasterRow[] = [
  { token: "2885", symbol: "RELIANCE-EQ", name: "RELIANCE", exch_seg: "NSE", tick_size: "5.000000", expiry: "", strike: "-1.000000", lotsize: "1", instrumenttype: "" },
  fut("58875", "NIFTY", "65", "10.000000", "1801"),
  fut("58872", "BANKNIFTY", "30", "20.000000", "901"),
];
const NIFTY_SYM = ROWS[1]!.symbol;
const BNF_SYM = ROWS[2]!.symbol;
const expiryIso = `${yyyy}-${String(exp.getUTCMonth() + 1).padStart(2, "0")}-${dd}`;

const api = new MockSmartApi();
const restBaseUrl = api.start();
api.marginPerUnit.set("58875", 2_923.08); // ≈ ₹1,90,000 per NIFTY lot

const w = wireApp({
  dbPath,
  auth: { password: PASSWORD, sessionSecret: "f6-e2e-session-secret-f6-e2e-session-secret" },
  angel: { apiKey: "k", clientCode: "c", mpin: "1", totpSecret: "JBSWY3DPEHPK3PXP", restBaseUrl, wsUrl: "ws://127.0.0.1:9" },
  resolver: buildResolver(ROWS, ["NSE", "NFO"]),
  futMarginFallbackPct: 15,
});
const db = w.db;
const now = new Date();
const today = istDate(now);

settingsRepo.update(db, { webhookSecret: "f6-e2e-secret", maxDailyLoss: 10_000, globalPaperMode: true });
angelSessionRepo.set(db, { jwtToken: "sim-jwt-token-0001", feedToken: "sim-feed-token-0001", generatedAt: now.toISOString() });
symbolsRepo.upsert(db, {
  symbol: "NIFTY1!", enabled: true, product: "MIS", qty: 0, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1,
  paperMode: true, kind: "FUT", underlying: "NIFTY", lots: 2, bandRef: "chart_contract", exitMode: "pct",
});
lockoutRepo.add(db, today, "FUT:BANKNIFTY");

function insertPosition(row: Record<string, string | number | null>): void {
  const cols = Object.keys(row);
  db.query(`INSERT INTO positions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...Object.values(row));
}
const opened = new Date(now.getTime() - 20 * 60_000).toISOString();
insertPosition({
  symbol: "NIFTY1!", qty: 130, entry_price: 25_700, sl_price: 25_443, target_price: 26_214, product: "MIS", status: "open", opened_at: opened,
  mode: "paper", side: "LONG", sl_order_id: "E2E-SL-1", target_order_id: "E2E-T-1",
  inst_kind: "FUT", inst_underlying: "NIFTY", inst_exchange: "NFO", inst_token: "58875", inst_tradingsymbol: NIFTY_SYM, inst_expiry: expiryIso,
  inst_lot_size: 65, inst_tick_size: 0.1, capital_charge: 380_000, risk_at_stop: 33_410,
});
insertPosition({
  symbol: "BNF1!", qty: 30, entry_price: 52_000, sl_price: 52_520, target_price: 50_960, product: "MIS", status: "open", opened_at: opened,
  mode: "paper", side: "SHORT", sl_order_id: "E2E-SL-2", target_order_id: "E2E-T-2", stop_gap_flattens: 3, stop_reprices: 3,
  inst_kind: "FUT", inst_underlying: "BANKNIFTY", inst_exchange: "NFO", inst_token: "58872", inst_tradingsymbol: BNF_SYM, inst_expiry: expiryIso,
  inst_lot_size: 30, inst_tick_size: 0.2, capital_charge: 170_000, risk_at_stop: 15_600,
});

// MCX M8 — an open evening MCX paper position (GOLDM 1 lot = 100 g at ₹1,30,000 per 10 g; ₹0.1 per point
// per unit of quantity) and an MCX lockout, for e2e/futures/mcx.spec.ts. MCX itself stays off (gate 1).
insertPosition({
  symbol: "MCX:GOLDM1!", qty: 100, entry_price: 130_000, sl_price: 128_700, target_price: 132_600, product: "MIS", status: "open", opened_at: opened,
  mode: "paper", side: "LONG", sl_order_id: "E2E-SL-3", target_order_id: "E2E-T-3",
  inst_kind: "FUT", inst_underlying: "GOLDM", inst_exchange: "MCX", inst_token: "578779", inst_tradingsymbol: "GOLDM05JAN27FUT", inst_expiry: "2027-01-05",
  inst_lot_size: 100, inst_tick_size: 1, inst_qty_unit: "units", inst_point_value: 0.1, capital_charge: 90_000, risk_at_stop: 13_000,
});
lockoutRepo.add(db, today, "FUT:MCX:CRUDEOIL");

// The warm-feed LTPs the routes read (no socket: an in-memory source).
const px = new Map([["NFO:58875", 25_800], ["MCX:578779", 130_100]]);
const src = {
  getLtp: (l: string) => {
    const v = px.get(l);
    if (v === undefined) throw new Error(`no ltp for ${l}`);
    return v;
  },
  onTick: () => () => {},
};
w.live.setLtpSource(src);
w.paper.setLtpSource(src);
await w.margins.refresh();

const server = Bun.serve({ port: PORT, hostname: "127.0.0.1", fetch: (req) => w.app.fetch(req) });
console.log(`real-core (f6 e2e) listening on http://127.0.0.1:${server.port} — db ${dbPath}; margin NIFTY=${w.margins.get({ exchange: "NFO", token: "58875" } as never)?.perLot ?? "none"}`);

function shutdown(): void {
  try {
    server.stop(true);
    api.stop();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
