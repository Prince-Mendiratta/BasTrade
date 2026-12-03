// Wave 2 T1 — ANGEL-SIM: a standalone fake Angel One SmartAPI for off-hours practice sessions.
//
// It speaks the three wire protocols the production core uses, on loopback, on a SIMULATED clock:
//   REST        login / order mutations / order book / trade book / positions / holdings / quote
//               (extends the promoted MockSmartApi — the drills' order book, session checks and
//               controls), plus the scrip-master JSON at Angel's CDN path.
//   LTP socket  Angel's SmartStream binary little-endian LTP frames (as src/broker/wsTick.ts parses),
//               header auth (raw jwt + feed token), subscribe / unsubscribe frames, "ping" → "pong".
//   order       JSON order updates in the documented NESTED shape ({"order-status": "AB05", orderData})
//   updates     or the FLAT shape (both are what src/broker/orderUpdates.ts mapOrderUpdate accepts),
//               Bearer header auth, an AB00 ack on connect (nested).
//
// MATCHING: every replayed price point (src/sim/replay.ts) runs the seeded fill model
// (src/sim/matching.ts) over the symbol's working orders; arrivals are matched after
// `exchangeLatencyMs` of sim time (so a fill can race the place response, as live). Each state change
// is pushed on the order-update socket — to whoever is connected: a push while the socket is down is
// LOST (the sim counts it), as we assume of Angel; the core's supervisor heals from the order book.
//
// FAULTS (runtime; also via POST /sim/fault for the standalone CLI): session expiry (+ socket drop),
// transient AG8001, rate-limit HTTP 403, order-book-down 503, socket drop / refuse / half-open (a TCP
// proxy in front of each socket — src/sim/faultyProxy.ts), cancel-pending latency, place rejects.
// Every duration is in SIM milliseconds.

import type { ServerWebSocket } from "bun";
import { MockSmartApi, type MockOrder, type OrderChange } from "./mockSmartApi.ts";
import { ltpFrame } from "./mockAngelWs.ts";
import { FaultyProxy } from "./faultyProxy.ts";
import { MatchingEngine, type FillModel, type MatchOrder, type SimOrderType } from "./matching.ts";
import type { PriceSource } from "./replay.ts";
import type { SimClock } from "./clock.ts";
import type { ScripMasterRow } from "../broker/instruments.ts";

export const SCRIP_MASTER_PATH = "/OpenAPI_File/files/OpenAPIScripMaster.json";
const QUOTE_PATH = "/rest/secure/angelbroking/market/v1/quote/";
const LOGIN_NAME = "loginByPassword";
const EXCHANGE_TYPE: Record<string, number> = { NSE: 1, NFO: 2, BSE: 3, MCX: 5 }; // MCX M3b: mcx_fo
const MCX_TYPE = EXCHANGE_TYPE.MCX!;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const IST_MS = 5.5 * 3_600_000;

export interface AngelSimOptions {
  clock: SimClock;
  instruments: readonly ScripMasterRow[];
  source: PriceSource;
  /** IST trading date (the session window). */
  date: string;
  fill?: Partial<FillModel>;
  orderUpdateShape?: "nested" | "flat";
  /** Wall ms between price-loop passes (matching + LTP emission + heartbeat). Default 25. */
  tickWallMs?: number;
  /** Sim ms from an order's acceptance to its first match. Default 150. */
  exchangeLatencyMs?: number;
  /**
   * NSE / NFO continuous-session window (IST). Default 09:15–15:30. Outside it nothing matches.
   * MCX M7 Part B: null = NSE is closed all day (an NSE holiday with an MCX evening session).
   */
  session?: { open: string; close: string } | null;
  /**
   * MCX M7 Part B — the MCX continuous session (IST, the sim date): 09:00–23:55 in US winter, 23:30 in
   * US summer, 17:00–close on an evening-only day. null (the default) = MCX does not trade today: MCX
   * tokens never tick and MCX orders never fill. It is declared by the sim day, NOT read from the core's
   * MCX calendar (tests/sim/mcxSim.test.ts cross-checks the two), so a calendar bug cannot hide.
   */
  mcxSession?: { open: string; close: string } | null;
  /**
   * MCX M7 Part B (K25) — IST "HH:MM": Angel's RMS squares off every MCX INTRADAY position then (its
   * MCX cut-off: close − 15 min, − 45 on an option-devolvement day): our working orders on the contract
   * are cancelled and an untagged MARKET order closes it at the LTP. Absent = never (no RMS modelled).
   */
  mcxRmsAt?: string;
  /**
   * Pre-open window (IST) in which the LTP socket still ticks (no matching). Default 09:00–09:08, as
   * NSE's pre-open call auction. Between it and the open the socket is silent. A subscribe always
   * answers with a snapshot tick of the last price.
   */
  preOpen?: { from: string; to: string };
  /**
   * MCX M7 Part B — a post-close window (IST) in which NSE / NFO tokens keep ticking (no matching), the
   * mirror of the pre-open. Default none: they fall silent at the close (the days that end before 15:30
   * never see it). A day that runs past 15:30 needs it: the core counts the whole 15:30 minute as market
   * hours (inclusive HH:MM), and NFO trades to 15:45 from 7 Dec 2026 (nfoCloseTime).
   */
  postClose?: { from: string; to: string } | null;
  /** Reject REST / socket auth unless it carries the CURRENT session's tokens. Default true. */
  checkAuth?: boolean;
  clientCode?: string;
  /**
   * Skip-idle clock (src/sim/skipClock.ts): run the price loop on SIM time — one pass every
   * `tickWallMs × the speed in force` sim ms, the same cadence the wall-ms loop gives — so the clock
   * can never jump past a pass. Default false (a wall-ms setInterval, as before).
   */
  tickOnSimClock?: boolean;
  /** Skip-idle clock: count every socket message sent to / received from the core. */
  wsCounters?: { sentToCore: () => void; receivedFromCore: () => void };
  /**
   * Skip-idle clock: the speed that sets the price loop's cadence (tickWallMs × it), i.e. the OLD
   * mode's focus / warp schedule — the skip clock itself flows at one speed. Default: the clock's.
   */
  cadenceSpeedAt?: (sim: number) => number;
}

