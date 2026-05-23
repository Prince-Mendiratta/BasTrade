// Instrument resolution: symbol → SmartAPI order identifiers.
//
// SmartAPI orders need a `tradingsymbol` (e.g. "RELIANCE-EQ"), a numeric `symboltoken`
// ("2885"), and the `tickSize` (in rupees) to round prices to. These come from the
// published instrument master (OpenAPIScripMaster.json), refreshed daily — see
// research §5. The adapter only depends on this small port so tests inject a tiny
// fixture instead of downloading the real (large) scrip master.

export type Exchange = "NSE" | "BSE";

export interface Instrument {
  /** SmartAPI trading symbol, e.g. "RELIANCE-EQ". */
  tradingsymbol: string;
  /** Numeric instrument token as a string, e.g. "2885". */
  symboltoken: string;
  /** Tick size in RUPEES (the scrip master stores it in paise; the resolver converts). */
  tickSize: number;
  exchange: Exchange;
}

/**
 * Resolves an alert symbol (e.g. "RELIANCE") to its SmartAPI Instrument.
 * Throws if the symbol is unknown.
 */
export interface InstrumentResolver {
  resolve(symbol: string): Instrument;
}

/** A minimal subset of an OpenAPIScripMaster.json row (the fields we consume). */
export interface ScripMasterRow {
  token: string;
  symbol: string; // e.g. "RELIANCE-EQ"
  name: string; // e.g. "RELIANCE"
  exch_seg: string; // e.g. "NSE"
  tick_size: string; // PAISE, e.g. "5.000000" = ₹0.05
}

/**
 * Build an in-memory InstrumentResolver from scrip-master rows.
 *
 * Keys by the row `name` (the bare ticker the alert carries, e.g. "RELIANCE"), filtered
 * to equity (`-EQ`) rows on the given exchanges. `tick_size` is converted paise → rupees.
 * If two rows share a name, the first equity match wins.
 */
export function buildResolver(
  rows: readonly ScripMasterRow[],
  exchanges: readonly Exchange[] = ["NSE"],
): InstrumentResolver {
  const allowed = new Set<string>(exchanges);
  const byName = new Map<string, Instrument>();
  for (const row of rows) {
    if (!allowed.has(row.exch_seg)) continue;
    if (!row.symbol.endsWith("-EQ")) continue;
    if (byName.has(row.name)) continue;
    byName.set(row.name, {
      tradingsymbol: row.symbol,
      symboltoken: row.token,
      tickSize: Number(row.tick_size) / 100,
      exchange: row.exch_seg as Exchange,
    });
  }
  return {
    resolve(symbol: string): Instrument {
      const inst = byName.get(symbol);
      if (!inst) {
        throw new Error(`InstrumentResolver: no equity instrument for symbol "${symbol}"`);
      }
      return inst;
    },
  };
}
