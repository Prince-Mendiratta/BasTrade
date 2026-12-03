// Boot the NEW core (feat/v2 src/index.ts, unmodified, via the repo's CoreProcess + clock preload)
// against a migrated COPY of prod's DB, with the repo's angel-sim on OS-picked loopback ports.
//   bun boot-new.ts <repo> <copy.db> <workDir> observe|exercise
// observe : health + dashboard API + wrong/empty-secret webhooks; no writes through the API.
// exercise: (a separate copy) set a webhook secret + live lane + capital + a v2 and a v3 symbol, send
//           one correctly-signed BUY, check the order types the sim received. Never prints a secret.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [repo, dbPath, workDir, phase] = process.argv.slice(2) as [string, string, string, "observe" | "exercise"];
const { AngelSim } = await import(`${repo}/src/sim/angelSim.ts`);
const { SimClock } = await import(`${repo}/src/sim/clock.ts`);
const { CoreProcess } = await import(`${repo}/src/sim/coreProcess.ts`);
const { ScriptedPaths } = await import(`${repo}/src/sim/replay.ts`);

const DATE = process.env.DRY_DATE ?? "2026-12-07"; // Monday after the Saturday cutover
const START = process.env.DRY_START ?? "09:12:00";
const SPEED = Number(process.env.DRY_SPEED ?? 10);
const END = process.env.DRY_END ?? "09:20:30";
const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const p = typeof a === "object" && a ? a.port : 0;
      s.close(() => res(p));
    });
  });