const NO_WS_COUNTERS = { sentToCore: (): void => {}, receivedFromCore: (): void => {} };

export interface AngelSimUrls {
  rest: string;
  ws: string;
  orderUpdates: string;
  scripMaster: string;
}

export interface SimEvent {
  /** Sim epoch ms. */
  at: number;
  kind: string;
  orderid?: string;
  detail?: Record<string, unknown>;
}

interface Meta {
  placedAt: number;
  /** The exchange has seen it (after exchangeLatencyMs): only arrived orders match on price points. */
  arrived: boolean;
  triggered: boolean;
  resting: boolean;
  text: string;
  updatedAt: number;
}

type WsKind = "ltp" | "ou";
interface WsData {
  kind: WsKind;
  subs: Set<string>;
}

/** Socket fault controls for one endpoint. Durations are SIM ms. */
export interface SocketControl {
  drop(): void;
  refuse(simMs: number): void;
  halfOpen(simMs: number): void;
  /** End a refusal / half-open now (stalled half-open connections are reset). */
  heal(): void;
  readonly open: number;
  readonly handshakes: number;
  readonly rejectedHandshakes: number;
}

export class AngelSim extends MockSmartApi {
  readonly opts: Required<Omit<AngelSimOptions, "fill">> & { fill: Partial<FillModel> };
  readonly engine: MatchingEngine;
  readonly events: SimEvent[] = [];
  /** Every order-update push: how many sockets received it (0 = lost). */
  readonly pushes: { at: number; orderid: string; status: string; delivered: number }[] = [];
  private readonly meta = new Map<string, Meta>();
  private readonly ltpNow = new Map<string, number>();
  private readonly tokenToSymbol = new Map<string, { symbol: string; tick: number; exchangeType: number }>();
  private readonly symbolInfo = new Map<string, { token: string; tick: number; exchangeType: number; tradingsymbol: string }>();
  private wsServer: { ltp: ReturnType<typeof Bun.serve> | null; ou: ReturnType<typeof Bun.serve> | null } = { ltp: null, ou: null };
  private readonly wsSockets: Record<WsKind, Set<ServerWebSocket<WsData>>> = { ltp: new Set(), ou: new Set() };
  private readonly proxies: Partial<Record<WsKind, FaultyProxy>> = {};
  private readonly handshakeCount: Record<WsKind, { ok: number; rejected: number }> = { ltp: { ok: 0, rejected: 0 }, ou: { ok: 0, rejected: 0 } };
  private loop: ReturnType<typeof setInterval> | null = null;
  private simLoop: ReturnType<SimClock["setTimeout"]> | null = null;
  private lastT: number;
  private seqNo = 0;
  private frameSeq = 0;
  private authedFailures = 0;
  private authedFailureCode = "AG8001";
  private rateLimited = 0;
  private cancelLatencyMs = 0;
  private sessionClosed = false;
  private mcxSessionClosed = false;
  private readonly openMs: number;
  private readonly closeMs: number;
  /** MCX M7 Part B — the MCX session (sim epoch ms); open === close === 0 when MCX does not trade. */
  private readonly mcxOpenMs: number;
  private readonly mcxCloseMs: number;
  /** MCX M7 Part B — per MCX token: the master's lot size, freeze (the exchange's maximum order size) and tick. */
  private readonly mcxFacts = new Map<string, { lot: number; maxQty: number; tick: number }>();
  /** MCX M7 Part B — a drill's tighter maximum order size per MCX token (K26). */
  private readonly mcxMaxOverride = new Map<string, number>();
  /** MCX M7 Part B (M05) — tokens whose LTP frames are withheld (the socket stays alive). */
  private muted = new Set<string>();
  /** MCX M7 Part B (K25) — sim ms of Angel's MCX RMS square-off (0 = none) and whether it ran. */
  private readonly mcxRmsMs: number;
  private mcxRmsDone = false;
  /** MCX M7 Part B (K27) — the scrip master served from now on (Angel's file; the exchange is unchanged). */
  private served: readonly ScripMasterRow[];
  private readonly preOpenFrom: number;
  private readonly preOpenTo: number;
  private readonly postCloseFrom: number;
  private readonly postCloseTo: number;
  urls: AngelSimUrls | null = null;
  ltpFeed!: SocketControl;
  orderFeed!: SocketControl;

