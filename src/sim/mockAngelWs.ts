// Wave 2 R3a — hermetic mock SmartAPI WebSockets (Bun.serve on an OS-picked port; never Angel).
//
// One class serves either the binary LTP feed or the JSON order-update feed:
//   • every handshake's headers are captured (`connections`), JSON text frames are kept (`frames`),
//     the text keepalive "ping" is counted and answered with "pong" (Angel's heartbeat) unless
//     `answerPings` is off;
//   • `rejectHandshakes` answers the upgrade with HTTP 401 (an expired token at Angel's gateway);
//   • `refuse` stops the listener altogether (connection refused: a network failure);
//   • `emitLtp(token, paise, exchangeType)` pushes a 47-byte LTP frame; `emitJson` a text frame;
//   • `dropAll()` terminates every socket.
// `startBlackholeWs()` is the half-open case: it completes the WebSocket handshake, then never
// sends or answers anything (no pong, no ticks) while the TCP connection stays up.

import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { ServerWebSocket } from "bun";

export function ltpFrame(token: string, ltpPaise: number, exchangeType = 1, exchangeTsMs = Date.now(), seq = 1): Buffer {
  const buf = Buffer.alloc(47);
  buf.writeInt8(1, 0); // subscription_mode = LTP
  buf.writeInt8(exchangeType, 1);
  buf.write(token, 2, "ascii");
  buf.writeBigInt64LE(BigInt(seq), 27);
  buf.writeBigInt64LE(BigInt(Math.floor(exchangeTsMs)), 35);
  buf.writeInt32LE(ltpPaise, 43);
  return buf;
}

interface Conn {
  headers: Record<string, string>;
}

export class MockAngelWs {
  readonly connections: Conn[] = [];
  readonly frames: unknown[] = [];
  pings = 0;
  answerPings = true;
  rejectHandshakes = false;
  /** R3a — when set, a handshake whose headers it refuses is answered 401 (a dead token). */
  authorize: ((headers: Record<string, string>) => boolean) | null = null;
  handshakes = 0;
  private sockets = new Set<ServerWebSocket<Conn>>();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private port = 0;

  start(): string {
    if (this.server) return `ws://127.0.0.1:${this.port}`;
    this.server = Bun.serve<Conn>({
      port: this.port,
      hostname: "127.0.0.1",
      fetch: (req, server) => {
        this.handshakes += 1;
        if (this.rejectHandshakes) return new Response("Invalid Token", { status: 401 });
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => (headers[k] = v));
        if (this.authorize && !this.authorize(headers)) return new Response("Invalid Token", { status: 401 });
        if (server.upgrade(req, { data: { headers } })) return undefined;
        return new Response("upgrade required", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.sockets.add(ws);
          this.connections.push(ws.data);
        },
        message: (ws, msg) => {
          const text = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
          if (text === "ping") {
            this.pings += 1;
            if (this.answerPings) ws.send("pong");
            return;
          }
          try {
            this.frames.push(JSON.parse(text));
          } catch {
            /* ignore */
          }
        },
        close: (ws) => {
          this.sockets.delete(ws);
        },
      },
    });
    this.port = this.server.port ?? 0;
    return `ws://127.0.0.1:${this.port}`;
  }

  /** Stop listening (connection refused) — `start()` again re-binds the SAME port. */
  refuse(): void {
    this.dropAll();
    this.server?.stop(true);
    this.server = null;
  }

  stop(): void {
    this.refuse();
  }

  get open(): number {
    return this.sockets.size;
  }

  emitLtp(token: string, ltpPaise: number, exchangeType = 1): void {
    const f = ltpFrame(token, ltpPaise, exchangeType);
    for (const s of this.sockets) s.send(f);
  }

  emitJson(obj: unknown): void {
    const t = JSON.stringify(obj);
    for (const s of this.sockets) s.send(t);
  }

  dropAll(): void {
    for (const s of [...this.sockets]) {
      try {
        s.terminate();
      } catch {
        /* gone */
      }
    }
    this.sockets.clear();
  }

  /** Subscribe / unsubscribe frames (action 1 / 0) in arrival order. */
  subscriptionFrames(): { action: number; tokenList: { exchangeType: number; tokens: string[] }[] }[] {
    return this.frames
      .filter((f): f is { action: number; params: { tokenList: { exchangeType: number; tokens: string[] }[] } } => {
        const a = (f as { action?: unknown }).action;
        return a === 0 || a === 1;
      })
      .map((f) => ({ action: f.action, tokenList: f.params.tokenList }));
  }
}

export interface Blackhole {
  url: string;
  /** Handshakes completed. */
  accepted: () => number;
  stop: () => void;
}

/** A server that completes the WebSocket handshake and then goes silent (a half-open socket). */
export async function startBlackholeWs(): Promise<Blackhole> {
  const sockets = new Set<Socket>();
  let accepted = 0;
  const srv: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => sockets.delete(sock));
    let buf = "";
    let upgraded = false;
    sock.on("data", (d) => {
      if (upgraded) return; // swallow every frame, answer nothing
      buf += d.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      const key = /sec-websocket-key:\s*(\S+)/i.exec(buf)?.[1] ?? "";
      const acceptKey = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
      );
      upgraded = true;
      accepted += 1;
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `ws://127.0.0.1:${port}`,
    accepted: () => accepted,
    stop: () => {
      for (const s of sockets) s.destroy();
      srv.close();
    },
  };
}

/** Spin until `predicate()` is true or the timeout elapses. */
export async function waitFor(predicate: () => boolean, timeoutMs = 2000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
