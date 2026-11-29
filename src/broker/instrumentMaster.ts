// InstrumentResolver loader: fetches OpenAPIScripMaster.json from Angel One, caches it on
// disk for the trading day, and builds an in-memory resolver via buildResolver().
//
// Production wiring (research §5): the published URL is
//   https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json
// and tokens change daily (refresh once per day). On disk we cache to a JSON file alongside
// the sqlite DB so a process restart inside the same day does not re-download. A stale cache
// (older than `maxAgeMs`) triggers a re-fetch.
//
// Tests must NEVER hit the live URL: they construct an InstrumentResolver directly from a
// fixture array of ScripMasterRow records (or via buildResolver). This loader is invoked
// ONLY from src/bootstrap.ts (production) so the test path stays hermetic.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  buildResolver,
  type Exchange,
  type InstrumentResolver,
  type ScripMasterRow,
} from "./instruments.ts";

/** Default published URL (research §5). */
export const SCRIP_MASTER_URL =
  "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json";

/** Default cache freshness window — 12h, enough to span one trading day. */
const DEFAULT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export interface LoadResolverDeps {
  /** URL to fetch the scrip master from. Defaults to the live SmartAPI publish URL. */
  url?: string;
  /** Path on disk to cache the fetched JSON. */
  cachePath: string;
  /** Cache freshness window. Defaults to 12h. */
  maxAgeMs?: number;
  /** Equity exchanges to keep in the resolver. */
  exchanges?: readonly Exchange[];
  /** Injectable for tests (production uses global fetch). */
  fetchImpl?: typeof fetch;
  /**
   * T0b — optional: receives the full scrip-master rows (cached or fetched) before the equity
   * resolver is built, so a caller can pick out other segments (e.g. NIFTY futures for the tick
   * recorder) without parsing the 38 MB file a second time. Must not throw; keep only what you need.
   */
  onRows?: (rows: readonly ScripMasterRow[]) => void;
  /** Wave 2 R2 review M2 — hard timeout on the download (ms). Default 30 s. */
  timeoutMs?: number;
  /**
   * Wave 2 R2 review M2 — called when the download failed / timed out and the STALE on-disk cache
   * was used instead (the caller raises a P1). Absent → the fallback still happens, silently.
   */
  onStale?: (why: string) => void;
}

/** Default download timeout: the boot must never hang on Angel's CDN. */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Build an InstrumentResolver from the on-disk cache when fresh, else download the latest
 * scrip master (bounded by `timeoutMs`), write the cache, and build from the fresh data. Wave 2
 * R2 review M2: if the download fails or times out, the STALE cache is used and `onStale` is
 * called (the caller raises a P1 — never silent); only with no usable cache does it throw.
 */
export async function loadInstrumentResolver(
  deps: LoadResolverDeps,
): Promise<InstrumentResolver> {
  const url = deps.url ?? SCRIP_MASTER_URL;
  const cachePath = deps.cachePath;
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const exchanges = deps.exchanges ?? ["NSE"];
  const doFetch = deps.fetchImpl ?? fetch;

  const cached = readCache(cachePath, maxAgeMs);
  if (cached) {
    deps.onRows?.(cached);
    return buildResolver(cached, exchanges);
  }

  let rows: ScripMasterRow[];
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
      throw new Error(`instrumentMaster: HTTP ${res.status} fetching ${url}`);
    }
    rows = (await res.json()) as ScripMasterRow[];
  } catch (e) {
    // R2 review M2 — a failed or timed-out download falls back to the stale cache (yesterday's
    // tokens are almost always still right for equity; every position also stores its own contract
    // snapshot). Only with no usable cache at all does the load fail.
    const why = e instanceof Error ? e.message : String(e);
    const stale = readCache(cachePath, Number.POSITIVE_INFINITY);
    if (!stale) throw e instanceof Error ? e : new Error(why);
    deps.onStale?.(why);
    deps.onRows?.(stale);
    return buildResolver(stale, exchanges);
  }
  writeCache(cachePath, rows);
  deps.onRows?.(rows);
  return buildResolver(rows, exchanges);
}

/**
 * Read the on-disk cache if it exists and is fresh. Strict-vs-recover policy (Task H.2):
 * a CORRUPT cache (JSON parse error) is treated as a cache miss — null is returned so the
 * caller re-fetches from URL and overwrites the bad file. We never throw from the cache
 * read: a torn write or a half-flushed file must not block trading when the network is
 * reachable. The HTTP error path is the loud failure (loadInstrumentResolver throws).
 */
function readCache(path: string, maxAgeMs: number): ScripMasterRow[] | null {
  if (!existsSync(path)) return null;
  try {
    const st = statSync(path);
    if (Date.now() - st.mtimeMs > maxAgeMs) return null;
    return JSON.parse(readFileSync(path, "utf-8")) as ScripMasterRow[];
  } catch {
    return null;
  }
}

function writeCache(path: string, rows: ScripMasterRow[]): void {
  writeCacheAtomic(path, JSON.stringify(rows));
}

/**
 * Wave 2 R3a — write `text` to `path` atomically: a temp file in the same directory, then a rename
 * (atomic on one filesystem). A crash mid-write leaves the previous file intact, never a torn one.
 */
export function writeCacheAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw e;
  }
}
