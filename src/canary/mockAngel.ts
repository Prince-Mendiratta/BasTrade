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

import type { Server, ServerWebSocket } from "bun";
import type { FuturesMasterRow } from "../broker/futuresContracts.ts";

export const MOCK_CREDS = {
  apiKey: "mock-api-key-000111",
  clientCode: "M7654321",
  mpin: "246813",
  jwt: "mock-jwt-session-token-abcdef123456",
  feed: "mock-feed-token-0987654321",
} as const;

/** The mock's clock (a Monday inside the canary window); dry runs pin the canary to it too. */
export const MOCK_NOW = new Date("2026-11-30T10:30:00+05:30");

export const MOCK_SCRIP_ROWS: FuturesMasterRow[] = [
  { token: "3045", symbol: "SBIN-EQ", name: "SBIN", exch_seg: "NSE", tick_size: "5.000000", instrumenttype: "", expiry: "", lotsize: "1" },
  { token: "99926000", symbol: "Nifty 50", name: "NIFTY", exch_seg: "NSE", tick_size: "0.000000", instrumenttype: "AMXIDX", expiry: "", lotsize: "1" },
  { token: "58875", symbol: "NIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "65", strike: "-1.000000" },
  { token: "54749", symbol: "NIFTY25JAN27FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "10.000000", instrumenttype: "FUTIDX", expiry: "25JAN2027", lotsize: "65", strike: "-1.000000" },
  { token: "99998", symbol: "0x1NSETESTNIFTY29DEC26FUT", name: "NIFTY", exch_seg: "NFO", tick_size: "5.000000", instrumenttype: "FUTIDX", expiry: "29DEC2026", lotsize: "1" },
];

export interface MockAngelOptions {
  equity?: { ltp?: number; lowerCircuit?: number | null; upperCircuit?: number };
  future?: { ltp?: number };
  /** Answer this call with status:false. */
  failOn?: "place" | "modify" | "cancel";
  /** Called while handling placeOrder (e.g. to simulate SIGINT mid-flow). */
  onPlace?: () => void;
  /** The order fills immediately. */
  fillOnPlace?: boolean;
  /** The exchange rejects the order (e.g. LPP). */
  rejectOnPlace?: boolean;
  /** Acknowledge cancels but leave the order open. */
  ignoreCancel?: boolean;
  /** The mock's clock: quotes carry exchFeedTime = now − 2 s. Default MOCK_NOW. */
  now?: () => Date;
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
}

export interface MockAngel {
  restUrl: string;
  orderUpdateUrl: string;
  requests: { path: string; body: Record<string, unknown>; headers: Record<string, string> }[];
  equity: { ltp: number; lowerCircuit: number | null; upperCircuit: number; token: string; tradingsymbol: string };
  future: { ltp: number; token: string; tradingsymbol: string };
  scripRows: FuturesMasterRow[];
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
            }
          }
        }
        return ok({ fetched, unfetched: [] });
      }

      if (p.endsWith("/placeOrder")) {
        opts.onPlace?.();
        if (opts.failOn === "place") return fail("Order placement failed (mock)", "AB2000");
        nextId += 1;
        const id = `26113000000${String(nextId).padStart(4, "0")}`;
        const status = opts.fillOnPlace ? "complete" : opts.rejectOnPlace ? "rejected" : "open";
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
          text: opts.rejectOnPlace ? "RMS:Rule: LPP check failed (mock)" : "",
          filledshares: status === "complete" ? String(body.quantity ?? "0") : "0",
          unfilledshares: status === "complete" ? "0" : String(body.quantity ?? "0"),
          averageprice: status === "complete" ? Number(body.price) : 0,
          updatetime: angelTime(),
          exchtime: angelTime(),
          exchorderupdatetime: angelTime(),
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
        if (!opts.ignoreCancel && o.orderstatus === "open") {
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
    scripRows: MOCK_SCRIP_ROWS,
    orders,
    close() {
      for (const ws of sockets) ws.close();
      sockets.clear();
      server.stop(true);
    },
  };
}
