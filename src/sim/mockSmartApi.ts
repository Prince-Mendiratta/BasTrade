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
// R3a session controls (all off by default, so the R1/R2 drills are unchanged):
//   loginByPassword                 — mints "mock-jwt-<n>" / "mock-feed-<n>" (logins counts them)
//   checkAuth = true                — an authed call whose Bearer is not the CURRENT jwt → AG8001
//   expireSession()                 — the current jwt stops being accepted (a mid-day expiry)
//   failNextLogins(n, kind)         — the next n logins fail (transient AB1004, or bad credentials)
//
// Wave 2 T1 — promoted from tests/helpers (re-exported there) so src/sim/angelSim.ts can EXTEND it:
// the members angel-sim needs are protected, every order state change calls the protected
// `changed(o, why)` hook (a no-op here), the book row is built by `bookRow(o)`, order ids by
// `nextOrderId()`, and the listener binds 127.0.0.1 only. Behaviour for the existing tests is unchanged.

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
  /** F3 — NFO trades only (Angel's tradebook carries them; equity rows keep the pre-F3 mock shape). */
  exchange?: string;
  symboltoken?: string;
}

/** F3 / MCX M6 — a futures contract (NFO, MCX): keyed by exchange + token; Angel's symbolname is the underlying. */
const isContract = (exchange: unknown): boolean => exchange === "NFO" || exchange === "MCX";

const ok = (data: unknown): Response => Response.json({ status: true, message: "SUCCESS", errorcode: "", data });

/** Why an order changed (angel-sim pushes an order update for each). */
export type OrderChange = "placed" | "modified" | "filled" | "cancelled" | "cancel_pending" | "rejected";

/** Angel SmartAPI endpoints that only accept GET (a POST gets an HTML "Request Rejected" page). */
const GET_ONLY_ENDPOINTS: ReadonlySet<string> = new Set(["getOrderBook", "getTradeBook", "getPosition", "getHolding"]);

export class MockSmartApi {
  readonly orders: MockOrder[] = [];
  readonly trades: MockTrade[] = [];
  readonly hits: { path: string; body: Record<string, unknown> }[] = [];
  protected server!: ReturnType<typeof Bun.serve>;
  protected seq = 0;
  private placeFault: { kind: "slow" | "drop"; delayMs: number } | null = null;
  private placedHook: ((o: MockOrder) => Promise<void>) | null = null;
  private cancelFailures = 0;
  private rejectPlace: ((body: Record<string, unknown>) => boolean) | null = null;
  private cancelHook: ((o: MockOrder) => void) | null = null;
  // R3a — session controls.
  logins = 0;
  checkAuth = false;
  currentJwt: string | null = null;
  readonly authRejects: string[] = [];
  private loginFailures = 0;
  private loginFailureKind: "transient" | "credentials" = "transient";
  /** R3b review H1 — cancels Angel only ACKNOWLEDGES: the order stays working ("cancel pending"). */
  private cancelPendingFor: ((o: MockOrder) => boolean) | null = null;
  readonly pendingCancels = new Set<string>();
  /** R3b nit N2 — an order-book outage: getOrderBook answers HTTP 503 while true. */
  bookDown = false;
  /**
   * F3 review — stop orders whose trigger was hit (trigger()). Angel shows a working stop as
   * "trigger pending" until then, and a triggered SL-L (a limit on the book) as "open".
   */
  readonly triggered = new Set<string>();
  /**
   * F4 — margin/v1/batch: ₹ margin per UNIT by token (totalMarginRequired = Σ qty × it). A token not
   * set → no total (the client must fail). `marginDown` → HTTP 503.
   */
  readonly marginPerUnit = new Map<string, number>();
  marginDown = false;