const clock = new SimClock({ wallEpochMs: Date.now() + 300, segments: [{ at: Date.parse(`${DATE}T${START}+05:30`), speed: SPEED }] });
const instruments = [
  { token: "90001", symbol: "SIMEQ-EQ", name: "SIMEQ", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" },
  { token: "90002", symbol: "SIMEQB-EQ", name: "SIMEQB", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" },
  // Angel's real master always carries NFO FUTIDX and MCX FUTCOM rows (as src/sim/world.ts adds them).
  { token: "99990001", symbol: "SIMIDX07DEC27FUT", name: "SIMIDX", exch_seg: "NFO", tick_size: "10.000000", lotsize: "1", instrumenttype: "FUTIDX", expiry: "07DEC2027", strike: "-1.000000", freeze_qty: "1801" },
  { token: "99990002", symbol: "SIMCOM07DEC27FUT", name: "SIMCOM", exch_seg: "MCX", tick_size: "100.000000", lotsize: "1", instrumenttype: "FUTCOM", expiry: "07DEC2027", strike: "0.000000", freeze_qty: "100" },
];
const source = new ScriptedPaths({ SIMEQ: { tick: 0.05, points: [["09:00:00", 1000]] }, SIMEQB: { tick: 0.05, points: [["09:00:00", 500]] } }, DATE);
const sim = new AngelSim({ clock, instruments, source, date: DATE, fill: { seed: 1 }, orderUpdateShape: "nested" });
const urls = await sim.serve();
const port = await freePort();
const password = `dry-${randomBytes(12).toString("hex")}`;
const core = new CoreProcess({
  workDir,
  env: {
    BASTRADE_INSTANCE: "test",
    PORT: String(port),
    BIND_HOST: "127.0.0.1",
    DB_PATH: dbPath,
    DASHBOARD_PASSWORD: password,
    SESSION_SECRET: randomBytes(32).toString("hex"),
    ANGEL_API_KEY: "sim-api-key",
    ANGEL_CLIENT_CODE: "SIM001",
    ANGEL_MPIN: "0000",
    ANGEL_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
    ANGEL_REST_BASE_URL: urls.rest,
    ANGEL_WS_URL: urls.ws,
    ANGEL_ORDER_UPDATE_URL: urls.orderUpdates,
    ANGEL_INSTRUMENT_MASTER_URL: urls.scripMaster,
    ANGEL_INSTRUMENT_MASTER_CACHE_PATH: join(workDir, "scripmaster.json"),
    ORDERTAG_ECHO_VERIFIED: "1",
    AUTO_MINT_SESSION: "1",
    RECORDER_ENABLED: "0",
    SIM_CLOCK: clock.toEnv(),
  },
  readyTimeoutMs: 60_000,
});
const out: Record<string, unknown> = { phase, simDate: DATE, simStart: START, speed: SPEED, corePort: port };
const simNow = () => new Date(clock.now() + 5.5 * 3_600_000).toISOString().slice(11, 19);
const sleepUntilSim = async (hms: string) => {
  const at = Date.parse(`${DATE}T${hms}+05:30`);
  while (clock.now() < at) await Bun.sleep(100);
};
let cookie = "";
const api = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(`${core.url}${path}`, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}), "content-type": "application/json" }, redirect: "manual" });
  const text = await r.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: r.status, body };
};
const webhook = async (secret: string, symbol: string, action = "BUY", price = 1000, barTime = `${DATE}T03:45:00Z`) => {
  const body = readFileSync(join(repo, "contracts", action === "BUY" ? "tv-alert.buy.json" : "tv-alert.sell.json"), "utf8")
    .replace("PASTE-YOUR-WEBHOOK-SECRET-HERE", secret)
    .replace("{{ticker}}", symbol)
    .replace("{{exchange}}", "NSE")
    .replace("{{close}}", String(price))
    .replace("{{time}}", barTime)
    .replace("{{timenow}}", new Date(clock.now()).toISOString());
  const r = await fetch(`${core.url}/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "manual" });
  return { status: r.status, body: await r.json().catch(() => null) };
};

let failure: unknown = null;
try {
  const t0 = performance.now();
  await core.start();
  out.boot_wall_ms = Math.round(performance.now() - t0);
  out.ready_at_sim = simNow();
  out.health = (await api("/health")).body;
  out.health_live_preopen = await api("/health/live");
  out.health_ready_preopen = await api("/health/ready");
  const login = await fetch(`${core.url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }), redirect: "manual" });
  out.login_status = login.status;
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  out.api_status = await api("/api/status");
  out.api_order_settings = await api("/api/order-settings");
  out.api_symbols = await api("/api/symbols");
  out.api_settings = await api("/api/settings");
  out.api_futures_settings = await api("/api/futures-settings");
  out.api_positions = await api("/api/positions");
  out.webhook_wrong_secret = await webhook(`wrong-${randomBytes(8).toString("hex")}`, "SIMEQ");
  out.webhook_empty_secret = await webhook("", "SIMEQ");
  if (phase === "exercise") {
    const secret = randomBytes(24).toString("hex");
    out.put_settings = (await api("/api/settings", { method: "PUT", body: JSON.stringify({ webhookSecret: secret, globalPaperMode: false }) })).status;
    out.put_capital = await api("/api/capital", { method: "POST", body: JSON.stringify({ amount: 100000 }) });
    out.add_v2 = await api("/api/symbols", { method: "POST", body: JSON.stringify({ create: true, symbol: "SIMEQ", enabled: true, product: "MIS", qty: 2, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, paperMode: false, allowLong: true, allowShort: false }) });
    out.add_v3 = await api("/api/symbols", { method: "POST", body: JSON.stringify({ create: true, symbol: "SIMEQB", enabled: true, product: "MIS", qty: 2, slPct: 1, targetPct: 2, bandLowerPct: 1, bandUpperPct: 1, paperMode: false, allowLong: true, allowShort: true, signalMode: "v3_long_short_exit", slPoints: 10 }) });
    out.arm = await api("/api/kill-switch", { method: "POST", body: JSON.stringify({ armed: true }) });
    out.mode_v2 = await api("/api/symbols/SIMEQ/mode", { method: "POST", body: JSON.stringify({ mode: "live" }) });
    out.mode_v3 = await api("/api/symbols/SIMEQB/mode", { method: "POST", body: JSON.stringify({ mode: "live" }) });
    await sleepUntilSim("09:16:00");
    out.webhook_right_secret_v2 = await webhook(secret, "SIMEQ", "BUY", 1000, `${DATE}T03:45:00Z`);
    out.webhook_right_secret_v3 = await webhook(secret, "SIMEQB", "BUY", 500, `${DATE}T03:45:00Z`);
    await sleepUntilSim("09:19:00");
    const st = (await (await fetch(`${urls.rest}/sim/state`)).json()) as { orders: Record<string, unknown>[] };
    out.sim_orders = st.orders.map((o) => ({ symbol: o.tradingsymbol, side: o.transactiontype, type: o.ordertype, variety: o.variety, product: o.producttype, qty: o.quantity, price: o.price, trigger: o.triggerprice, status: o.status }));
    out.api_positions_after = await api("/api/positions");
  }
  await sleepUntilSim(END); // default: past the open + the 2-min feed grace (in-market readiness)
  out.health_live_open = await api("/health/live");
  out.health_ready_open = await api("/health/ready");
  out.api_status_open = await api("/api/status");
  out.stopped_at_sim = simNow();
} catch (e) {
  failure = e;
  out.error = e instanceof Error ? e.message : String(e);
} finally {
  out.core_exit_code = await core.stop(20_000).catch((e: unknown) => `stop failed: ${String(e)}`);
  out.core_exits = core.exits;
  await sim.stop();
  out.sim_logins = sim.logins;
}
console.log(JSON.stringify(out, null, 2));
if (failure) process.exit(1);
