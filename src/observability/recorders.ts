// T0b — recorder wiring for the production process (src/index.ts).
//
// Opt-in: nothing here runs unless RECORDER_ENABLED=1 (config.recorder.enabled).
//   • RawRecorder — redacted webhook bodies + raw order-update messages. index.ts creates it
//     and hands it to wireApp(), which wraps /webhook and taps the WSOrderUpdates onEvent hook.
//   • TickRecorder — its own market-data WebSocket, gated on window + today's session.
// Both register their stats under `recorders` in GET /api/metrics (plus `recorders.disk`).
// Disk safety (the root disk is shared with the trading DB): a free-disk floor
// (RECORDER_MIN_FREE_GB, default 10) pauses all recording; finished days are gzipped; retention
// is 30 days for raw files and 180 days for ticks (nothing is kept forever). Maintenance runs at
// boot (if outside the window) and daily at 16:00 IST.

import type { Database } from "bun:sqlite";
import type { RecorderConfig } from "../config.ts";
import type { InstrumentResolver } from "../broker/instruments.ts";
import { parseFuturesName, pickFutures, type FuturesMasterRow } from "../broker/futuresContracts.ts";
import { instrumentKey } from "../broker/wsTick.ts";
import { angelSessionRepo } from "../store/repositories.ts";
import { enabledSubscriptions } from "../bootstrap.ts";
import { getLogger } from "./logger.ts";
import { getMetrics } from "./metrics.ts";
import { msUntilNextIst } from "./maintenance.ts";
import { DailyNdjsonWriter, compressFinishedDays, istDateOf, pruneRecordings } from "./ndjsonWriter.ts";
import { RAW_RECORDING_FILES, RawRecorder } from "./rawRecorder.ts";
import { DiskSpaceGuard, type StatfsFn } from "./diskGuard.ts";
import {
  TickRecorder,
  isInRecordingWindow,
  parseExtraTokens,
  parseRecordingWindow,
  type RecorderStream,
  type SubscriptionMode,
  type TickRecord,
} from "./tickRecorder.ts";

/** NSE "Nifty 50" spot index token (exchangeType 1). */
export const NIFTY_SPOT_TOKEN = "99926000";
const MODE_BY_NAME: Record<RecorderConfig["mode"], SubscriptionMode> = { ltp: 1, quote: 2, snap: 3 };

export interface RecorderStreamsDeps {
  cfg: RecorderConfig;
  db: Database;
  resolver: InstrumentResolver;
  /** Futures rows kept from the scrip master at boot (extractFuturesRows: NFO FUTIDX; MCX M3b: MCX FUTCOM for "MCX:<u>"). */
  futuresRows: () => readonly FuturesMasterRow[];
  /** Today's IST date "YYYY-MM-DD" (picks unexpired contracts). */
  today: string;
}

/** The streams the tick recorder subscribes, de-duplicated by exchangeType:token. Never throws. */
export function recorderStreams(deps: RecorderStreamsDeps): RecorderStream[] {
  const mode = MODE_BY_NAME[deps.cfg.mode];
  const out: RecorderStream[] = [];
  const seen = new Set<string>();
  const add = (s: RecorderStream): void => {
    const k = instrumentKey(s.exchangeType, s.token);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(s);
  };
  try {
    for (const sub of enabledSubscriptions(deps.db, deps.resolver)) {
      add({ exchangeType: 1, token: sub.token, mode, label: sub.symbol });
    }
  } catch {
    /* no equity streams this time */
  }
  add({ exchangeType: 1, token: NIFTY_SPOT_TOKEN, mode: 1, label: "NIFTY 50" });
  try {
    const rows = deps.futuresRows();
    for (const name of deps.cfg.futUnderlyings) {
      // A bare name is an NFO index (as before); "MCX:<underlying>" an MCX commodity future (MCX M3b).
      const { exchange, underlying } = parseFuturesName(name);
      for (const c of pickFutures(rows, { exchange, underlying, today: deps.today, count: deps.cfg.futContracts })) {
        add({ exchangeType: c.exchangeType, token: c.token, mode, label: c.tradingsymbol });
      }
    }
  } catch {
    /* no futures streams this time (master not loaded) */
  }
  for (const x of parseExtraTokens(deps.cfg.extraTokens)) {
    add({ exchangeType: x.exchangeType, token: x.token, mode, label: "extra" });
  }
  return out;
}

/** The raw recorder for wireApp(); null unless enabled. Secrets are added by wireApp. */
export function createRawRecorder(
  cfg: RecorderConfig,
  secrets: () => readonly (string | null | undefined)[],
  webhookSecret?: () => string | null | undefined,
): RawRecorder | null {
  if (!cfg.enabled) return null;
  return new RawRecorder({
    root: cfg.dir,
    flushIntervalMs: cfg.flushIntervalMs,
    // RECORDER_BUFFER_MAX sizes the tick writer; the raw writers stay small (webhook: 2 000
    // default inside RawRecorder; order updates ≤ 10 000) because /webhook has no rate limit.
    maxBuffer: Math.min(cfg.bufferMax, 10_000),
    maxWebhookBytesPerDay: cfg.webhookMaxBytesPerDay,
    secrets,
    ...(webhookSecret ? { webhookSecret } : {}),
  });
}