  start(port = 0): string {
    this.server = Bun.serve({ port, hostname: "127.0.0.1", fetch: (req) => this.handle(req) });
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** T1 — called after every order state change (no-op here; angel-sim pushes order updates). */
  protected changed(_o: MockOrder, _why: OrderChange): void {}

  /** T1 — the next broker order id. */
  protected nextOrderId(): string {
    return `A${String(++this.seq).padStart(6, "0")}`;
  }

  /**
   * T1 — the order's status word as the order book shows it. F3 — like Angel, a WORKING stop order
   * reads "trigger pending" until its trigger is hit (then an SL-L is a working LIMIT: "open").
   */
  protected statusWord(o: MockOrder): string {
    if (o.status === "open" && this.pendingCancels.has(o.orderid)) return "cancel pending";
    if (o.status === "open" && o.ordertype.startsWith("STOPLOSS") && !this.isStopTriggered(o)) return "trigger pending";
    return o.status;
  }

  /** F3 — has this stop's trigger been hit? Tests drive it with trigger(); angel-sim overrides it. */
  protected isStopTriggered(o: MockOrder): boolean {
    return this.triggered.has(o.orderid);
  }

  /** F3 review — the exchange hits this stop's trigger (an SL-L becomes a working LIMIT). */
  trigger(orderid: string): void {
    this.get(orderid);
    this.triggered.add(orderid);
  }

  /** T1 — one getOrderBook row. */
  protected bookRow(o: MockOrder): Record<string, unknown> {
    const status = this.statusWord(o);
    return {
      orderid: o.orderid, ordertag: o.ordertag,
      orderstatus: status,
      status,
      transactiontype: o.transactiontype, tradingsymbol: o.tradingsymbol, symbolname: o.symbolname,
      symboltoken: o.symboltoken, exchange: o.exchange, quantity: String(o.quantity),
      filledshares: String(o.filled), averageprice: o.avg, triggerprice: o.triggerprice, price: o.price,
      variety: o.variety, ordertype: o.ordertype, producttype: o.producttype,
    };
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
      ...(isContract(o.exchange) ? { exchange: o.exchange, symboltoken: o.symboltoken } : {}),
    });
    this.changed(o, "filled");
  }

  /** The next `n` cancelOrder calls fail (a transient reject / reset). */
  failNextCancels(n: number): void {
    this.cancelFailures = n;
  }

  /** Reject (status:false) every placeOrder whose body matches `fn` (null clears). */
  rejectPlaces(fn: ((body: Record<string, unknown>) => boolean) | null): void {
    this.rejectPlace = fn;
  }

  /**
   * R3b review H1 — from now on a cancel of an order matching `fn` is ACKNOWLEDGED (status:true)
   * but NOT applied: the book shows it "cancel pending" (still working — it can still fill) until
   * applyPendingCancels(). null clears the mode.
   */
  cancelPending(fn: ((o: MockOrder) => boolean) | null): void {
    this.cancelPendingFor = fn;
  }

  /** The exchange finally processes the acknowledged cancels (an order that filled meanwhile stays filled). */
  applyPendingCancels(): void {
    const ids = [...this.pendingCancels];
    this.pendingCancels.clear();
    for (const id of ids) {
      const o = this.get(id);
      if (o.status === "open") {
        o.status = "cancelled";
        this.changed(o, "cancelled");
      }
    }
  }

  /** Called on a cancel, BEFORE it is applied (e.g. to let the order part-fill first: a race). */
  onCancel(cb: ((o: MockOrder) => void) | null): void {
    this.cancelHook = cb;
  }

  /** R3a — the current session's jwt is no longer accepted (until the next login). */
  expireSession(): void {
    this.currentJwt = "__expired__";
  }

  /** The next n logins fail: "transient" (AB1004, retryable) or "credentials" (an invalid TOTP). */
  failNextLogins(n: number, kind: "transient" | "credentials" = "transient"): void {
    this.loginFailures = n;
    this.loginFailureKind = kind;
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

  /**
   * Net quantity per (symbol, product) from executions: + bought, − sold. F3 — NFO rows are netted
   * per CONTRACT (exchange + token: the underlying name is shared across expiries) and carry the
   * exchange + tradingsymbol so getPosition reports them as Angel does.
   */
  net(): Map<string, { symbol: string; token: string; product: string; qty: number; exchange: string; tradingsymbol: string }> {
    const m = new Map<string, { symbol: string; token: string; product: string; qty: number; exchange: string; tradingsymbol: string }>();
    for (const t of this.trades) {
      const o = this.get(t.orderid);
      const key = isContract(o.exchange) ? `${o.exchange}:${o.symboltoken}|${t.producttype}` : `${t.symbolname}|${t.producttype}`;
      const cur = m.get(key) ?? { symbol: t.symbolname, token: o.symboltoken, product: t.producttype, qty: 0, exchange: o.exchange, tradingsymbol: o.tradingsymbol };
      cur.qty += t.transactiontype === "BUY" ? t.fillsize : -t.fillsize;
      m.set(key, cur);
    }
    return m;
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────

  protected async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    this.hits.push({ path, body });
    const name = path.slice(path.lastIndexOf("/") + 1);
    // Angel's read endpoints are GET-only: its gateway answers a POST with an HTML
    // "Request Rejected" page (HTTP 200), seen live 2026-12-04. Mirror that so a client that
    // POSTs them fails here exactly as it does in production.
    if (GET_ONLY_ENDPOINTS.has(name) && req.method !== "GET") {
      return new Response("<html><head><title>Request Rejected</title></head><body>The requested URL was rejected.</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (name === "loginByPassword") {
      if (this.loginFailures > 0) {
        this.loginFailures -= 1;
        return this.loginFailureKind === "credentials"
          ? Response.json({ status: false, message: "Invalid totp", errorcode: "AB1050", data: null })
          : Response.json({ status: false, message: "Something Went Wrong, Please Try After Sometime", errorcode: "AB1004", data: null });
      }
      this.logins += 1;
      this.currentJwt = `mock-jwt-${this.logins}`;
      return ok({ jwtToken: this.currentJwt, refreshToken: "r", feedToken: `mock-feed-${this.logins}` });
    }
    if (this.checkAuth && req.headers.get("authorization") !== `Bearer ${this.currentJwt}`) {
      this.authRejects.push(path);
      return Response.json({ status: false, message: "Invalid Token", errorcode: "AG8001", data: null });
    }
    switch (name) {
      case "placeOrder":
        return this.place(body);
      case "modifyOrder": {
        const o = this.get(String(body.orderid));
        if (o.status !== "open") return Response.json({ status: false, message: "not open", errorcode: "AB4009", data: null });
        o.quantity = Number(body.quantity);
        o.price = Number(body.price);
        o.triggerprice = Number(body.triggerprice);
        this.changed(o, "modified");
        return ok({ orderid: o.orderid });
      }
      case "cancelOrder": {
        if (this.cancelFailures > 0) {
          this.cancelFailures -= 1;
          return Response.json({ status: false, message: "cancel failed", errorcode: "AB4010", data: null });
        }
        const o = this.orders.find((x) => x.orderid === String(body.orderid));
        if (o && this.cancelHook) this.cancelHook(o);
        if (!o || o.status !== "open") return Response.json({ status: false, message: "not open", errorcode: "AB4009", data: null });
        if (this.cancelPendingFor && this.cancelPendingFor(o)) {
          this.pendingCancels.add(o.orderid); // ack only: the exchange has not cancelled it yet
          this.changed(o, "cancel_pending");
          return ok({ orderid: o.orderid });
        }
        o.status = "cancelled";
        this.changed(o, "cancelled");
        return ok({ orderid: o.orderid });
      }
      case "getOrderBook":
        if (this.bookDown) return new Response("order book unavailable", { status: 503 });
        return ok(this.orders.map((o) => this.bookRow(o)));
      case "getTradeBook":
        return ok(this.trades.map((t) => ({ ...t, fillsize: String(t.fillsize), fillprice: String(t.fillprice) })));
      case "getPosition":
        return ok(
          [...this.net().values()].map((n) =>
            isContract(n.exchange)
              ? { tradingsymbol: n.tradingsymbol, symbolname: n.symbol, symboltoken: n.token, exchange: n.exchange, netqty: String(n.qty), producttype: n.product }
              : { tradingsymbol: `${n.symbol}-EQ`, symbolname: n.symbol, symboltoken: n.token, exchange: "NSE", netqty: String(n.qty), producttype: n.product },
          ),
        );
      case "batch": {
        // F4 — the margin calculator (path …/margin/v1/batch).
        if (this.marginDown) return new Response("margin calculator unavailable", { status: 503 });
        const positions = (body.positions ?? []) as { token?: unknown; qty?: unknown }[];
        let total = 0;
        for (const p of positions) {
          const per = this.marginPerUnit.get(String(p.token));
          if (per === undefined) return ok({ totalMarginRequired: null, marginComponents: {} });
          total += Number(p.qty) * per;
        }
        return ok({ totalMarginRequired: total, marginComponents: { spanMargin: total * 0.7, marginBenefit: 0, netPremium: 0 } });
      }
      case "getHolding":
        return ok([]);
      default:
        return ok(null);
    }
  }

  protected async place(body: Record<string, unknown>): Promise<Response> {
    if (this.rejectPlace && this.rejectPlace(body)) {
      return Response.json({ status: false, message: "RMS: rejected", errorcode: "AB4008", data: null });
    }
    const o: MockOrder = {
      orderid: this.nextOrderId(),
      ordertag: typeof body.ordertag === "string" ? body.ordertag : undefined,
      tradingsymbol: String(body.tradingsymbol),
      // F3 — Angel's symbolname for an NFO contract is its UNDERLYING ("NIFTY29DEC26FUT" → "NIFTY").
      symbolname: isContract(body.exchange) ? String(body.tradingsymbol).replace(/\d{2}[A-Z]{3}\d{2}FUT$/, "") : String(body.tradingsymbol).replace(/-EQ$/, ""),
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
    this.changed(o, "placed");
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
