// Seed the BasTrade DB with realistic paper-trading demo data so the dashboard
// has something meaningful to show traders during a walkthrough.
//
// Idempotent: every run wipes the prior demo rows first. Settings + symbols are
// fully replaced; angel_session is left alone (real session, if any, stays).
//
// Usage:
//   bun run scripts/seed-demo.ts                       # default — uses ./data/bastrade.db
//   DB_PATH=./data/demo.db bun run scripts/seed-demo.ts
//
// Safe-by-default: the seeded `webhook_secret` is the literal string
// "demo-secret-change-me" — change it before pointing TradingView at this DB.

import { openDb } from "../src/store/db.ts";
import { config } from "../src/config.ts";

const DB_PATH = config.dbPath;

// ── Knobs ────────────────────────────────────────────────────────────────────
const PAPER_CAPITAL = 1_000_000;       // ₹10L paper budget
const LIVE_CAPITAL  = 500_000;          // ₹5L live cap (unused while global paper is ON)
const DAILY_LOSS    = 10_000;           // ₹10k halt
const MAX_OPEN      = 5;

// Today is read from the system clock so the dashboard's "today" line lights up.
const NOW = new Date();
const TODAY_ISO = isoDate(NOW);          // YYYY-MM-DD

// ── Symbol universe ──────────────────────────────────────────────────────────
// Real-ish reference prices (May 2026 ballpark). Used to compute realistic
// entry/exit prices for the historical trades.
interface SeedSymbol {
  symbol: string;
  qty: number;
  refPrice: number;
  enabled: number;       // 1/0
  paperMode: number;     // 1 = practice
  product: "MIS" | "CNC";
}

const SYMBOLS: SeedSymbol[] = [
  { symbol: "RELIANCE-EQ",   qty: 1, refPrice: 1230, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "INFY-EQ",       qty: 1, refPrice: 1500, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "TCS-EQ",        qty: 1, refPrice: 3400, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "HDFCBANK-EQ",   qty: 2, refPrice: 1700, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "ICICIBANK-EQ",  qty: 2, refPrice: 1100, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "BHARTIARTL-EQ", qty: 2, refPrice: 1500, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "AXISBANK-EQ",   qty: 2, refPrice: 1100, enabled: 1, paperMode: 1, product: "MIS" },
  { symbol: "SBIN-EQ",       qty: 3, refPrice:  750, enabled: 0, paperMode: 1, product: "MIS" }, // disabled — shows the toggle works
];

const STRATEGIES = ["trend-pullback", "breakout", "chained-lr", null] as const;

// ── Deterministic RNG so the demo looks the same across runs ─────────────────
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20260528);
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;
const randInt = (lo: number, hi: number) => Math.floor(rand() * (hi - lo + 1)) + lo;

// ── Date helpers (IST trading days, weekends skipped) ────────────────────────
function isoDate(d: Date): string {
  // YYYY-MM-DD in local time (good enough for demo IST)
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}
function isoDateTime(d: Date): string {
  return d.toISOString();
}
function isWeekend(d: Date): boolean {
  const day = d.getDay();
  return day === 0 || day === 6;
}
function priorTradingDays(count: number): Date[] {
  // The last `count` weekdays strictly BEFORE today.
  const out: Date[] = [];
  const cursor = new Date(NOW);
  cursor.setHours(10, 0, 0, 0);
  cursor.setDate(cursor.getDate() - 1);
  while (out.length < count) {
    if (!isWeekend(cursor)) out.push(new Date(cursor));
    cursor.setDate(cursor.getDate() - 1);
  }
  return out.reverse(); // oldest first
}

// ── Open the DB ──────────────────────────────────────────────────────────────
console.log(`[seed] opening ${DB_PATH}`);
const db = openDb(DB_PATH);

// ── Wipe demo-owned tables (everything except angel_session) ─────────────────
console.log("[seed] wiping prior demo data");
db.exec(`
  DELETE FROM positions;
  DELETE FROM day_state;
  DELETE FROM day_lockout;
  DELETE FROM idempotency;
  DELETE FROM audit_log;
  DELETE FROM paper_orders;
  DELETE FROM symbols;
`);

