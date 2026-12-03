// Boot the OLD core (23a91b2, a temp worktree) on a copy, with the OLD repo's angel-sim on loopback:
// health, /api/status, /api/positions, then a webhook secret + capital confirm and ONE correctly-signed
// BUY SIMEQ, and the order types the sim received. Never prints a secret.
//   [DRY_DATE= DRY_START= DRY_SPEED= DRY_ALERT_AT= DRY_CHECK_AT= DRY_BAR=] bun boot-old.ts <oldRepo> <copy.db> <workDir>
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [repo, dbPath, workDir] = process.argv.slice(2) as [string, string, string];
const { AngelSim } = await import(`${repo}/src/sim/angelSim.ts`);
const { SimClock } = await import(`${repo}/src/sim/clock.ts`);
const { CoreProcess } = await import(`${repo}/src/sim/coreProcess.ts`);
const { ScriptedPaths } = await import(`${repo}/src/sim/replay.ts`);

const DATE = process.env.DRY_DATE ?? "2026-12-08";
const START = process.env.DRY_START ?? "09:13:00";
const SPEED = Number(process.env.DRY_SPEED ?? 10);
const ALERT_AT = process.env.DRY_ALERT_AT ?? "09:16:00";
const CHECK_AT = process.env.DRY_CHECK_AT ?? "09:19:00";
const clock = new SimClock({ wallEpochMs: Date.now() + 300, segments: [{ at: Date.parse(`${DATE}T${START}+05:30`), speed: SPEED }] });
const instruments = [
  { token: "90001", symbol: "SIMEQ-EQ", name: "SIMEQ", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" },
  { token: "90002", symbol: "SIMEQB-EQ", name: "SIMEQB", exch_seg: "NSE", tick_size: "5.000000", lotsize: "1", instrumenttype: "", expiry: "", strike: "-1.000000" },
  { token: "99990001", symbol: "SIMIDX07DEC27FUT", name: "SIMIDX", exch_seg: "NFO", tick_size: "10.000000", lotsize: "1", instrumenttype: "FUTIDX", expiry: "07DEC2027", strike: "-1.000000", freeze_qty: "1801" },
];
const source = new ScriptedPaths({ SIMEQ: { tick: 0.05, points: [["09:00:00", 1000]] }, SIMEQB: { tick: 0.05, points: [["09:00:00", 500]] } }, DATE);
const sim = new AngelSim({ clock, instruments, source, date: DATE, fill: { seed: 1 }, orderUpdateShape: "nested" });
const urls = await sim.serve();
const port = await new Promise<number>((res) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => {
    const a = s.address();
    s.close(() => res(typeof a === "object" && a ? a.port : 0));
  });
});
const password = `dry-${randomBytes(12).toString("hex")}`;
const core = new CoreProcess({
  workDir,
  env: {
    BASTRADE_INSTANCE: "test", PORT: String(port), BIND_HOST: "127.0.0.1", DB_PATH: dbPath, DASHBOARD_PASSWORD: password,
    SESSION_SECRET: randomBytes(32).toString("hex"), ANGEL_API_KEY: "sim-api-key", ANGEL_CLIENT_CODE: "SIM001", ANGEL_MPIN: "0000",
    ANGEL_TOTP_SECRET: "JBSWY3DPEHPK3PXP", ANGEL_REST_BASE_URL: urls.rest, ANGEL_WS_URL: urls.ws, ANGEL_ORDER_UPDATE_URL: urls.orderUpdates,
    ANGEL_INSTRUMENT_MASTER_URL: urls.scripMaster, ANGEL_INSTRUMENT_MASTER_CACHE_PATH: join(workDir, "scripmaster.json"),
    ORDERTAG_ECHO_VERIFIED: "1", AUTO_MINT_SESSION: "1", RECORDER_ENABLED: "0", SIM_CLOCK: clock.toEnv(),
  },
  readyTimeoutMs: 60_000,
});
const out: Record<string, unknown> = { code: "OLD 23a91b2", simDate: DATE };
let cookie = "";
const api = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(`${core.url}${path}`, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}), "content-type": "application/json" }, redirect: "manual" });
  const t = await r.text();
  let body: unknown = t;
  try { body = JSON.parse(t); } catch {}
  return { status: r.status, body };
};
const until = async (hms: string) => { const at = Date.parse(`${DATE}T${hms}+05:30`); while (clock.now() < at) await Bun.sleep(100); };
try {
  await core.start();
  out.health = (await api("/health")).body;
  const login = await fetch(`${core.url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }), redirect: "manual" });
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  out.api_status = await api("/api/status");
  out.api_positions = await api("/api/positions");
  const secret = randomBytes(24).toString("hex");
  out.put_settings = (await api("/api/settings", { method: "PUT", body: JSON.stringify({ webhookSecret: secret }) })).status;
  out.put_capital = (await api("/api/capital", { method: "POST", body: JSON.stringify({ amount: 100000 }) })).status;
  await until(ALERT_AT);
  const body = readFileSync(join(repo, "contracts", "tv-alert.buy.json"), "utf8").replace("PASTE-YOUR-WEBHOOK-SECRET-HERE", secret).replace("{{ticker}}", "SIMEQ").replace("{{exchange}}", "NSE").replace("{{close}}", "1000").replace("{{time}}", `${DATE}T${process.env.DRY_BAR ?? "03:45:00"}Z`).replace("{{timenow}}", new Date(clock.now()).toISOString());
  const w = await fetch(`${core.url}/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body });
  out.webhook_buy_SIMEQ = { status: w.status, body: await w.json().catch(() => null) };
  await until(CHECK_AT);
  out.inbox = (await api("/api/log?limit=30")).body;
  const st = (await (await fetch(`${urls.rest}/sim/state`)).json()) as { orders: Record<string, unknown>[] };
  out.sim_orders = st.orders.map((o) => ({ symbol: o.tradingsymbol, side: o.transactiontype, type: o.ordertype, status: o.status }));
  out.api_status_later = await api("/api/status");
} catch (e) {
  out.error = e instanceof Error ? e.message : String(e);
} finally {
  out.core_exit_code = await core.stop(20_000).catch((e: unknown) => `stop failed: ${String(e)}`);
  await sim.stop();
}
console.log(JSON.stringify(out, null, 2));