  constructor(opts: AngelSimOptions) {
    super();
    this.opts = {
      orderUpdateShape: "nested",
      tickWallMs: 25,
      exchangeLatencyMs: 150,
      session: { open: "09:15", close: "15:30" },
      mcxSession: null,
      mcxRmsAt: "",
      postClose: null,
      preOpen: { from: "09:00", to: "09:08" },
      checkAuth: true,
      clientCode: "SIM001",
      fill: {},
      tickOnSimClock: false,
      wsCounters: NO_WS_COUNTERS,
      cadenceSpeedAt: (sim: number) => opts.clock.speedAt(sim),
      ...opts,
    };
    this.engine = new MatchingEngine(this.opts.fill);
    this.checkAuth = this.opts.checkAuth;
    for (const r of this.opts.instruments) {
      const tick = Number(r.tick_size) / 100 || 0.05;
      const exchangeType = EXCHANGE_TYPE[r.exch_seg] ?? 1;
      const symbol = r.exch_seg === "NSE" || r.exch_seg === "BSE" ? r.name : r.symbol;
      this.tokenToSymbol.set(`${exchangeType}:${r.token}`, { symbol, tick, exchangeType });
      if (!this.symbolInfo.has(symbol)) this.symbolInfo.set(symbol, { token: r.token, tick, exchangeType, tradingsymbol: r.symbol });
      if (r.exch_seg === "MCX" && r.instrumenttype === "FUTCOM") {
        this.mcxFacts.set(r.token, { lot: Number(r.lotsize) || 1, maxQty: Number(r.freeze_qty) || Number.POSITIVE_INFINITY, tick });
      }
    }
    const hm = (hhmm: string): number => Date.parse(`${this.opts.date}T${hhmm}:00+05:30`);
    // NSE closed all day (null): an empty window, and no pre-open either.
    const nse = this.opts.session;
    this.openMs = nse ? hm(nse.open) : 0;
    this.closeMs = nse ? hm(nse.close) : 0;
    this.preOpenFrom = nse ? hm(this.opts.preOpen.from) : 0;
    this.preOpenTo = nse ? hm(this.opts.preOpen.to) : 0;
    const pc = nse ? this.opts.postClose : null;
    this.postCloseFrom = pc ? hm(pc.from) : 0;
    this.postCloseTo = pc ? hm(pc.to) : 0;
    const mcx = this.opts.mcxSession;
    this.mcxOpenMs = mcx ? hm(mcx.open) : 0;
    this.mcxCloseMs = mcx ? hm(mcx.close) : 0;
    this.mcxRmsMs = this.opts.mcxRmsAt ? hm(this.opts.mcxRmsAt) : 0;
    this.served = this.opts.instruments;
    const firstOpen = Math.min(...[nse ? this.openMs : Infinity, mcx ? this.mcxOpenMs : Infinity]);
    this.lastT = Math.max(Number.isFinite(firstOpen) ? firstOpen : 0, this.opts.clock.now());
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────────────────────

  /** Start REST, both sockets (behind their fault proxies) and the price loop. */
  async serve(ports: { rest?: number; ws?: number; orderUpdates?: number } = {}): Promise<AngelSimUrls> {
    const rest = super.start(ports.rest ?? 0);
    const wsUrl = await this.startWs("ltp", ports.ws ?? 0, "/smart-stream");
    const ouUrl = await this.startWs("ou", ports.orderUpdates ?? 0, "/smart-order-update");
    this.ltpFeed = this.control("ltp");
    this.orderFeed = this.control("ou");
    if (this.opts.tickOnSimClock) {
      const clock = this.opts.clock;
      const period = (): number => Math.max(1, this.opts.tickWallMs * this.opts.cadenceSpeedAt(clock.now()));
      const step = (): void => {
        this.simLoop = clock.setTimeout(step, period());
        this.pass();
      };
      this.simLoop = clock.setTimeout(step, period());
    } else this.loop = setInterval(() => this.pass(), this.opts.tickWallMs);
    this.urls = { rest, ws: wsUrl, orderUpdates: ouUrl, scripMaster: `${rest}${SCRIP_MASTER_PATH}` };
    this.log("sim_started", undefined, { ...this.urls, fill: this.engine.model, source: this.opts.source.label });
    return this.urls;
  }

  async stop(): Promise<void> {
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
    if (this.simLoop) this.opts.clock.clearTimeout(this.simLoop);
    this.simLoop = null;
    for (const k of ["ltp", "ou"] as const) {
      for (const s of [...this.wsSockets[k]]) {
        try {
          s.terminate();
        } catch {
          /* gone */
        }
      }
      await this.proxies[k]?.stop();
      this.wsServer[k]?.stop(true);
    }
    try {
      super.stop();
    } catch {
      /* not started */
    }
  }

  private async startWs(kind: WsKind, publicPort: number, path: string): Promise<string> {
    const server = Bun.serve<WsData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => {
        const h = (n: string) => req.headers.get(n) ?? "";
        const authed =
          !this.opts.checkAuth ||
          (kind === "ltp"
            ? h("authorization") === this.currentJwt && h("x-feed-token") === this.currentFeed()
            : h("authorization") === `Bearer ${this.currentJwt}`);
        if (!authed || this.currentJwt === null) {
          this.handshakeCount[kind].rejected += 1;
          return new Response("Invalid Token", { status: 401 });
        }
        this.handshakeCount[kind].ok += 1;
        if (srv.upgrade(req, { data: { kind, subs: new Set<string>() } })) return undefined;
        return new Response("upgrade required", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.wsSockets[kind].add(ws);
          this.log(`${kind}_connected`);
          if (kind === "ou" && this.opts.orderUpdateShape === "nested") {
            this.wsSend(ws, JSON.stringify({ "user-id": this.opts.clientCode, "status-code": "200", "order-status": "AB00", "error-message": "", orderData: {} }));
          }
        },
        message: (ws, msg) => {
          this.opts.wsCounters.receivedFromCore();
          const text = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
          if (text === "ping") {
            this.wsSend(ws, "pong");
            return;
          }
          if (kind !== "ltp") return;
          try {
            const f = JSON.parse(text) as { action?: number; params?: { tokenList?: { exchangeType: number; tokens: string[] }[] } };
            for (const l of f.params?.tokenList ?? []) {
              for (const t of l.tokens) {
                const key = `${l.exchangeType}:${t}`;
                if (f.action === 1) ws.data.subs.add(key);
                else if (f.action === 0) ws.data.subs.delete(key);
              }
            }
            if (f.action === 1) this.emitTo(ws, true);
          } catch {
            /* not a JSON frame */
          }
        },
        close: (ws) => {
          this.wsSockets[kind].delete(ws);
          this.log(`${kind}_disconnected`);
        },
      },
    });
    this.wsServer[kind] = server;
    const proxy = new FaultyProxy(server.port ?? 0, (fn, ms) => void this.opts.clock.setTimeout(fn, ms));
    this.proxies[kind] = proxy;
    const port = await proxy.start(publicPort);
    return `ws://127.0.0.1:${port}${path}`;
  }

  private control(kind: WsKind): SocketControl {
    const proxy = this.proxies[kind]!;
    const self = this;
    return {
      drop: () => {
        this.log(`${kind}_fault_drop`);
        proxy.drop();
      },
      refuse: (ms) => {
        this.log(`${kind}_fault_refuse`, undefined, { ms });
        proxy.refuse(ms);
      },
      halfOpen: (ms) => {
        this.log(`${kind}_fault_half_open`, undefined, { ms });
        proxy.halfOpen(ms);
      },
      heal: () => {
        this.log(`${kind}_fault_healed`);
        proxy.heal();
      },
      get open() {
        return self.wsSockets[kind].size;
      },
      get handshakes() {
        return self.handshakeCount[kind].ok;
      },
      get rejectedHandshakes() {
        return self.handshakeCount[kind].rejected;
      },
    };
  }

  // ── faults ────────────────────────────────────────────────────────────────────────────────

  /** The current session's tokens stop being accepted (REST AG8001, socket handshakes 401). */
  expireSession(opts: { dropSockets?: boolean } = {}): void {
    super.expireSession();
    this.log("fault_session_expired", undefined, opts);
    if (opts.dropSockets) {
      this.proxies.ltp?.drop();
      this.proxies.ou?.drop();
    }
  }

  /** The next `n` authed REST calls answer `code` (default AG8001) without expiring the session. */
  failNextAuthed(n: number, code = "AG8001"): void {
    this.authedFailures = n;
    this.authedFailureCode = code;
    this.log("fault_authed", undefined, { n, code });
  }

  /** The next `n` authed REST calls answer HTTP 403 (Angel's "exceeding access rate"). */
  rateLimitNext(n: number): void {
    this.rateLimited = n;
    this.log("fault_rate_limit", undefined, { n });
  }

  /**
   * The exchange latency (sim ms) for orders placed / modified FROM NOW ON; null restores the
   * configured one. A slow close lets a scenario prove an order was NOT sent before another executed.
   */
  setExchangeLatency(simMs: number | null): void {
    this.configuredLatencyMs ??= this.opts.exchangeLatencyMs;
    this.opts.exchangeLatencyMs = simMs ?? this.configuredLatencyMs;
    this.log("fault_exchange_latency", undefined, { simMs: this.opts.exchangeLatencyMs });
  }
  private configuredLatencyMs: number | undefined;

  /**
   * Orders matching `fn` are ACKED at placement and REJECTED when they reach the exchange (Angel's async
   * "rejected" push), with `reason` as the order's text. null clears it.
   */
  rejectOnArrival(fn: ((o: MockOrder) => boolean) | null, reason = "RMS: rejected (sim)"): void {
    this.arrivalReject = fn ? { fn, reason } : null;
    this.log("fault_reject_on_arrival", undefined, { on: fn !== null });
  }
  private arrivalReject: { fn: (o: MockOrder) => boolean; reason: string } | null = null;

  /**
   * MCX M7 Part B (drill K26) — the exchange's maximum order quantity for an MCX token, tighter than the
   * master's freeze_qty (Angel / MCX changed it and our master does not know yet). null restores the
   * master's.
   */
  setMcxMaxOrderQty(token: string, qty: number | null): void {
    if (qty === null) this.mcxMaxOverride.delete(token);
    else this.mcxMaxOverride.set(token, qty);
    this.log("fault_mcx_max_order_qty", undefined, { token, qty });
  }

  /** MCX M7 Part B (M05) — withhold the LTP frames of these tokens (null = none); the socket stays up. */
  muteTokens(tokens: readonly string[] | null): void {
    this.muted = new Set(tokens ?? []);
    this.log("fault_mute_tokens", undefined, { tokens: [...this.muted] });
  }

  /**
   * MCX M7 Part B (K27) — the scrip master served from now on (e.g. a contract row missing). Only Angel's
   * downloadable file changes: the exchange still knows every contract it was built with.
   */
  setServedInstruments(rows: readonly ScripMasterRow[]): void {
    this.served = rows;
    this.log("fault_scrip_master_replaced", undefined, { rows: rows.length });
  }

  /**
   * MCX M7 Part B (K25) — Angel's RMS square-off of every MCX INTRADAY position (as at its MCX cut-off):
   * every working order on the contract is cancelled, then an untagged MARKET order (not ours, so never
   * refused as an algo order) closes the net quantity at the LTP. Returns how many it closed.
   */
  rmsSquareOffMcx(): number {
    let n = 0;
    for (const p of this.net().values()) {
      if (p.exchange !== "MCX" || p.product !== "INTRADAY" || p.qty === 0) continue;
      const px = this.ltp(p.tradingsymbol);
      if (px === null) continue;
      for (const o of this.orders) {
        if (o.status !== "open" || o.exchange !== "MCX" || o.symboltoken !== p.token) continue;
        o.status = "cancelled";
        const m = this.meta.get(o.orderid);
        if (m) m.text = "cancelled by the RMS square-off (sim)";
        this.changed(o, "cancelled");
      }
      const o: MockOrder = {
        orderid: this.nextOrderId(),
        ordertag: undefined,
        tradingsymbol: p.tradingsymbol,
        symbolname: p.symbol,
        symboltoken: p.token,
        exchange: "MCX",
        transactiontype: p.qty > 0 ? "SELL" : "BUY",
        ordertype: "MARKET",
        variety: "NORMAL",
        producttype: "INTRADAY",
        quantity: Math.abs(p.qty),
        price: 0,
        triggerprice: 0,
        status: "open",
        filled: 0,
        avg: 0,
      };
      this.orders.push(o);
      this.changed(o, "placed");
      this.meta.get(o.orderid)!.arrived = true;
      this.fill(o.orderid, px, o.quantity); // filled before it "arrives": never matched or validated as ours
      n += 1;
      this.log("rms_square_off", o.orderid, { token: p.token, qty: p.qty, price: px });
    }
    return n;
  }

  /** Cancels of orders matching `fn` are acknowledged now and applied `simMs` later (null clears). */
  cancelLatency(fn: ((o: MockOrder) => boolean) | null, simMs = 0): void {
    this.cancelPending(fn);
    this.cancelLatencyMs = simMs;
    this.log("fault_cancel_latency", undefined, { simMs, on: fn !== null });
  }

  // ── views ─────────────────────────────────────────────────────────────────────────────────

  /** The price the exchange is at for `symbol` now. */
  ltp(symbol: string): number | null {
    return this.ltpNow.get(symbol) ?? this.opts.source.priceAt(symbol, this.opts.clock.now());
  }

  /**
   * Scenario control — move the exchange's CURRENT price for `symbol` at once, without waiting for
   * the next price-loop pass (which runs on a wall-clock interval and can lag under load). Pair it
   * with a path waypoint at the same price so later passes keep it. Matching on arrival reads this.
   */
  setPriceNow(symbol: string, price: number): void {
    this.ltpNow.set(symbol, price);
  }

  /** Lost pushes (sent while no order-update socket was connected). */
  get lostPushes(): number {
    return this.pushes.filter((p) => p.delivered === 0).length;
  }

  orderMeta(orderid: string): Readonly<Meta> | undefined {
    return this.meta.get(orderid);
  }

  private currentFeed(): string {
    return `mock-feed-${this.logins}`;
  }

  private readonly listeners = new Set<(e: SimEvent) => void>();

  /** Subscribe to every sim event as it happens (a scenario reacting to the exchange). Returns unsubscribe. */
  onEvent(fn: (e: SimEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private log(kind: string, orderid?: string, detail?: Record<string, unknown>): void {
    const e: SimEvent = { at: this.opts.clock.now(), kind, ...(orderid ? { orderid } : {}), ...(detail ? { detail } : {}) };
    this.events.push(e);
    if (this.events.length > 50_000) this.events.splice(0, 10_000);
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        /* a listener's bug must not break the exchange */
      }
    }
  }

  // ── REST ──────────────────────────────────────────────────────────────────────────────────

  protected override nextOrderId(): string {
    const d = this.opts.date.replace(/-/g, "").slice(2); // YYMMDD
    return `${d}${String(++this.seqNo).padStart(9, "0")}`;
  }

  protected override async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "GET" && path === SCRIP_MASTER_PATH) return Response.json(this.served);
    if (path.startsWith("/sim/")) return this.handleControl(req, path);
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (name !== LOGIN_NAME && path.startsWith("/rest/secure/")) {
      if (this.rateLimited > 0) {
        this.rateLimited -= 1;
        this.log("rest_rate_limited", undefined, { path });
        return new Response("Access denied because of exceeding access rate", { status: 403 });
      }
      if (this.authedFailures > 0) {
        this.authedFailures -= 1;
        this.log("rest_authed_fault", undefined, { path, code: this.authedFailureCode });
        return Response.json({ status: false, message: "Invalid Token", errorcode: this.authedFailureCode, data: null });
      }
      if (path === QUOTE_PATH) return this.quote(req);
    }
    return super.handle(req);
  }

  private async quote(req: Request): Promise<Response> {
    if (this.checkAuth && req.headers.get("authorization") !== `Bearer ${this.currentJwt}`) {
      return Response.json({ status: false, message: "Invalid Token", errorcode: "AG8001", data: null });
    }
    const body = (await req.json().catch(() => ({}))) as { exchangeTokens?: Record<string, string[]> };
    const fetched: Record<string, unknown>[] = [];
    const unfetched: Record<string, unknown>[] = [];
    for (const [exchange, tokens] of Object.entries(body.exchangeTokens ?? {})) {
      for (const token of tokens) {
        const info = this.tokenToSymbol.get(`${EXCHANGE_TYPE[exchange] ?? 1}:${token}`);
        const px = info ? this.ltp(info.symbol) : null;
        if (!info || px === null) {
          unfetched.push({ exchange, symbolToken: token });
          continue;
        }
        fetched.push({
          exchange,
          tradingSymbol: this.symbolInfo.get(info.symbol)?.tradingsymbol ?? info.symbol,
          symbolToken: token,
          ltp: px,
          open: px,
          high: px,
          low: px,
          close: px,
          lowerCircuit: Number((px * 0.8).toFixed(2)),
          upperCircuit: Number((px * 1.2).toFixed(2)),
          exchFeedTime: this.angelTime(this.opts.clock.now()),
        });
      }
    }
    return Response.json({ status: true, message: "SUCCESS", errorcode: "", data: { fetched, unfetched } });
  }

  private async handleControl(req: Request, path: string): Promise<Response> {
    if (path === "/sim/clock") {
      const now = this.opts.clock.now();
      return Response.json({ now, iso: new Date(now).toISOString(), speed: this.opts.clock.speedAt(now), spec: this.opts.clock.spec });
    }
    if (path === "/sim/state") {
      return Response.json({
        now: this.opts.clock.now(),
        fill: this.engine.model,
        source: this.opts.source.label,
        logins: this.logins,
        orders: this.orders.map((o) => ({ ...o, ...(this.meta.get(o.orderid) ?? {}) })),
        trades: this.trades,
        net: [...this.net().values()],
        lostPushes: this.lostPushes,
        sockets: { ltp: this.ltpFeed.open, orderUpdates: this.orderFeed.open },
      });
    }
    if (path === "/sim/fault" && req.method === "POST") {
      const f = (await req.json().catch(() => ({}))) as { kind?: string; n?: number; ms?: number; code?: string; dropSockets?: boolean; symbol?: string };
      switch (f.kind) {
        case "session_expiry":
          this.expireSession({ dropSockets: f.dropSockets !== false });
          break;
        case "ag8001":
          this.failNextAuthed(f.n ?? 1, f.code ?? "AG8001");
          break;
        case "rate_limit":
          this.rateLimitNext(f.n ?? 1);
          break;
        case "book_down":
          this.bookDown = true;
          if (f.ms) this.opts.clock.setTimeout(() => (this.bookDown = false), f.ms);
          break;
        case "book_up":
          this.bookDown = false;
          break;
        case "ltp_drop":
          this.ltpFeed.drop();
          break;
        case "ltp_refuse":
          this.ltpFeed.refuse(f.ms ?? 10_000);
          break;
        case "ltp_half_open":
          this.ltpFeed.halfOpen(f.ms ?? 30_000);
          break;
        case "ou_drop":
          this.orderFeed.drop();
          break;
        case "ou_refuse":
          this.orderFeed.refuse(f.ms ?? 10_000);
          break;
        case "ou_half_open":
          this.orderFeed.halfOpen(f.ms ?? 30_000);
          break;
        case "cancel_latency":
          this.cancelLatency(f.symbol ? (o) => this.simSymbol(o) === f.symbol : () => true, f.ms ?? 5_000);
          break;
        case "ltp_heal":
          this.ltpFeed.heal();
          break;
        case "ou_heal":
          this.orderFeed.heal();
          break;
        case "cancel_latency_off":
          this.cancelLatency(null);
          break;
        default:
          return Response.json({ ok: false, error: `unknown fault ${f.kind ?? "(none)"}` }, { status: 400 });
      }
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  }

  /**
   * F3 merge — the base mock now reports an untriggered stop as "trigger pending" itself, via this
   * hook. angel-sim's engine owns the trigger: a stop is triggered once the engine says so (or a test
   * called trigger()); an order without sim metadata keeps angel-sim's old reading ("open").
   */
  protected override isStopTriggered(o: MockOrder): boolean {
    const m = this.meta.get(o.orderid);
    return m === undefined || m.triggered || this.triggered.has(o.orderid);
  }

  protected override bookRow(o: MockOrder): Record<string, unknown> {
    const m = this.meta.get(o.orderid);
    return {
      ...super.bookRow(o),
      duration: "DAY",
      unfilledshares: String(Math.max(0, o.quantity - o.filled)),
      text: m?.text ?? "",
      updatetime: m ? this.angelTime(m.updatedAt) : "",
      exchorderupdatetime: m ? this.angelTime(m.updatedAt) : "",
    };
  }

  // ── order lifecycle ───────────────────────────────────────────────────────────────────────

  protected override changed(o: MockOrder, why: OrderChange): void {
    const now = this.opts.clock.now();
    let m = this.meta.get(o.orderid);
    if (!m) {
      m = { placedAt: now, arrived: false, triggered: false, resting: false, text: "", updatedAt: now };
      this.meta.set(o.orderid, m);
    }
    m.updatedAt = now;
    this.log(why, o.orderid, { status: o.status, filled: o.filled, avg: o.avg });
    switch (why) {
      case "placed":
        this.push(o, "placed");
        this.opts.clock.setTimeout(() => this.arrive(o), this.opts.exchangeLatencyMs);
        return;
      case "modified":
        this.push(o, "modified");
        this.opts.clock.setTimeout(() => this.matchOne(o, false), this.opts.exchangeLatencyMs);
        return;
      case "cancel_pending":
        this.opts.clock.setTimeout(() => {
          if (!this.pendingCancels.delete(o.orderid)) return;
          if (o.status !== "open") return; // it filled meanwhile — the cancel was too late
          o.status = "cancelled";
          this.changed(o, "cancelled");
        }, this.cancelLatencyMs);
        return;
      default:
        this.push(o, why);
    }
  }

  /**
   * F4 — the sim's price key of an order: equity by its bare symbol (as before); an NFO contract by
   * its TRADINGSYMBOL (Angel's symbolname for NFO is the underlying, shared by every expiry).
   */
  private simSymbol(o: MockOrder): string {
    return o.exchange === "NFO" || o.exchange === "MCX" ? o.tradingsymbol : o.symbolname;
  }

  /**
   * MCX M7 Part B — what MCX refuses from an algo order, as an RMS rejection after the ack (Angel's
   * async "rejected"): MARKET / SL-M (algo market orders are refused: CTCL §11.4.6), a quantity that is
   * not a positive multiple of the lot, above the maximum order size (freeze_qty, or a drill's tighter
   * one), or a price off the tick. null = accepted. NSE / NFO orders are never checked here.
   */
  private mcxRejectReason(o: MockOrder): string | null {
    if (o.exchange !== "MCX") return null;
    if (o.ordertype === "MARKET" || o.ordertype === "STOPLOSS_MARKET") return "RMS:Rule: market orders are not allowed for algo orders on MCX (sim)";
    const f = this.mcxFacts.get(o.symboltoken);
    if (!f) return "RMS:Rule: invalid symboltoken for MCX (sim)";
    if (!(o.quantity > 0) || o.quantity % f.lot !== 0) return `RMS:Rule: quantity ${o.quantity} is not a multiple of the lot size ${f.lot} (sim)`;
    const max = this.mcxMaxOverride.get(o.symboltoken) ?? f.maxQty;
    if (o.quantity > max) return `RMS:Rule: quantity ${o.quantity} exceeds the maximum order size ${max} (sim)`;
    const offTick = (p: number): boolean => p > 0 && Math.abs(Math.round(p / f.tick) * f.tick - p) > 1e-6;
    if (offTick(o.price) || offTick(o.triggerprice)) return `RMS:Rule: price is not a multiple of the tick size ${f.tick} (sim)`;
    return null;
  }

  /** MCX M7 Part B — is the order's exchange in session at `t`? MCX by its own session; the rest by NSE's. */
  private orderInSession(o: MockOrder, t: number): boolean {
    return o.exchange === "MCX" ? this.inMcxSession(t) : this.inSession(t);
  }

  private arrive(o: MockOrder): void {
    if (o.status !== "open") return;
    const m = this.meta.get(o.orderid);
    if (m) m.arrived = true;
    if (this.arrivalReject?.fn(o)) {
      this.reject(o, this.arrivalReject.reason);
      return;
    }
    const mcxReason = this.mcxRejectReason(o);
    if (mcxReason) {
      this.reject(o, mcxReason);
      return;
    }
    const symbol = this.simSymbol(o);
    const px = this.ltp(symbol);
    const reason = this.engine.validate(this.view(o), px);
    if (reason) {
      this.reject(o, reason);
      return;
    }
    if (!this.orderInSession(o, this.opts.clock.now()) || px === null) return; // matched on the first in-session point
    this.matchOne(o, true, px);
  }

  private reject(o: MockOrder, reason: string): void {
    o.status = "rejected";
    const m = this.meta.get(o.orderid);
    if (m) m.text = reason;
    this.changed(o, "rejected");
  }

  private view(o: MockOrder): MatchOrder {
    const m = this.meta.get(o.orderid);
    return {
      side: o.transactiontype,
      type: (["MARKET", "LIMIT", "STOPLOSS_MARKET", "STOPLOSS_LIMIT"].includes(o.ordertype) ? o.ordertype : "MARKET") as SimOrderType,
      qty: o.quantity,
      filled: o.filled,
      price: o.price,
      trigger: o.triggerprice,
      triggered: m?.triggered ?? false,
      resting: m?.resting ?? false,
      placedAt: m?.placedAt ?? this.opts.clock.now(),
    };
  }

  private matchOne(o: MockOrder, arrival: boolean, price?: number, at?: number): void {
    if (o.status !== "open") return;
    const px = price ?? this.ltp(this.simSymbol(o));
    if (px === null) return;
    const tick = this.symbolInfo.get(this.simSymbol(o))?.tick ?? 0.05;
    const m = this.meta.get(o.orderid);
    const acts = this.engine.step(this.view(o), px, tick, at ?? this.opts.clock.now(), arrival);
    for (const a of acts) {
      if (o.status !== "open") break;
      if (a.kind === "rest") {
        if (m) m.resting = true;
        this.log("rest", o.orderid, { ltp: px });
      } else if (a.kind === "trigger") {
        if (m) m.triggered = true;
        this.log("trigger", o.orderid, { ltp: px });
        this.push(o, "modified");
      } else if (a.kind === "expire") {
        o.status = "cancelled";
        if (m) m.text = "limit order expired (sim limitTimeoutMs)";
        this.changed(o, "cancelled");
      } else if (a.kind === "fill") {
        this.fill(o.orderid, a.price, a.qty);
      }
    }
  }

  private inSession(t: number): boolean {
    return t >= this.openMs && t < this.closeMs;
  }

  private inMcxSession(t: number): boolean {
    return t >= this.mcxOpenMs && t < this.mcxCloseMs;
  }

  private inPreOpen(t: number): boolean {
    return (t >= this.preOpenFrom && t < this.preOpenTo) || (t >= this.postCloseFrom && t < this.postCloseTo);
  }

  /** May a token of `exchangeType` tick at `t`? MCX in its session; the rest in NSE's session or pre-open. */
  private ticksAt(exchangeType: number, t: number): boolean {
    return exchangeType === MCX_TYPE ? this.inMcxSession(t) : this.inSession(t) || this.inPreOpen(t);
  }

  /**
   * One price-loop pass: replay every point since the last pass, match, then tick the sockets. MCX M7
   * Part B: NSE / NFO and MCX each match and tick in their own session and close separately (a day with
   * no MCX session behaves exactly as before).
   */
  private pass(): void {
    const now = this.opts.clock.now();
    if (now >= this.closeMs && !this.sessionClosed) this.closeSession("NSE");
    if (this.mcxRmsMs && now >= this.mcxRmsMs && !this.mcxRmsDone && this.inMcxSession(now)) {
      this.mcxRmsDone = true;
      this.rmsSquareOffMcx();
    }
    if (this.opts.mcxSession && now >= this.mcxCloseMs && !this.mcxSessionClosed) this.closeSession("MCX");
    const nseOpen = this.inSession(now);
    const mcxOpen = this.inMcxSession(now);
    if (!nseOpen && !mcxOpen) {
      if (this.inPreOpen(now)) for (const ws of this.wsSockets.ltp) this.emitTo(ws);
      return;
    }
    const from = this.lastT;
    this.lastT = now;
    for (const symbol of this.symbolInfo.keys()) {
      if (!(this.symbolInfo.get(symbol)!.exchangeType === MCX_TYPE ? mcxOpen : nseOpen)) continue;
      const pts = this.opts.source.pointsBetween(symbol, from, now);
      if (pts.length === 0) {
        if (!this.ltpNow.has(symbol)) {
          const p = this.opts.source.priceAt(symbol, now);
          if (p !== null) this.ltpNow.set(symbol, p);
        }
        continue;
      }
      const working = this.orders.filter((o) => o.status === "open" && this.simSymbol(o) === symbol);
      for (const pt of pts) {
        this.ltpNow.set(symbol, pt.price);
        for (const o of working) if (o.status === "open" && this.meta.get(o.orderid)?.arrived === true) this.matchOne(o, false, pt.price, pt.t);
      }
    }
    for (const ws of this.wsSockets.ltp) this.emitTo(ws);
  }

  private emitTo(ws: ServerWebSocket<WsData>, snapshot = false): void {
    const now = this.opts.clock.now();
    for (const key of ws.data.subs) {
      const info = this.tokenToSymbol.get(key);
      if (!info) continue;
      if (!snapshot && !this.ticksAt(info.exchangeType, now)) continue;
      if (this.muted.size > 0 && this.muted.has(key.slice(key.indexOf(":") + 1))) continue;
      const px = this.ltp(info.symbol);
      if (px === null) continue;
      const token = key.slice(key.indexOf(":") + 1);
      try {
        this.wsSend(ws, ltpFrame(token, Math.round(px * 100), info.exchangeType, now, ++this.frameSeq));
      } catch {
        /* socket closing */
      }
    }
  }

  /** The exchange closes: its working orders are cancelled (NSE: every non-MCX order; MCX: MCX ones). */
  private closeSession(which: "NSE" | "MCX"): void {
    if (which === "NSE") this.sessionClosed = true;
    else this.mcxSessionClosed = true;
    for (const o of this.orders) {
      if (o.status !== "open") continue;
      if ((o.exchange === "MCX") !== (which === "MCX")) continue;
      o.status = "cancelled";
      const m = this.meta.get(o.orderid);
      if (m) m.text = "cancelled by the exchange at the close";
      this.changed(o, "cancelled");
    }
    this.log(which === "NSE" ? "session_closed" : "mcx_session_closed");
  }

  // ── order-update pushes ───────────────────────────────────────────────────────────────────

  private angelTime(ms: number): string {
    const d = new Date(ms + IST_MS);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  }

  private abCode(o: MockOrder, why: OrderChange | "placed" | "modified"): string {
    if (o.status === "complete") return "AB05";
    if (o.status === "cancelled") return "AB02";
    if (o.status === "rejected") return "AB03";
    const m = this.meta.get(o.orderid);
    if (o.ordertype.startsWith("STOPLOSS") && m && !m.triggered) return "AB10";
    return why === "modified" ? "AB04" : "AB01";
  }

  /** Build the order-update message for `o` in the configured shape. */
  orderUpdateMessage(o: MockOrder, why: OrderChange | "placed" | "modified"): Record<string, unknown> {
    const m = this.meta.get(o.orderid);
    const status = this.statusWord(o);
    const t = this.angelTime(m?.updatedAt ?? this.opts.clock.now());
    const data: Record<string, unknown> = {
      variety: o.variety,
      ordertype: o.ordertype,
      producttype: o.producttype,
      duration: "DAY",
      price: o.price,
      triggerprice: o.triggerprice,
      quantity: String(o.quantity),
      disclosedquantity: "0",
      squareoff: 0,
      stoploss: 0,
      trailingstoploss: 0,
      tradingsymbol: o.tradingsymbol,
      transactiontype: o.transactiontype,
      exchange: o.exchange,
      symboltoken: o.symboltoken,
      ordertag: o.ordertag ?? "",
      instrumenttype: "",
      averageprice: o.avg,
      filledshares: String(o.filled),
      unfilledshares: String(Math.max(0, o.quantity - o.filled)),
      orderid: o.orderid,
      text: m?.text ?? "",
      status,
      orderstatus: status,
      updatetime: t,
      exchtime: t,
      exchorderupdatetime: t,
      fillid: "",
      filltime: "",
      parentorderid: "",
    };
    if (this.opts.orderUpdateShape === "flat") return data;
    return {
      "user-id": this.opts.clientCode,
      "status-code": "200",
      "order-status": this.abCode(o, why),
      "error-message": o.status === "rejected" ? (m?.text ?? "") : "",
      orderData: data,
    };
  }

  /** Every socket message to the core goes through here (skip clock: counted when not dropped). */
  private wsSend(ws: ServerWebSocket<WsData>, data: string | Uint8Array | ArrayBuffer | Buffer): number {
    const n = ws.send(data as string);
    if (n !== 0) this.opts.wsCounters.sentToCore();
    return n;
  }

  private push(o: MockOrder, why: OrderChange | "placed" | "modified"): void {
    const msg = JSON.stringify(this.orderUpdateMessage(o, why));
    let delivered = 0;
    for (const ws of this.wsSockets.ou) {
      try {
        this.wsSend(ws, msg);
        delivered += 1;
      } catch {
        /* closing */
      }
    }
    this.pushes.push({ at: this.opts.clock.now(), orderid: o.orderid, status: this.statusWord(o), delivered });
    if (this.pushes.length > 50_000) this.pushes.splice(0, 10_000);
  }
}