// ── Settings ─────────────────────────────────────────────────────────────────
console.log("[seed] settings");
db.prepare(
  `INSERT INTO settings (id, kill_switch, max_open_positions, max_daily_loss,
     total_capital, trading_start, trading_end, webhook_secret,
     global_paper_mode, paper_total_capital)
   VALUES (1, 1, ?, ?, ?, '09:15', '15:15', 'demo-secret-change-me', 1, ?)
   ON CONFLICT(id) DO UPDATE SET
     kill_switch = excluded.kill_switch,
     max_open_positions = excluded.max_open_positions,
     max_daily_loss = excluded.max_daily_loss,
     total_capital = excluded.total_capital,
     webhook_secret = excluded.webhook_secret,
     global_paper_mode = excluded.global_paper_mode,
     paper_total_capital = excluded.paper_total_capital`,
).run(MAX_OPEN, DAILY_LOSS, LIVE_CAPITAL, PAPER_CAPITAL);

// ── Symbols ──────────────────────────────────────────────────────────────────
console.log(`[seed] ${SYMBOLS.length} symbols`);
const insSymbol = db.prepare(
  `INSERT INTO symbols (symbol, enabled, product, qty, sl_pct, target_pct,
     band_lower_pct, band_upper_pct, paper_mode, paper_slippage_ticks)
   VALUES (?, ?, ?, ?, 1.0, 2.0, 0.3, 0.3, ?, 1)`,
);
for (const s of SYMBOLS) {
  insSymbol.run(s.symbol, s.enabled, s.product, s.qty, s.paperMode);
}

// ── Historical day_state rows + paper trades ────────────────────────────────
const HISTORY_DAYS = 15;
const history = priorTradingDays(HISTORY_DAYS);

const insPosition = db.prepare(
  `INSERT INTO positions (symbol, qty, product, entry_price, sl_price, target_price,
     sl_pct, target_pct, entry_order_id, sl_order_id, target_order_id,
     status, opened_at, closed_at, exit_reason, pnl, mode, strategy_id)
   VALUES (?, ?, 'MIS', ?, ?, ?, 1.0, 2.0, ?, ?, ?, 'closed', ?, ?, ?, ?, 'paper', ?)`,
);

const insDayState = db.prepare(
  `INSERT INTO day_state (date, realized_pnl, deployed_capital, trades_count,
     halted, capital_confirmed,
     paper_realized_pnl, paper_deployed_capital, paper_trades_count, paper_halted)
   VALUES (?, 0, 0, 0, 0, 1, ?, 0, ?, ?)`,
);

const insAudit = db.prepare(
  `INSERT INTO audit_log (ts, type, payload, decision, reason, latency_ms)
   VALUES (?, ?, ?, ?, ?, ?)`,
);

let totalTrades = 0;
let totalWins = 0;
let totalLosses = 0;
let runningGross = 0;

console.log(`[seed] historical paper trades across ${HISTORY_DAYS} trading days`);
for (const day of history) {
  const dateStr = isoDate(day);
  const tradesToday = randInt(1, 3);
  let dayPnl = 0;
  let dayCount = 0;

  for (let t = 0; t < tradesToday; t++) {
    const sym = pick(SYMBOLS.filter((s) => s.enabled === 1));
    // Open between 09:30 and 13:00 to leave room for SL/target to hit
    const openH = randInt(9, 12);
    const openM = openH === 9 ? randInt(30, 59) : randInt(0, 59);
    const opened = new Date(day);
    opened.setHours(openH, openM, 0, 0);

    // Vary entry around the reference price
    const drift = (rand() - 0.5) * 0.02; // ±1%
    const entry = round2(sym.refPrice * (1 + drift));
    const sl = round2(entry * 0.99);
    const target = round2(entry * 1.02);

    // Outcome: ~58% target hits, ~42% SL hits — looks like a working strategy
    const isWin = rand() < 0.58;
    const exitPrice = isWin ? target : sl;
    const exitReason = isWin ? "target" : "stop_loss";
    const pnl = round2((exitPrice - entry) * sym.qty);
    const closeMin = randInt(15, 180); // 15min–3h hold
    const closed = new Date(opened.getTime() + closeMin * 60_000);

    const orderId = `paper-h-${dateStr}-${t}`;
    insPosition.run(
      sym.symbol, sym.qty,
      entry, sl, target,
      orderId, `${orderId}-sl`, `${orderId}-tg`,
      isoDateTime(opened), isoDateTime(closed), exitReason, pnl,
      pick(STRATEGIES),
    );

    dayPnl += pnl;
    dayCount += 1;
    totalTrades += 1;
    if (isWin) totalWins += 1; else totalLosses += 1;
    runningGross += pnl;
  }

  insDayState.run(dateStr, round2(dayPnl), dayCount, 0);
}

