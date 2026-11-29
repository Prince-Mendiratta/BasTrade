// A stateful, hermetic mock of the SmartAPI order REST surface for the restart / chaos drills
// (audit 05 §6). Bun.serve on an OS-picked port (port 0) — never a fixed port, never Angel.
//
// It keeps a real order book: placeOrder (with ordertag), modifyOrder, cancelOrder,
// getOrderBook, getTradeBook, getPosition (net from fills), getHolding. Test controls:
//   fill(orderId, price, qty?)      — the exchange executes (silently: no push)
//   faultNextPlace(kind, opts)      — "slow" (respond after a delay → client TIMEOUT) or
//                                     "drop" (accept, then break the response body → NETWORK)
//   onPlaced(cb)                    — called after an order is accepted, BEFORE the response is
//                                     sent (to push a fill ahead of the REST response, K7)

export interface MockOrder {
  orderid: string;
  ordertag: string | undefined;
  tradingsymbol: string;
  symbolname: string;
  symboltoken: string;
  exchange: string;
  transactiontype: "BUY" | "SELL";
  ordertype: string;
  variety: string;
  producttype: string;
  quantity: number;
  price: number;
  triggerprice: number;
  status: "open" | "complete" | "cancelled" | "rejected";
  filled: number;
  avg: number;
}

export interface MockTrade {
  orderid: string;
  ordertag: string | undefined;
  tradingsymbol: string;
  symbolname: string;
  transactiontype: "BUY" | "SELL";
  producttype: string;
  fillsize: number;
  fillprice: number;
}

const ok = (data: unknown): Response => Response.json({ status: true, message: "SUCCESS", errorcode: "", data });

export class MockSmartApi {
  readonly orders: MockOrder[] = [];
  readonly trades: MockTrade[] = [];
  readonly hits: { path: string; body: Record<string, unknown> }[] = [];
  private server!: ReturnType<typeof Bun.serve>;
  private seq = 0;
  private placeFault: { kind: "slow" | "drop"; delayMs: number } | null = null;
  private placedHook: ((o: MockOrder) => Promise<void>) | null = null;

  start(): string {
    this.server = Bun.serve({ port: 0, fetch: (req) => this.handle(req) });
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  // ── controls ────────────────────────────────────────────────────────────────

  fill(orderid: string, price: number, qty?: number): void {
    const o = this.get(orderid);
    const q = Math.min(qty ?? o.quantity - o.filled, o.quantity - o.filled);
    o.avg = (o.avg * o.filled + price * q) / (o.filled + q);
    o.filled += q;
    if (o.filled >= o.quantity) o.status = "complete";
    this.trades.push({
      orderid: o.orderid, ordertag: o.ordertag, tradingsymbol: o.tradingsymbol, symbolname: o.symbolname,
      transactiontype: o.transactiontype, producttype: o.producttype, fillsize: q, fillprice: price,
    });
  }

  faultNextPlace(kind: "slow" | "drop", delayMs = 500): void {
    this.placeFault = { kind, delayMs };
  }

  onPlaced(cb: ((o: MockOrder) => Promise<void>) | null): void {
    this.placedHook = cb;
  }

  get(orderid: string): MockOrder {
    const o = this.orders.find((x) => x.orderid === orderid);
    if (!o) throw new Error(`mock: no order ${orderid}`);
    return o;
  }

  working(): MockOrder[] {
    return this.orders.filter((o) => o.status === "open");
  }

  /** Net quantity per (symbol, product) from executions: + bought, − sold. */
  net(): Map<string, { symbol: string; token: string; product: string; qty: number }> {
    const m = new Map<string, { symbol: string; token: string; product: string; qty: number }>();
    for (const t of this.trades) {
      const o = this.get(t.orderid);
      const key = `${t.symbolname}|${t.producttype}`;
      const cur = m.get(key) ?? { symbol: t.symbolname, token: o.symboltoken, product: t.producttype, qty: 0 };
      cur.qty += t.transactiontype === "BUY" ? t.fillsize : -t.fillsize;
      m.set(key, cur);
    }
    return m;
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    this.hits.push({ path, body });
    const name = path.slice(path.lastIndexOf("/") + 1);
    switch (name) {
      case "placeOrder":
        return this.place(body);
      case "modifyOrder": {
        const o = this.get(String(body.orderid));
        if (o.status !== "open") return Response.json({ status: false, message: "not open", errorcode: "AB4009", data: null });
        o.quantity = Number(body.quantity);
        o.price = Number(body.price);
        o.triggerprice = Number(body.triggerprice);
        return ok({ orderid: o.orderid });
      }
      case "cancelOrder": {
        const o = this.orders.find((x) => x.orderid === String(body.orderid));
        if (!o || o.status !== "open") return Response.json({ status: false, message: "not open", errorcode: "AB4009", data: null });
        o.status = "cancelled";
        return ok({ orderid: o.orderid });
      }
      case "getOrderBook":
        return ok(
          this.orders.map((o) => ({
            orderid: o.orderid, ordertag: o.ordertag, orderstatus: o.status, status: o.status,
            transactiontype: o.transactiontype, tradingsymbol: o.tradingsymbol, symbolname: o.symbolname,
            symboltoken: o.symboltoken, exchange: o.exchange, quantity: String(o.quantity),
            filledshares: String(o.filled), averageprice: o.avg, triggerprice: o.triggerprice, price: o.price,
            variety: o.variety, ordertype: o.ordertype, producttype: o.producttype,
          })),
        );
      case "getTradeBook":
        return ok(this.trades.map((t) => ({ ...t, fillsize: String(t.fillsize), fillprice: String(t.fillprice) })));
      case "getPosition":
        return ok(
          [...this.net().values()].map((n) => ({
            tradingsymbol: `${n.symbol}-EQ`, symbolname: n.symbol, symboltoken: n.token, exchange: "NSE",
            netqty: String(n.qty), producttype: n.product,
          })),
        );
      case "getHolding":
        return ok([]);
      default:
        return ok(null);
    }
  }

  private async place(body: Record<string, unknown>): Promise<Response> {
    const o: MockOrder = {
      orderid: `A${String(++this.seq).padStart(6, "0")}`,
      ordertag: typeof body.ordertag === "string" ? body.ordertag : undefined,
      tradingsymbol: String(body.tradingsymbol),
      symbolname: String(body.tradingsymbol).replace(/-EQ$/, ""),
      symboltoken: String(body.symboltoken),
      exchange: String(body.exchange),
      transactiontype: body.transactiontype === "SELL" ? "SELL" : "BUY",
      ordertype: String(body.ordertype),
      variety: String(body.variety),
      producttype: String(body.producttype),
      quantity: Number(body.quantity),
      price: Number(body.price),
      triggerprice: Number(body.triggerprice),
      status: "open",
      filled: 0,
      avg: 0,
    };
    this.orders.push(o); // accepted at the "exchange" before any response
    if (this.placedHook) await this.placedHook(o);
    const fault = this.placeFault;
    this.placeFault = null;
    if (fault?.kind === "slow") {
      await Bun.sleep(fault.delayMs);
      return ok({ orderid: o.orderid });
    }
    if (fault?.kind === "drop") {
      // The order is in; the response is cut off mid-body (an unreadable response).
      return new Response('{"status":tr', { headers: { "content-type": "application/json" } });
    }
    return ok({ orderid: o.orderid });
  }
}
