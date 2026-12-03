// Test-infra fixture (tests/sim/skipAgent.test.ts): a stand-in CORE process for the skip clock's
// core-side agent. It installs the sim clock + installSkipAgent exactly as src/sim/clockPreload.ts
// does, then exercises what the agent must account for (a timer, a fetch, an inbound request, a ws
// handshake + messages) on its OWN loopback servers, printing the shared state after each step as
// one JSON line. Usage: bun tests/fixtures/skipAgentChild.ts <shm path>   (SIM_CLOCK in the env)

import { SimClock, installSimClock } from "../../src/sim/clock.ts";
import { SLOT, SkipShm, installSkipAgent } from "../../src/sim/skipClock.ts";

const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const pause = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));

const shm = new SkipShm(process.argv[2]!, false);
const clock = SimClock.fromEnv(process.env, undefined, shm.source());
installSimClock(clock);
installSkipAgent(clock, shm, { setInterval: realSetInterval });
const f = shm.f;
const snap = (step: string, extra: Record<string, unknown> = {}): void => {
  const pick = (k: keyof typeof SLOT) => f[SLOT[k]];
  console.log(
    JSON.stringify({
      step,
      now: clock.now(),
      pid: pick("CORE_PID"),
      seq: pick("CORE_SEQ"),
      idleSeq: pick("CORE_IDLE_SEQ"),
      busy: pick("CORE_BUSY"),
      nextDue: Number.isFinite(pick("CORE_NEXT_DUE")!) ? pick("CORE_NEXT_DUE") : null,
      beatAgeMs: clock.wallNow() - pick("CORE_BEAT")!,
      wsRecv: pick("WS_TO_CORE_RECV"),
      wsSent: pick("WS_FROM_CORE_SENT"),
      selfPid: process.pid,
      ...extra,
    }),
  );
};

await pause(30);
snap("installed");

// 1. arming a sim timer is activity, and its due time is published at the next idle
const armedAt = clock.now();
clock.setTimeout(() => {}, 60_000);
await pause(30);
snap("armed", { expectDue: armedAt + 60_000 });

// 2. an inbound request + an outbound fetch (+ its body) are in flight until they settle
let release!: () => void;
const gate = new Promise<void>((r) => (release = r));
let entered = false;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req, srv) {
    if (srv.upgrade(req)) return undefined;
    entered = true;
    await gate;
    return new Response("ok");
  },
  websocket: {
    open(ws) {
      ws.send("one");
      ws.send("two");
      ws.send("three");
    },
    message() {},
  },
});
const inflight = fetch(`http://127.0.0.1:${server.port}/`).then((r) => r.text());
while (!entered) await pause(2); // the request has reached the handler: both ends are in flight
await pause(5);
snap("fetching");
release();
await inflight;
await pause(30);
snap("fetched");

// 3. a ws handshake is in flight until open; received and sent messages are counted
const { default: WebSocket } = await import("ws");
const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
snap("connecting");
let got = 0;
await new Promise<void>((r) =>
  ws.on("message", () => {
    if (++got === 3) r();
  }),
);
ws.send("a");
ws.send("b");
await pause(30);
snap("ws");
ws.close();
server.stop(true);
process.exit(0);