// ── Today's day_state (capital confirmed, paper active) ──────────────────────
console.log(`[seed] today's day_state (${TODAY_ISO})`);
insDayState.run(TODAY_ISO, 0, 0, 0);
// Update today with a small open-position deployment so the Home card isn't 0
const todayDeployment = SYMBOLS[0]!.refPrice * SYMBOLS[0]!.qty + SYMBOLS[3]!.refPrice * SYMBOLS[3]!.qty;
db.prepare(
  `UPDATE day_state SET paper_deployed_capital = ? WHERE date = ?`,
).run(round2(todayDeployment), TODAY_ISO);

// ── Two open paper positions for "today" (so the dashboard shows live activity)
console.log("[seed] 2 open paper positions for today");
const openPositions: { sym: SeedSymbol; strategy: string | null; openedMinAgo: number }[] = [
  { sym: SYMBOLS[0]!, strategy: "trend-pullback", openedMinAgo: 45 }, // RELIANCE
  { sym: SYMBOLS[3]!, strategy: "breakout",       openedMinAgo: 22 }, // HDFCBANK
];
const insOpen = db.prepare(
  `INSERT INTO positions (symbol, qty, product, entry_price, sl_price, target_price,
     sl_pct, target_pct, entry_order_id, sl_order_id, target_order_id,
     status, opened_at, mode, strategy_id)
   VALUES (?, ?, 'MIS', ?, ?, ?, 1.0, 2.0, ?, ?, ?, 'open', ?, 'paper', ?)`,
);
for (let i = 0; i < openPositions.length; i++) {
  const { sym, strategy, openedMinAgo } = openPositions[i]!;
  const entry = round2(sym.refPrice * (1 + (rand() - 0.5) * 0.005));
  const opened = new Date(NOW.getTime() - openedMinAgo * 60_000);
  const orderId = `paper-today-${i}`;
  insOpen.run(
    sym.symbol, sym.qty,
    entry, round2(entry * 0.99), round2(entry * 1.02),
    orderId, `${orderId}-sl`, `${orderId}-tg`,
    isoDateTime(opened), strategy,
  );
}

// ── One symbol stopped-out earlier today (demos the lockout rule) ────────────
console.log("[seed] 1 stopped-out lockout for today (BHARTIARTL-EQ)");
const lockoutSym = SYMBOLS.find((s) => s.symbol === "BHARTIARTL-EQ")!;
const lockoutEntry = round2(lockoutSym.refPrice * 1.003);
const lockoutOpen = new Date(NOW);
lockoutOpen.setHours(9, 45, 0, 0);
const lockoutClose = new Date(NOW);
lockoutClose.setHours(10, 22, 0, 0);
const lockoutPnl = round2((lockoutEntry * 0.99 - lockoutEntry) * lockoutSym.qty);
db.prepare(
  `INSERT INTO positions (symbol, qty, product, entry_price, sl_price, target_price,
     sl_pct, target_pct, entry_order_id, sl_order_id, target_order_id,
     status, opened_at, closed_at, exit_reason, pnl, mode, strategy_id)
   VALUES (?, ?, 'MIS', ?, ?, ?, 1.0, 2.0, 'paper-locked', 'paper-locked-sl', 'paper-locked-tg',
     'closed', ?, ?, 'stop_loss', ?, 'paper', 'chained-lr')`,
).run(
  lockoutSym.symbol, lockoutSym.qty,
  lockoutEntry, round2(lockoutEntry * 0.99), round2(lockoutEntry * 1.02),
  isoDateTime(lockoutOpen), isoDateTime(lockoutClose), lockoutPnl,
);
db.prepare(`INSERT INTO day_lockout (date, symbol) VALUES (?, ?)`).run(TODAY_ISO, lockoutSym.symbol);
db.prepare(`UPDATE day_state SET paper_realized_pnl = ?, paper_trades_count = 1 WHERE date = ?`)
  .run(lockoutPnl, TODAY_ISO);
