// T0b — an in-process mock of the SmartAPI endpoints the live canary touches: login, FULL
// quote, placeOrder / modifyOrder / cancelOrder, getOrderBook, plus the order-update
// WebSocket. Used by `scripts/live-canary.ts --dry-run` and the tests. Never talks to Angel.
//
// The order-update messages follow the SmartAPI "Order Status WebSocket" doc shape as best we
// know it — a status envelope with the order nested under `orderData`:
//   {"user-id": <client code>, "status-code": "200", "order-status": "AB01", "error-message": "",
//    "orderData": { orderid, ordertag, orderstatus, price, quantity, ... }}
// (AB00 connected, AB01 open, AB02 cancelled, AB03 rejected, AB04 modified, AB05 complete).
// That shape is exactly what the first REAL canary run must confirm or correct — today's
// mapOrderUpdate reads top-level fields, so it reads null for these. The fixture pins it.
//
// MCX M0 — MCX futures rows (plus an NCO row and an MCX option sharing the CRUDEOILM name, which
// must never be picked), FULL quotes with the daily band, margin/v1/batch, getPosition and
// getTradeBook. Angel's reading of an MCX `quantity` is a switch (`mcx.qtyUnit`: units | lots; the
// order book and the margin calculator can be set apart), so the margin probe and the canary's
// interlocks are tested against BOTH answers. Order checks per MCX order: an MCX token (an NCO token
// is "invalid symboltoken"), the tick (off-tick → status:false AB1007), the lot multiple (units),
// the band (DPR), and STOPLOSS_LIMIT resting as "trigger pending".

import type { Server, ServerWebSocket } from "bun";
import type { McxFuturesRow } from "./mcx.ts";

export const MOCK_CREDS = {
  apiKey: "mock-api-key-000111",
  clientCode: "M7654321",
  mpin: "246813",
  jwt: "mock-jwt-session-token-abcdef123456",
  feed: "mock-feed-token-0987654321",
} as const;

/** The mock's clock (a Monday inside the canary window); dry runs pin the canary to it too. */
export const MOCK_NOW = new Date("2026-11-30T10:30:00+05:30");