export interface StartRecordersDeps {
  cfg: RecorderConfig;
  db: Database;
  apiKey: string;
  clientCode: string;
  /** Market-data WebSocket URL (config.angel.wsUrl). */
  wsUrl: string;
  resolver: InstrumentResolver;
  futuresRows: () => readonly FuturesMasterRow[];
  /** The raw recorder already passed to wireApp (started here), or null. */
  raw: RawRecorder | null;
  now?: () => Date;
  /** Injectable for tests (the free-disk floor). */
  statfs?: StatfsFn;
}

export interface RecordersHandle {
  ticks: TickRecorder;
  raw: RawRecorder | null;
  disk: DiskSpaceGuard;
  /** Resolves once the first disk check and the boot-time maintenance have run. */
  ready: Promise<void>;
  stop(): Promise<void>;
}

const TICK_FILES = ["ticks.ndjson"] as const;

/** Start the recorders. Returns null (and starts nothing) unless RECORDER_ENABLED. */
export function startRecorders(deps: StartRecordersDeps): RecordersHandle | null {
  if (!deps.cfg.enabled) return null;
  const now = deps.now ?? (() => new Date());
  const cfg = deps.cfg;
  const log = getLogger();
  let window;
  try {
    window = parseRecordingWindow(cfg.window);
  } catch (e) {
    // A typo in RECORDER_WINDOW_IST must never stop the trading server from booting.
    log.warn("recorder_window_invalid", { value: cfg.window, message: e instanceof Error ? e.message : String(e), using: "09:00-15:45" });
    window = parseRecordingWindow("09:00-15:45");
  }

  // R2 — free-disk floor shared by every recorder (the trading DB lives on the same disk).
  const disk = new DiskSpaceGuard({
    path: cfg.dir,
    minFreeBytes: cfg.minFreeGb * 1024 ** 3,
    ...(deps.statfs ? { statfs: deps.statfs } : {}),
  });

  const writer = new DailyNdjsonWriter<TickRecord>({
    root: cfg.dir,
    name: "ticks",
    tsUsOf: (r) => r.recv_ts_us,
    flushIntervalMs: cfg.flushIntervalMs,
    maxBuffer: cfg.bufferMax,
    canWrite: () => disk.ok(),
  });
  const ticks = new TickRecorder({
    getSession: () => angelSessionRepo.get(deps.db),
    apiKey: deps.apiKey,
    clientCode: deps.clientCode,
    url: deps.wsUrl,
    streams: () =>
      recorderStreams({ cfg, db: deps.db, resolver: deps.resolver, futuresRows: deps.futuresRows, today: istDateOf(now()) }),
    writer,
    window,
    now,
    // N4 — no market-data socket at all while the disk floor is breached.
    canConnect: () => disk.ok(),
  });

  const metrics = getMetrics();
  metrics.registerRecorder("ticks", () => ticks.stats());
  metrics.registerRecorder("disk", () => disk.stats());
  if (deps.raw) {
    const raw = deps.raw;
    raw.setCanWrite(() => disk.ok());
    metrics.registerRecorder("raw", () => raw.stats());
    raw.start();
  }

  /** Gzip finished days, then apply retention (ticks 180 d, raw 30 d by default). Never throws. */
  async function maintain(): Promise<void> {
    try {
      const today = istDateOf(now());
      const gz = await compressFinishedDays({ root: cfg.dir, fileNames: [...TICK_FILES, ...RAW_RECORDING_FILES], today });
      const removed = [
        ...((await deps.raw?.prune(cfg.rawRetentionDays, today)) ?? []),
        ...(await pruneRecordings({ root: cfg.dir, fileNames: TICK_FILES, retentionDays: cfg.tickRetentionDays, today })),
      ];
      if (gz.length > 0 || removed.length > 0) log.info("recordings_maintained", { compressed: gz.length, pruned: removed.length });
    } catch (e) {
      log.warn("recordings_maintenance_failed", { message: e instanceof Error ? e.message : String(e) });
    }
  }

  let maintainTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  function scheduleMaintain(): void {
    if (stopped) return;
    maintainTimer = setTimeout(() => {
      void maintain().finally(scheduleMaintain);
    }, msUntilNextIst("16:00", now()));
    (maintainTimer as { unref?: () => void }).unref?.();
  }

  ticks.start();
  scheduleMaintain();
  const ready = (async () => {
    await disk.start();
    ticks.check(); // the guard starts closed; re-evaluate now that the first disk check is done
    if (!isInRecordingWindow(now(), window)) await maintain();
  })();
  log.info("recorders_started", {
    dir: cfg.dir,
    window: cfg.window,
    mode: cfg.mode,
    futures: cfg.futUnderlyings,
    minFreeGb: cfg.minFreeGb,
    tickRetentionDays: cfg.tickRetentionDays,
  });

  return {
    ticks,
    raw: deps.raw,
    disk,
    ready,
    async stop(): Promise<void> {
      stopped = true;
      if (maintainTimer) clearTimeout(maintainTimer);
      disk.stop();
      await Promise.all([ticks.stop(), deps.raw?.stop()]);
    },
  };
}
