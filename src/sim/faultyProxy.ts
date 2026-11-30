// Wave 2 T1 — a TCP proxy in front of each angel-sim WebSocket, so socket faults happen at the
// TRANSPORT level exactly as they do on a real network:
//   drop()           every connection is reset (the client sees a close / ECONNRESET);
//   refuse(ms)       for `ms`, new connections are accepted and reset at once (a dead endpoint);
//   heal()           end a refusal / half-open now (stalled connections are reset).
//   halfOpen(ms)     for `ms`, NOTHING flows on existing or new connections in either direction while
//                    the TCP connections stay up (no ticks, no pong, no handshake answer). When it
//                    ends, the stalled connections are reset (a half-open socket never comes back).
// `ms` is measured by the caller's clock (angel-sim passes sim time through `schedule`).

import { createServer, connect, type Server, type Socket } from "node:net";

/** RST where supported (Node ≥ 18.3 / Bun), else a plain destroy. */
function reset(s: Socket): void {
  const r = (s as unknown as { resetAndDestroy?: () => void }).resetAndDestroy;
  if (typeof r === "function") r.call(s);
  else s.destroy();
}

interface Pair {
  client: Socket;
  upstream: Socket;
  stalled: boolean;
}

export class FaultyProxy {
  private server: Server | null = null;
  private readonly pairs = new Set<Pair>();
  private refusing = false;
  private blackhole = false;
  /** Connections accepted / reset by refuse / currently stalled. */
  accepted = 0;
  refused = 0;
  port = 0;

  constructor(
    private readonly upstreamPort: number,
    private readonly schedule: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms),
  ) {}

  async start(port = 0): Promise<number> {
    this.server = createServer((client) => this.onConnection(client));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return this.port;
  }

  private onConnection(client: Socket): void {
    client.on("error", () => {});
    if (this.refusing) {
      this.refused += 1;
      reset(client);
      return;
    }
    this.accepted += 1;
    const upstream = connect(this.upstreamPort, "127.0.0.1");
    upstream.on("error", () => client.destroy());
    const pair: Pair = { client, upstream, stalled: this.blackhole };
    this.pairs.add(pair);
    client.on("data", (d) => {
      if (!pair.stalled) upstream.write(d);
    });
    upstream.on("data", (d) => {
      if (!pair.stalled) client.write(d);
    });
    const done = (): void => {
      this.pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("close", done);
    upstream.on("close", done);
  }

  /** Open client connections. */
  get open(): number {
    return this.pairs.size;
  }

  drop(): void {
    for (const p of [...this.pairs]) {
      reset(p.client);
      p.upstream.destroy();
    }
    this.pairs.clear();
  }

  refuse(ms: number): void {
    this.refusing = true;
    this.drop();
    this.schedule(() => {
      this.refusing = false;
    }, ms);
  }

  /** End any refusal / half-open NOW (stalled half-open connections are reset: they never come back). */
  heal(): void {
    this.refusing = false;
    this.endHalfOpen();
  }

  private endHalfOpen(): void {
    this.blackhole = false;
    for (const p of [...this.pairs]) {
      if (!p.stalled) continue;
      reset(p.client);
      p.upstream.destroy();
      this.pairs.delete(p);
    }
  }

  halfOpen(ms: number): void {
    this.blackhole = true;
    for (const p of this.pairs) p.stalled = true;
    this.schedule(() => this.endHalfOpen(), ms);
  }

  async stop(): Promise<void> {
    this.drop();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }
}