export const MOCK_SCRIP_ROWS: McxFuturesRow[] = [
  { token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000", instrumenttype: "", expiry: "", lotsize: "1" },
  { token: "99926000", symbol: "Nifty 50", name: "NIFTY", exch_seg: "NSE", tick_size: "0.000000", instrumenttype: "AMXIDX", expiry: "", lotsize: "1" },
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", strike: "-1.000000" },
  { token: "54749", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "25JAN2027", lotsize: "65", strike: "-1.000000" },
  { token: "99998", symbol: "0x1NSETESTNIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "5.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "1" },
  // MCX M0 — MCX futures (research 02 §1.3), and two decoys that share the CRUDEOILM name.
  { token: "121800", symbol: "CRUDEOILM17DECFUT", name: "CRUDEOILM", exch_seg: "NCO", tick_size: "100.000000", instrumenttype: "FUTENR", expiry: "17DEC2026", lotsize: "1", strike: "-1.000000" },
  { token: "600001", symbol: "CRUDEOILM16DEC267900CE", name: "CRUDEOILM", exch_seg: "MCX", tick_size: "10.000000", instrumenttype: "OPTFUT", expiry: "16DEC2026", lotsize: "10", strike: "790000.000000" },
  { token: "576265", symbol: "CRUDEOILM18DEC26FUT", name: "CRUDEOILM", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "18DEC2026", lotsize: "10", strike: "0.000000", freeze_qty: "10000" },
  { token: "580378", symbol: "CRUDEOILM19JAN27FUT", name: "CRUDEOILM", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "19JAN2027", lotsize: "10", strike: "0.000000", freeze_qty: "10000" },
  { token: "495213", symbol: "GOLD04DEC26FUT", name: "GOLD", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "04DEC2026", lotsize: "1", strike: "0.000000", freeze_qty: "10" },
  { token: "575011", symbol: "GOLDM04DEC26FUT", name: "GOLDM", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "04DEC2026", lotsize: "100", strike: "0.000000", freeze_qty: "10000" },
  // An underlying with no known point value (tests --point-value).
  { token: "599999", symbol: "MYSTERYOIL18DEC26FUT", name: "MYSTERYOIL", exch_seg: "MCX", tick_size: "100.000000", instrumenttype: "FUTCOM", expiry: "18DEC2026", lotsize: "10", strike: "0.000000", freeze_qty: "10000" },
];

/** The mock's CRUDEOILM near-month contract (the canary / probe default). */
export const MOCK_MCX_TOKEN = "576265";

/** Per MCX token: LTP, previous close (the band is ± bandPct of it) and ₹ margin for ONE lot. */
const MCX_MARKET: Record<string, { ltp: number; prevClose: number; bandPct: number; perLot: number }> = {
  "576265": { ltp: 7961, prevClose: 7900, bandPct: 4, perLot: 8800 },
  "580378": { ltp: 7990, prevClose: 7930, bandPct: 4, perLot: 8850 },
  "495213": { ltp: 129240, prevClose: 129000, bandPct: 3, perLot: 900_000 },
  "575011": { ltp: 128233, prevClose: 128000, bandPct: 3, perLot: 90_000 },
  "599999": { ltp: 7961, prevClose: 7900, bandPct: 4, perLot: 8800 },
};

export interface MockMcxOptions {
  /** CRUDEOILM near month. Default LTP 7961, band 7584–8216 (±4% of 7900). */
  ltp?: number;
  /** null → the quote carries no band at all. */
  lowerCircuit?: number | null;
  upperCircuit?: number;
  /** How Angel reads an MCX `quantity`, for orders AND the margin calculator. Default units. */
  qtyUnit?: "units" | "lots";
  /** Override for orders only. */
  orderQtyUnit?: "units" | "lots";
  /** Override for margin/v1/batch only. */
  marginQtyUnit?: "units" | "lots";
  /** ₹ margin for one CRUDEOILM lot. Default 8800. */
  marginPerLot?: number;
  /** Units: what the margin calculator does with a quantity that is not a whole lot. Default reject. */
  nonMultiple?: "reject" | "prorata" | "roundup";
  /** margin/v1/batch answers status:false. */
  marginFails?: boolean;
  /** margin/v1/batch answers status:false for this product only. */
  marginFailProduct?: "INTRADAY" | "CARRYFORWARD";
  /** INTRADAY margin = the CARRYFORWARD margin ÷ this (broker leverage). Default 1. */
  intradayLeverage?: number;
  /** The calculator ignores the quantity: one lot's margin whatever qty is asked. */
  flatMargin?: boolean;
  /** The CRUDEOILM LTP of each successive quote (called once per quote of that token). */
  ltpSequence?: () => number;
  /** A STOPLOSS_LIMIT is rejected by the exchange (else it rests as "trigger pending"). */
  rejectStopLoss?: boolean;
  /** An off-tick price is accepted (else placeOrder answers status:false AB1007). */
  acceptOffTick?: boolean;
  /** A price outside the band is accepted (else the exchange rejects it). */
  acceptOutOfBand?: boolean;
}

export interface MockAngelOptions {
  equity?: { ltp?: number; lowerCircuit?: number | null; upperCircuit?: number };
  future?: { ltp?: number };
  /** Answer this call with status:false. */
  failOn?: "place" | "modify" | "cancel";
  /** Called while handling placeOrder, with its body (e.g. to simulate SIGINT mid-flow). */
  onPlace?: (body: Record<string, unknown>) => void;
  /** The order fills immediately. */
  fillOnPlace?: boolean;
  /** The exchange rejects the order (e.g. LPP). */
  rejectOnPlace?: boolean;
  /** Acknowledge cancels but leave the order open. */
  ignoreCancel?: boolean;
  /** As ignoreCancel, only for orders whose ordertag matches (e.g. /^BTCANARYS/: the SL-L probe). */
  ignoreCancelTag?: RegExp;
  /** The mock's clock: quotes carry exchFeedTime = now − 2 s. Default MOCK_NOW. */
  now?: () => Date;
  /** MCX M0 — MCX behaviour (see MockMcxOptions). */
  mcx?: MockMcxOptions;
  /** Orders whose ordertag matches fill on placement (e.g. /^BTCANARYS/ fills only the SL-L). */
  fillTag?: RegExp;
  /** getPosition rows (default data:null — no positions). */
  positions?: Record<string, unknown>[];
  /** getTradeBook rows (default data:null). */
  trades?: Record<string, unknown>[];
  /**
   * Per placeOrder: answer status:false (`restFail`), or accept and reject in the book
   * (`rejectText`); null = the normal rules. Applied before every other rule.
   */
  orderRule?: (body: Record<string, unknown>) => { restFail?: { message: string; errorcode: string }; rejectText?: string } | null;
}

interface MockOrder {
  variety: string;
  ordertype: string;
  producttype: string;
  duration: string;
  price: number;
  quantity: string;
  tradingsymbol: string;
  symboltoken: string;
  exchange: string;
  transactiontype: string;
  ordertag: string;
  orderid: string;
  uniqueorderid: string;
  orderstatus: string;
  status: string;
  text: string;
  filledshares: string;
  unfilledshares: string;
  averageprice: number;
  updatetime: string;
  exchtime: string;
  exchorderupdatetime: string;
  /** MCX rows carry these (Angel's order book has them for derivatives). */
  triggerprice?: number;
  symbolname?: string;
  lotsize?: string;
  instrumenttype?: string;
  expirydate?: string;
}

export interface MockAngel {
  restUrl: string;
  orderUpdateUrl: string;
  requests: { path: string; body: Record<string, unknown>; headers: Record<string, string> }[];
  equity: { ltp: number; lowerCircuit: number | null; upperCircuit: number; token: string; tradingsymbol: string };
  future: { ltp: number; token: string; tradingsymbol: string };
  /** The CRUDEOILM near month as quoted (band: false → the quote carries no circuits). */
  mcx: { ltp: number; lowerCircuit: number; upperCircuit: number; band: boolean; token: string; tradingsymbol: string; lotSize: number };
  scripRows: McxFuturesRow[];
  orders: Map<string, MockOrder>;
  close(): void;
}

const ok = (data: unknown): Response => Response.json({ status: true, message: "SUCCESS", errorcode: "", data });
const fail = (message: string, errorcode: string): Response => Response.json({ status: false, message, errorcode, data: null });

function angelTime(d = new Date()): string {
  // "30-Nov-2026 10:30:00" in IST (SmartAPI's wall-clock format).
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][ist.getUTCMonth()]!;
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(ist.getUTCDate())}-${mon}-${ist.getUTCFullYear()} ${p(ist.getUTCHours())}:${p(ist.getUTCMinutes())}:${p(ist.getUTCSeconds())}`;
}

export async function startMockAngel(opts: MockAngelOptions = {}): Promise<MockAngel> {
  const equity = {
    ltp: opts.equity?.ltp ?? 800,
    lowerCircuit: opts.equity?.lowerCircuit === undefined ? 640 : opts.equity.lowerCircuit,
    upperCircuit: opts.equity?.upperCircuit ?? 960,
    token: "3045",
    tradingsymbol: "SBIN-EQ",
  };
  const future = { ltp: opts.future?.ltp ?? 26100, token: "58875", tradingsymbol: "NIFTY29DEC26FUT" };
  const mo = opts.mcx ?? {};
  const base = MCX_MARKET[MOCK_MCX_TOKEN]!;
  const mcx = {
    ltp: mo.ltp ?? base.ltp,
    lowerCircuit: mo.lowerCircuit === null ? 0 : (mo.lowerCircuit ?? Math.round(base.prevClose * (1 - base.bandPct / 100))),
    upperCircuit: mo.upperCircuit ?? Math.round(base.prevClose * (1 + base.bandPct / 100)),
    band: mo.lowerCircuit !== null,
    token: MOCK_MCX_TOKEN,
    tradingsymbol: "CRUDEOILM18DEC26FUT",
    lotSize: 10,
  };
  const orderUnit = mo.orderQtyUnit ?? mo.qtyUnit ?? "units";
  const marginUnit = mo.marginQtyUnit ?? mo.qtyUnit ?? "units";
  const mcxRows = new Map(MOCK_SCRIP_ROWS.filter((r) => r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM").map((r) => [r.token, r]));
  /** LTP and band of an MCX token as the mock quotes it. */
  const mcxQuote = (t: string): { ltp: number; lc: number; uc: number; band: boolean } | null => {
    if (t === MOCK_MCX_TOKEN) return { ltp: mcx.ltp, lc: mcx.lowerCircuit, uc: mcx.upperCircuit, band: mcx.band };
    return marketQuote(t);
  };
  /** As mcxQuote, but advances ltpSequence: call it once per quote served. */
  const servedQuote = (t: string): { ltp: number; lc: number; uc: number; band: boolean } | null => {
    if (t === MOCK_MCX_TOKEN && mo.ltpSequence) mcx.ltp = mo.ltpSequence();
    return mcxQuote(t);
  };
  const marketQuote = (t: string): { ltp: number; lc: number; uc: number; band: boolean } | null => {
    const m = MCX_MARKET[t];
    if (!m) return null;
    return { ltp: m.ltp, lc: Math.round(m.prevClose * (1 - m.bandPct / 100)), uc: Math.round(m.prevClose * (1 + m.bandPct / 100)), band: true };
  };
  const perLotOf = (t: string): number | undefined => (t === MOCK_MCX_TOKEN ? (mo.marginPerLot ?? base.perLot) : MCX_MARKET[t]?.perLot);
  const requests: MockAngel["requests"] = [];
  const orders = new Map<string, MockOrder>();
  const sockets = new Set<ServerWebSocket<{ clientCode: string }>>();
  let nextId = 0;
  const now = opts.now ?? (() => MOCK_NOW);

  function push(code: string, o: MockOrder | null): void {
    for (const ws of sockets) {
      ws.send(
        JSON.stringify({
          "user-id": ws.data.clientCode,
          "status-code": "200",
          "order-status": code,
          "error-message": "",
          orderData: o ?? {},
        }),
      );
    }
  }

  function authed(req: Request): boolean {
    return (req.headers.get("authorization") ?? "") === `Bearer ${MOCK_CREDS.jwt}` && req.headers.get("x-privatekey") === MOCK_CREDS.apiKey;
  }

  const server: Server<{ clientCode: string }> = Bun.serve<{ clientCode: string }>({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/smart-order-update") {
        const ok1 = req.headers.get("authorization") === `Bearer ${MOCK_CREDS.jwt}`;
        if (ok1 && srv.upgrade(req, { data: { clientCode: req.headers.get("x-client-code") ?? "" } })) return undefined;
        return new Response("unauthorized", { status: 401 });
      }
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k] = v;
      });
      requests.push({ path: url.pathname, body, headers });
      const p = url.pathname;

      if (p.endsWith("/loginByPassword")) {
        if (body.clientcode !== MOCK_CREDS.clientCode || body.password !== MOCK_CREDS.mpin) return fail("Invalid credentials", "AB1007");
        return ok({ jwtToken: MOCK_CREDS.jwt, refreshToken: "mock-refresh-token-xyz", feedToken: MOCK_CREDS.feed });
      }
      if (!authed(req)) return fail("Invalid Token", "AG8001");

      if (p.endsWith("/market/v1/quote/") || p.endsWith("/market/v1/quote")) {
        const ex = (body.exchangeTokens ?? {}) as Record<string, string[]>;
        const fetched: Record<string, unknown>[] = [];
        for (const [exchange, tokens] of Object.entries(ex)) {
          for (const t of tokens) {
            if (t === equity.token) {
              fetched.push({
                exchange,
                exchFeedTime: angelTime(new Date(now().getTime() - 2000)),
                tradingSymbol: equity.tradingsymbol,
                symbolToken: t,
                ltp: equity.ltp,
                open: equity.ltp,
                high: equity.ltp,
                low: equity.ltp,
                close: equity.ltp,
                ...(equity.lowerCircuit !== null ? { lowerCircuit: equity.lowerCircuit, upperCircuit: equity.upperCircuit } : {}),
              });
            } else if (t === future.token) {
              fetched.push({ exchange, exchFeedTime: angelTime(new Date(now().getTime() - 2000)), tradingSymbol: future.tradingsymbol, symbolToken: t, ltp: future.ltp, opnInterest: 15_000_000, lowerCircuit: Math.round(future.ltp * 0.9), upperCircuit: Math.round(future.ltp * 1.1) });
            } else if (exchange === "MCX" && mcxRows.has(t)) {
              const q = servedQuote(t)!;
              fetched.push({
                exchange,
                exchFeedTime: angelTime(new Date(now().getTime() - 2000)),
                tradingSymbol: mcxRows.get(t)!.symbol,
                symbolToken: t,
                ltp: q.ltp,
                open: q.ltp,
                high: q.ltp,
                low: q.ltp,
                close: q.ltp,
                opnInterest: 12_000,
                ...(q.band ? { lowerCircuit: q.lc, upperCircuit: q.uc } : {}),
              });
            }
          }
        }
        return ok({ fetched, unfetched: [] });
      }

      if (p.endsWith("/placeOrder")) {
        opts.onPlace?.(body);
        if (opts.failOn === "place") return fail("Order placement failed (mock)", "AB2000");
        // MCX M0 — validate an MCX order the way Angel / the exchange would.
        let mcxStatus: "open" | "rejected" | "trigger pending" | null = null;
        let mcxText = "";
        const rule = opts.orderRule?.(body) ?? null;
        if (rule?.restFail) return fail(rule.restFail.message, rule.restFail.errorcode);
        const mcxRow = body.exchange === "MCX" ? mcxRows.get(String(body.symboltoken ?? "")) : undefined;
        if (body.exchange === "MCX") {
          if (!mcxRow) return fail("Invalid symboltoken (mock: not an MCX futures token)", "AB1019");
          const tick = Number(mcxRow.tick_size) / 100;
          const px = Number(body.price);
          if (!mo.acceptOffTick && Math.abs(px / tick - Math.round(px / tick)) > 1e-9) return fail("Invalid Price (mock: not a multiple of the tick)", "AB1007");
          const q = mcxQuote(mcxRow.token)!;
          const lot = Number(mcxRow.lotsize);
          const qn = Number(body.quantity);
          mcxStatus = "open";
          if (rule?.rejectText) {
            mcxStatus = "rejected";
            mcxText = rule.rejectText;
          } else if (orderUnit === "units" && qn % lot !== 0) {
            mcxStatus = "rejected";
            mcxText = "RMS:Rule: Quantity should be multiple of lot size (mock)";
          } else if (q.band && !mo.acceptOutOfBand && (px < q.lc || px > q.uc)) {
            mcxStatus = "rejected";
            mcxText = "RMS:Rule: Price outside the daily price range (DPR) (mock)";
          } else if (String(body.ordertype) === "STOPLOSS_LIMIT") {
            mcxStatus = mo.rejectStopLoss ? "rejected" : "trigger pending";
            if (mo.rejectStopLoss) mcxText = "RMS:Rule: STOPLOSS_LIMIT not allowed for this segment (mock)";
          }
        } else if (rule?.rejectText) {
          // NSE / NFO: accepted, then rejected in the book with this text.
          mcxStatus = "rejected";
          mcxText = rule.rejectText;
        } else if (String(body.ordertype) === "STOPLOSS_LIMIT") {
          // NSE / NFO: a stop-limit rests untriggered (the equity SL-L probe).
          mcxStatus = "trigger pending";
        }
        nextId += 1;
        const id = `26113000000${String(nextId).padStart(4, "0")}`;
        let status: string = opts.fillOnPlace ? "complete" : opts.rejectOnPlace ? "rejected" : (mcxStatus ?? "open");
        if (opts.fillTag?.test(String(body.ordertag ?? "")) && (status === "open" || status === "trigger pending")) status = "complete";
        const o: MockOrder = {
          variety: String(body.variety ?? "NORMAL"),
          ordertype: String(body.ordertype ?? ""),
          producttype: String(body.producttype ?? ""),
          duration: String(body.duration ?? "DAY"),
          price: Number(body.price),
          quantity: String(body.quantity ?? ""),
          tradingsymbol: String(body.tradingsymbol ?? ""),
          symboltoken: String(body.symboltoken ?? ""),
          exchange: String(body.exchange ?? ""),
          transactiontype: String(body.transactiontype ?? ""),
          ordertag: String(body.ordertag ?? ""),
          orderid: id,
          uniqueorderid: `mock-uniq-${id}`,
          orderstatus: status,
          status,
          text: opts.rejectOnPlace ? "RMS:Rule: LPP check failed (mock)" : status === "rejected" ? mcxText : "",
          filledshares: status === "complete" ? String(body.quantity ?? "0") : "0",
          unfilledshares: status === "complete" ? "0" : String(body.quantity ?? "0"),
          averageprice: status === "complete" ? Number(body.price) : 0,
          updatetime: angelTime(),
          exchtime: angelTime(),
          exchorderupdatetime: angelTime(),
          ...(body.triggerprice !== undefined && !mcxRow ? { triggerprice: Number(body.triggerprice) } : {}),
          ...(mcxRow
            ? {
                triggerprice: Number(body.triggerprice ?? 0),
                symbolname: mcxRow.name,
                lotsize: String(mcxRow.lotsize),
                instrumenttype: String(mcxRow.instrumenttype),
                expirydate: String(mcxRow.expiry),
              }
            : {}),
        };
        orders.set(id, o);
        push(status === "complete" ? "AB05" : status === "rejected" ? "AB03" : "AB01", o);
        return ok({ script: o.tradingsymbol, orderid: id, uniqueorderid: o.uniqueorderid });
      }

      if (p.endsWith("/modifyOrder")) {
        if (opts.failOn === "modify") return fail("Order modification failed (mock)", "AB2001");
        const o = orders.get(String(body.orderid));
        if (!o) return fail("Order not found", "AB2002");
        o.price = Number(body.price);
        o.updatetime = angelTime();
        push("AB04", o);
        return ok({ orderid: o.orderid, uniqueorderid: o.uniqueorderid });
      }

      if (p.endsWith("/cancelOrder")) {
        if (opts.failOn === "cancel") return fail("Order cancellation failed (mock)", "AB2003");
        const o = orders.get(String(body.orderid));
        if (!o) return fail("Order not found", "AB2002");
        const ignored = opts.ignoreCancel || (opts.ignoreCancelTag?.test(o.ordertag) ?? false);
        if (!ignored && (o.orderstatus === "open" || o.orderstatus === "trigger pending")) {
          o.orderstatus = "cancelled";
          o.status = "cancelled";
          o.updatetime = angelTime();
          push("AB02", o);
        }
        return ok({ orderid: o.orderid, uniqueorderid: o.uniqueorderid });
      }

      if (p.endsWith("/getOrderBook")) {
        return ok(orders.size === 0 ? null : [...orders.values()].map((o) => ({ ...o })));
      }

      if (p.endsWith("/getPosition")) return ok(opts.positions ?? null);
      if (p.endsWith("/getTradeBook")) return ok(opts.trades ?? null);

      // MCX M0 — margin/v1/batch: Σ over positions of the margin for `qty` in the configured unit.
      if (p.endsWith("/margin/v1/batch")) {
        if (mo.marginFails) return fail("Margin calculation failed (mock)", "AB9000");
        const positions = Array.isArray(body.positions) ? (body.positions as Record<string, unknown>[]) : [];
        let total = 0;
        for (const pos of positions) {
          if (mo.marginFailProduct && pos.productType === mo.marginFailProduct) return fail("Margin calculation failed (mock)", "AB9000");
          const row = mcxRows.get(String(pos.token ?? ""));
          const perLot = perLotOf(String(pos.token ?? ""));
          if (pos.exchange !== "MCX" || !row || perLot === undefined) return fail("Invalid token (mock)", "AB1019");
          const L = Number(row.lotsize);
          const q = Number(pos.qty);
          const lev = pos.productType === "INTRADAY" ? (mo.intradayLeverage ?? 1) : 1;
          if (!(q > 0)) return fail("Invalid quantity (mock)", "AB4036");
          if (mo.flatMargin) total += perLot / lev;
          else if (marginUnit === "lots") total += (perLot * q) / lev;
          else if (q % L === 0) total += (perLot * q) / L / lev;
          else if ((mo.nonMultiple ?? "reject") === "reject") return fail("Quantity should be multiple of lot size (mock)", "AB4036");
          else if (mo.nonMultiple === "prorata") total += (perLot * q) / L / lev;
          else total += (perLot * Math.ceil(q / L)) / lev;
        }
        const t = Math.round(total * 100) / 100;
        return ok({
          totalMarginRequired: t,
          marginComponents: { netPremium: 0, spanMargin: Math.round(t * 0.8 * 100) / 100, marginBenefit: 0, deliveryMargin: 0, nonNFOMargin: 0, totOptionsPremium: 0 },
        });
      }

      return fail("unmocked endpoint", "AB9999");
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        push("AB00", null);
      },
      close(ws) {
        sockets.delete(ws);
      },
      message() {
        /* the client only sends keepalives */
      },
    },
  });

  return {
    restUrl: `http://127.0.0.1:${server.port}`,
    orderUpdateUrl: `ws://127.0.0.1:${server.port}/smart-order-update`,
    requests,
    equity,
    future,
    mcx,
    scripRows: MOCK_SCRIP_ROWS,
    orders,
    close() {
      for (const ws of sockets) ws.close();
      sockets.clear();
      server.stop(true);
    },
  };
}