totalTrades += 1;
totalLosses += 1;
runningGross += lockoutPnl;

// ── Audit log: webhook latencies + a few skip decisions (powers Reports → System)
console.log("[seed] audit log (webhook latencies + skip decisions)");
const auditCount = 60;
for (let i = 0; i < auditCount; i++) {
  const ts = new Date(NOW.getTime() - i * 4 * 60_000);
  const latency = randInt(8, 55);
  insAudit.run(isoDateTime(ts), "webhook", JSON.stringify({ symbol: pick(SYMBOLS).symbol }), "PLACE", null, latency);
}
const skipReasons = [
  ["max_open_positions", "Max open positions reached"],
  ["stopped_out_today",  "Symbol locked out by an earlier stop-loss exit"],
  ["price_band_violation", "Current price drifted outside the signal band"],
  ["already_open",       "Position already open on this symbol"],
  ["outside_hours",      "Signal received outside the trading window"],
];
for (let i = 0; i < 7; i++) {
  const [reason] = pick(skipReasons);
  const ts = new Date(NOW.getTime() - randInt(30, 600) * 60_000);
  insAudit.run(isoDateTime(ts), "decision", null, "SKIP", reason ?? null, randInt(8, 30));
}
// Operator audit trail
insAudit.run(isoDateTime(new Date(NOW.getTime() - 6 * 60_000)),  "capital_confirmed", JSON.stringify({ mode: "paper", amount: PAPER_CAPITAL }), null, null, null);
insAudit.run(isoDateTime(new Date(NOW.getTime() - 200 * 60_000)), "mode_changed", JSON.stringify({ symbol: "RELIANCE-EQ", from: "paper", to: "paper" }), null, null, null);

// ── Summary ──────────────────────────────────────────────────────────────────
console.log("");
console.log("─────────────────────────────────────────────────────────────");
console.log("  Demo seed complete.");
console.log("─────────────────────────────────────────────────────────────");
console.log(`  DB                : ${DB_PATH}`);
console.log(`  Symbols           : ${SYMBOLS.length} (7 enabled, 1 disabled)`);
console.log(`  Closed paper trades: ${totalTrades}  (${totalWins}W / ${totalLosses}L)`);
console.log(`  Gross paper P&L   : ₹${runningGross.toFixed(2)}`);
console.log(`  Open positions    : 2 (RELIANCE, HDFCBANK)`);
console.log(`  Locked out today  : BHARTIARTL-EQ (stop-loss earlier)`);
console.log(`  History window    : ${HISTORY_DAYS} trading days`);
console.log(`  Paper capital     : ₹${PAPER_CAPITAL.toLocaleString("en-IN")}`);
console.log(`  Daily loss limit  : ₹${DAILY_LOSS.toLocaleString("en-IN")}`);
console.log(`  Webhook secret    : demo-secret-change-me   ← change before pointing TradingView!`);
console.log(`  Mode              : global paper mode ON (fail-safe)`);
console.log("─────────────────────────────────────────────────────────────");
console.log("");
console.log("  Next: bun run start  → open http://localhost:8080");
console.log("");

db.close();

// ── Small helpers ────────────────────────────────────────────────────────────
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
