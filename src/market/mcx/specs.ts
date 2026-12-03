// MCX contract specifications: the reviewed, sourced, per-commodity table (MCX batch M3a).
//
// WHY THIS EXISTS. Angel's scrip master gives each MCX future a `lotsize`, a `tick_size` and a
// `freeze_qty`, but NOT the rupee value of a price move. On MCX `lotsize` is the exchange trading unit
// in its own physical unit, so it is not the multiplier: GOLD lotsize 1 (kg) is worth ₹100 per ₹1 move
// (quoted per 10 g), GOLDM lotsize 100 (g) is worth ₹10, ZINC lotsize 5 (t) is worth ₹5,000 (quoted per
// kg). Any `(exit − entry) × qty` is wrong for those commodities. This table carries the point value,
// the settlement type and the tender period, and the Angel-side numbers the master must agree with.
//
// THE INTERFACE (stable; other MCX batches import it):
//   • `mcxSpec(underlying)` → the McxSpec, or THROWS McxError("unknown_commodity"). Fail closed: a
//     commodity not in this table is never traded, even if Angel lists it (agri, GOLDTEN, MCXBULLDEX).
//   • `pointValue` is ₹ per 1.0 price move per LOT. `pointValuePerQtyUnit` is ₹ per 1.0 move per unit
//     of Angel's order quantity (= pointValue ÷ lotsize): that is the multiplier for a snapshot whose
//     P&L is `Δprice × qty × multiplier` (research 03 §3.2/§3.9 defines the snapshot `pointValue` that
//     way — use `pointValuePerQtyUnit` there, NOT `pointValue`).
//   • `qtyUnit: "units"`: Angel's order `quantity` = lots × lotsize (UNVERIFIED; see MCX_SPEC_UNVERIFIED).
//
// SOURCES. MCX contract-specification PDFs (mcxindia.com, read 3 Dec 2026 from local copies fetched by
// the research run), Angel's scrip master (data/scripmaster.json written 3 Dec 2026), and TradingView's
// published `pointvalue` (docs/research/2026-12-03-mcx/02 §1.4). Every entry is checked at load time:
// lotsize × unit = MCX trading unit; point value = trading unit ÷ quotation = TradingView pointvalue;
// freeze_qty × unit = MCX maximum order size. A typo throws on import, so nothing can trade on it.
//
// Expiry dates are NEVER computed from `expiryRule`; they are read from the master (MCX expiries fall
// on any weekday). `expiryRule` and `cycle` are documentation.

import { McxError } from "./errors.ts";

/** The in-scope MCX commodities (energy, bullion, base metals; agri out). */
export const MCX_UNDERLYINGS = [
  "CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI",
  "GOLD", "GOLDM", "GOLDPETAL", "SILVER", "SILVERM", "SILVERMIC",
  "COPPER", "ZINC", "ZINCMINI", "ALUMINIUM", "ALUMINI", "LEAD", "LEADMINI", "NICKEL",
] as const;

export type McxUnderlying = (typeof MCX_UNDERLYINGS)[number];

/** Cash-settled (no delivery, no tender period) or compulsory delivery with a staggered tender period. */
export type McxSettlement = "cash" | "delivery";

export type McxGroup = "energy" | "bullion" | "base_metal";

/** What Angel's order `quantity` counts on MCX: "units" = lots × the master's lotsize. */
export type McxQtyUnit = "units";

export type McxUnit = "g" | "kg" | "t" | "bbl" | "mmBtu";

export interface McxMeasure {
  readonly qty: number;
  readonly unit: McxUnit;
}

export type McxSourceKind = "mcx_spec" | "angel_master" | "tradingview";

export interface McxSource {
  readonly kind: McxSourceKind;
  /** A URL or a repo path + section. */
  readonly ref: string;
  /** What this source supplies, when it is not everything. */
  readonly note?: string;
}

export interface McxSpec {
  readonly underlying: McxUnderlying;
  readonly group: McxGroup;
  readonly settlement: McxSettlement;

  // ── Angel's scrip master (validated row by row in master.ts) ──
  /** The `lotsize` Angel's master carries for this commodity's futures. A mismatch fails closed. */
  readonly lotsizeExpected: number;
  /** The physical unit one `lotsize` unit counts. */
  readonly lotsizeUnit: McxUnit;
  /** What Angel's order `quantity` counts. UNVERIFIED (canary C2/C3). */
  readonly qtyUnit: McxQtyUnit;
  /** Tick in paise, as the master's `tick_size` carries it (exact integer comparison). */
  readonly tickPaise: number;
  /** Tick in rupees. */
  readonly tick: number;
  /** The master's `freeze_qty` (lotsize units) = MCX's maximum order size exactly (no +1; UNVERIFIED). */
  readonly freezeQtyExpected: number;
  /** MCX's maximum order size in lots (freezeQtyExpected ÷ lotsizeExpected). */
  readonly maxLotsPerOrder: number;

  // ── MCX contract specification ──
  /** One lot. */
  readonly tradingUnit: McxMeasure;
  /** The price is ₹ per this much. */
  readonly quotation: McxMeasure;
  /** MCX's maximum order size. */
  readonly maxOrder: McxMeasure;
  /** ₹ per 1.0 price move per LOT (= tradingUnit ÷ quotation). */
  readonly pointValue: number;
  /** ₹ per 1.0 price move per unit of Angel's order quantity (= pointValue ÷ lotsizeExpected). */
  readonly pointValuePerQtyUnit: number;
  /** TradingView's `pointvalue` for MCX:<ROOT>1! (cross-check; must equal pointValue). */
  readonly tvPointValue: number;
  /**
   * Staggered delivery tender period in trading days, expiry day included (0 for cash-settled).
   * Angel's pre-tender block is added on top by the resolver (resolve.ts).
   */
  readonly tenderTradingDays: number;
  /** Documentation only. */
  readonly cycle: string;
  /** Documentation only; the expiry is always read from the master. */
  readonly expiryRule: string;

  readonly sources: readonly McxSource[];
  /** Entry-specific caveats. */
  readonly notes: readonly string[];
}

/** Items that gate live MCX trading until a canary or Angel support settles them. */
export const MCX_SPEC_UNVERIFIED: readonly { readonly item: string; readonly why: string; readonly settle: string }[] =
  Object.freeze([
    {
      item: "qtyUnit",
      why:
        "Angel's MCX order quantity is taken as lots × lotsize (master units). Evidence: 2021 Angel staff forum " +
        "answers, a 2025 SILVERM payload with quantity 5, and freeze_qty in the same units (research 02 §1.4, §2). " +
        "If it were lots, a 1-lot CRUDEOILM order would go out as 10 lots.",
      settle: "₹0 canary C2/C3 (CRUDEOILM quantity 10 accepted, 1 rejected); Angel question 1",
    },
    {
      item: "freezeQtyExpected",
      why:
        "Angel's MCX freeze_qty equals MCX's maximum order size exactly in every row checked (no +1 as on NFO), " +
        "but Angel has not confirmed the semantics (research 02 §1.6). The parser requires the exact value.",
      settle: "Angel question 10; size orders well below it meanwhile",
    },
    {
      item: "angelPreTenderBlock",
      why:
        "Angel blocks commodity contracts 'five days prior to the staggered period' and fresh positions from the " +
        "tender day (risk policy). Trading days or calendar days, and whether INTRADAY is blocked too, are not " +
        "confirmed (research 02 §1.5, 09 §4.2). The resolver's default (3-day tender + 5 trading days) is the " +
        "conservative reading.",
      settle: "Angel questions 5/6; canary C14 (rejection text on a blocked contract)",
    },
    {
      item: "pointValueAtBroker",
      why:
        "Whether Angel's getPosition multiplier/pricenum/priceden fields carry the MCX point value, so broker " +
        "P&L can be reconciled with ours.",
      settle: "canary C10 (one CRUDEOILM round trip)",
    },
    {
      item: "tvContractString",
      why:
        "TradingView roots equal Angel names for every in-scope commodity (TradingView symbol pages, research 02 " +
        "§1.4/§8.1); the exact string syminfo.current_contract renders (with or without 'MCX:') is not confirmed.",
      settle: "canary C15 (a test alert on MCX:CRUDEOIL1!)",
    },
  ].map((x) => Object.freeze(x)));

// ── Load-time consistency checks ──────────────────────────────────────────────────────────

const GRAMS: Readonly<Record<string, number>> = { g: 1, kg: 1000, t: 1_000_000 };

/** A measure in a comparable base: mass in grams; barrels and mmBtu as themselves. */
function toBase(m: McxMeasure): readonly [dimension: string, qty: number] {
  const g = GRAMS[m.unit];
  return g === undefined ? [m.unit, m.qty] : ["mass", m.qty * g];
}

type SpecInput = Omit<McxSpec, "qtyUnit" | "tick" | "maxLotsPerOrder" | "pointValuePerQtyUnit">;

function define(s: SpecInput): McxSpec {
  const bad = (why: string): never => {
    throw new Error(`MCX spec table: ${s.underlying}: ${why}`);
  };
  const [tuDim, tuQty] = toBase(s.tradingUnit);
  const [qDim, qQty] = toBase(s.quotation);
  const [lDim, lQty] = toBase({ qty: s.lotsizeExpected, unit: s.lotsizeUnit });
  const [mDim, mQty] = toBase(s.maxOrder);
  const [fDim, fQty] = toBase({ qty: s.freezeQtyExpected, unit: s.lotsizeUnit });
  if (!Number.isInteger(s.lotsizeExpected) || s.lotsizeExpected <= 0) bad("lotsize must be a positive integer");
  if (lDim !== tuDim || lQty !== tuQty) bad("lotsize × lotsizeUnit is not one MCX trading unit");
  if (qDim !== tuDim || !(qQty > 0)) bad("quotation is not in the trading unit's dimension");
  if (tuQty / qQty !== s.pointValue) bad(`pointValue ${s.pointValue} ≠ trading unit ÷ quotation (${tuQty / qQty})`);
  if (s.tvPointValue !== s.pointValue) bad(`TradingView pointvalue ${s.tvPointValue} ≠ pointValue ${s.pointValue}`);
  if (fDim !== mDim || fQty !== mQty) bad("freezeQtyExpected × lotsizeUnit is not MCX's maximum order size");
  if (!Number.isInteger(s.freezeQtyExpected) || s.freezeQtyExpected % s.lotsizeExpected !== 0) {
    bad("freezeQtyExpected is not a whole number of lots");
  }
  if (!Number.isInteger(s.tickPaise) || s.tickPaise <= 0) bad("tickPaise must be a positive integer");
  if (s.settlement === "cash" && s.tenderTradingDays !== 0) bad("a cash-settled contract has no tender period");
  if (s.settlement === "delivery" && !(Number.isInteger(s.tenderTradingDays) && s.tenderTradingDays >= 1)) {
    bad("a delivery contract needs a tender period of at least 1 trading day");
  }
  const kinds = new Set(s.sources.map((x) => x.kind));
  for (const k of ["mcx_spec", "angel_master", "tradingview"] as const) if (!kinds.has(k)) bad(`no ${k} source`);
  return Object.freeze({
    ...s,
    qtyUnit: "units",
    tick: s.tickPaise / 100,
    maxLotsPerOrder: s.freezeQtyExpected / s.lotsizeExpected,
    pointValuePerQtyUnit: s.pointValue / s.lotsizeExpected,
    tradingUnit: Object.freeze({ ...s.tradingUnit }),
    quotation: Object.freeze({ ...s.quotation }),
    maxOrder: Object.freeze({ ...s.maxOrder }),
    sources: Object.freeze(s.sources.map((x) => Object.freeze({ ...x }))),
    notes: Object.freeze([...s.notes]),
  });
}

// ── Sources ───────────────────────────────────────────────────────────────────────────────

const MCX_DOCS = "https://www.mcxindia.com/docs/default-source";
const spec = (path: string, note?: string): McxSource =>
  note === undefined ? { kind: "mcx_spec", ref: `${MCX_DOCS}/${path}` } : { kind: "mcx_spec", ref: `${MCX_DOCS}/${path}`, note };
const MASTER: McxSource = {
  kind: "angel_master",
  ref: "Angel OpenAPIScripMaster.json, data/scripmaster.json written 3 Dec 2026 (docs/research/2026-12-03-mcx/02 §1.3–§1.6 [M1]; excerpt in tests/fixtures/mcx/)",
  note: "lotsize, tick_size, freeze_qty",
};
const TV: McxSource = {
  kind: "tradingview",
  ref: "TradingView symbol page MCX:<ROOT>1! `pointvalue`, read 3 Dec 2026 (docs/research/2026-12-03-mcx/02 §1.4 [M32])",
  note: "point value cross-check",
};

const CASH_MONTHLY = "Monthly (launch calendar).";
const LAST_CAL_DAY = "Last calendar day of the expiry month; if a holiday, the preceding working day.";
const THREE_DAY_TENDER = "3-trading-day staggered delivery tender period (expiry included) per the MCX spec.";

// ── The table ─────────────────────────────────────────────────────────────────────────────

export const MCX_SPECS: Readonly<Record<McxUnderlying, McxSpec>> = Object.freeze({
  CRUDEOIL: define({
    underlying: "CRUDEOIL", group: "energy", settlement: "cash",
    lotsizeExpected: 100, lotsizeUnit: "bbl", tickPaise: 100, freezeQtyExpected: 10_000,
    tradingUnit: { qty: 100, unit: "bbl" }, quotation: { qty: 1, unit: "bbl" }, maxOrder: { qty: 10_000, unit: "bbl" },
    pointValue: 100, tvPointValue: 100, tenderTradingDays: 0,
    cycle: CASH_MONTHLY,
    expiryRule: "Per MCX's contract launch calendar, near NYMEX CL expiry (~19th); DDR = NYMEX CL settlement × RBI USDINR.",
    sources: [
      spec("about-us/crude-oil-january-2027-contract-onwards.pdf"),
      spec("products/contract-specification/crude-oil/crude-oil-january-2026-contract-onwards267be8c1-650a-4baa-aabd-ffcc9364c100.pdf", "covers the Dec 2026 contract; same values"),
      MASTER, TV,
    ],
    notes: [],
  }),
  CRUDEOILM: define({
    underlying: "CRUDEOILM", group: "energy", settlement: "cash",
    lotsizeExpected: 10, lotsizeUnit: "bbl", tickPaise: 100, freezeQtyExpected: 10_000,
    tradingUnit: { qty: 10, unit: "bbl" }, quotation: { qty: 1, unit: "bbl" }, maxOrder: { qty: 10_000, unit: "bbl" },
    pointValue: 10, tvPointValue: 10, tenderTradingDays: 0,
    cycle: CASH_MONTHLY,
    expiryRule: "Same expiry dates as CRUDEOIL (launch calendar).",
    sources: [
      spec("about-us/crude-oil-mini-january-2027-contract-onwards.pdf"),
      spec("products/contract-specification/crude-oil-mini/crude-oil-mini-january-2026-contract-onwardsdbdf4c09-a735-4396-a2f5-091dad12f14f.pdf", "covers the Dec 2026 contract; same values"),
      MASTER, TV,
    ],
    notes: [],
  }),
  NATURALGAS: define({
    underlying: "NATURALGAS", group: "energy", settlement: "cash",
    lotsizeExpected: 1250, lotsizeUnit: "mmBtu", tickPaise: 10, freezeQtyExpected: 60_000,
    tradingUnit: { qty: 1250, unit: "mmBtu" }, quotation: { qty: 1, unit: "mmBtu" }, maxOrder: { qty: 60_000, unit: "mmBtu" },
    pointValue: 1250, tvPointValue: 1250, tenderTradingDays: 0,
    cycle: CASH_MONTHLY,
    expiryRule: "Per MCX's contract launch calendar (late month); DDR = NYMEX NG settlement × RBI USDINR.",
    sources: [
      spec("about-us/natural-gas-january-2027-contract-onwards42148e62-4d85-4b5a-9cfc-9a56f6214725.pdf"),
      spec("products/contract-specification/natural-gas/natural-gas-january-2026-contract-onwards2ff2141b-f6e4-4b6a-9f0e-59f260cecf9b.pdf", "covers the Dec 2026 contract; same values"),
      MASTER, TV,
    ],
    notes: [],
  }),
  NATGASMINI: define({
    underlying: "NATGASMINI", group: "energy", settlement: "cash",
    lotsizeExpected: 250, lotsizeUnit: "mmBtu", tickPaise: 10, freezeQtyExpected: 60_000,
    tradingUnit: { qty: 250, unit: "mmBtu" }, quotation: { qty: 1, unit: "mmBtu" }, maxOrder: { qty: 60_000, unit: "mmBtu" },
    pointValue: 250, tvPointValue: 250, tenderTradingDays: 0,
    cycle: CASH_MONTHLY,
    expiryRule: "Same expiry dates as NATURALGAS (launch calendar).",
    sources: [
      spec("about-us/natural-gas-mini-january-2027-contract-onwards3165bd95-50e4-4954-9b97-91a4d0d96905.pdf"),
      spec("products/contract-specification/natural-gas-mini/natural-gas-mini-january-2025-contract-onwardsdf196005-ce38-4c2d-a855-9bce2438eb56.pdf", "covers the Dec 2026 contract; same values"),
      MASTER, TV,
    ],
    notes: [],
  }),
  GOLD: define({
    underlying: "GOLD", group: "bullion", settlement: "delivery",
    lotsizeExpected: 1, lotsizeUnit: "kg", tickPaise: 100, freezeQtyExpected: 10,
    tradingUnit: { qty: 1, unit: "kg" }, quotation: { qty: 10, unit: "g" }, maxOrder: { qty: 10, unit: "kg" },
    pointValue: 100, tvPointValue: 100, tenderTradingDays: 3,
    cycle: "Bi-monthly: Feb, Apr, Jun, Aug, Oct, Dec.",
    expiryRule: `5th of the expiry month; if a holiday, the preceding working day. ${THREE_DAY_TENDER}`,
    sources: [
      spec("products/contract-specification/gold/gold-august-2026-contract-onwardsd4df534857fb64e3bdfdff00007acb3574ea8ae7-7504-4567-a819-64dc0c700557.pdf", "covers the Dec 2026 contract"),
      spec("about-us/gold-february-2027-contract-onwards.pdf"),
      MASTER, TV,
    ],
    notes: ["Angel's lotsize 1 is one 1 kg lot; P&L per lot is ₹100 per ₹1 move (quoted per 10 g)."],
  }),
  GOLDM: define({
    underlying: "GOLDM", group: "bullion", settlement: "delivery",
    lotsizeExpected: 100, lotsizeUnit: "g", tickPaise: 100, freezeQtyExpected: 10_000,
    tradingUnit: { qty: 100, unit: "g" }, quotation: { qty: 10, unit: "g" }, maxOrder: { qty: 10, unit: "kg" },
    pointValue: 10, tvPointValue: 10, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `5th of the expiry month; if a holiday, the preceding working day. ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/gold-mini-august-2026-contract-onwards8a79913a-e8de-4136-9f0b-25d31dc163c4.pdf", "max order 10 kg, tick ₹1 per 10 g, 3-day tender"),
      spec("about-us/gold-mini-may-2026-contract-onwards.pdf", "trading unit 100 g, quotation 10 g"),
      MASTER, TV,
    ],
    notes: [
      "The Aug 2026 spec PDF's text layer omits the trading-unit and quotation cells; they are taken from the " +
        "May 2026 spec, and agree with Angel's lotsize 100 and TradingView's pointvalue 10.",
      "Angel's lotsize 100 is grams: lotsize overstates P&L 10× (₹10 per ₹1 move per lot, not ₹100).",
    ],
  }),
  GOLDPETAL: define({
    underlying: "GOLDPETAL", group: "bullion", settlement: "delivery",
    lotsizeExpected: 1, lotsizeUnit: "g", tickPaise: 100, freezeQtyExpected: 10_000,
    tradingUnit: { qty: 1, unit: "g" }, quotation: { qty: 1, unit: "g" }, maxOrder: { qty: 10, unit: "kg" },
    pointValue: 1, tvPointValue: 1, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/gold-petal-july-2026-contract-onwards.pdf", "max order 10 kg, tick ₹1 per 1 g, 3-day tender"),
      spec("products/contract-specification/gold-petal/gold-petal-december-2025-contracts-onwards7a08564857fb64e3bdfdff00007acb35.pdf", "trading unit 1 g, quotation 1 g"),
      MASTER, TV,
    ],
    notes: [
      "The Jul 2026 spec PDF's text layer omits the trading-unit and quotation cells; they are taken from the " +
        "Dec 2025 spec, and agree with Angel's lotsize 1 and TradingView's pointvalue 1.",
    ],
  }),
  SILVER: define({
    underlying: "SILVER", group: "bullion", settlement: "delivery",
    lotsizeExpected: 30, lotsizeUnit: "kg", tickPaise: 100, freezeQtyExpected: 600,
    tradingUnit: { qty: 30, unit: "kg" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 600, unit: "kg" },
    pointValue: 30, tvPointValue: 30, tenderTradingDays: 3,
    cycle: "Mar, May, Jul, Sep, Dec.",
    expiryRule: `5th of the expiry month; if a holiday, the preceding working day. ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/silver-september-2026-contract-onwards.pdf", "covers the Dec 2026 contract"),
      spec("about-us/silver-march-2027-contract-onwards.pdf"),
      MASTER, TV,
    ],
    notes: [],
  }),
  SILVERM: define({
    underlying: "SILVERM", group: "bullion", settlement: "delivery",
    lotsizeExpected: 5, lotsizeUnit: "kg", tickPaise: 100, freezeQtyExpected: 600,
    tradingUnit: { qty: 5, unit: "kg" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 600, unit: "kg" },
    pointValue: 5, tvPointValue: 5, tenderTradingDays: 3,
    cycle: "Feb, Apr, Jun, Aug, Nov.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/silver-mini-february-2027-contract-onwards.pdf", "covers every listed contract (Feb 2027 onwards)"),
      MASTER, TV,
    ],
    notes: ["The Feb 2026 spec had a 5-day tender period; every listed contract (Feb 2027+) has 3."],
  }),
  SILVERMIC: define({
    underlying: "SILVERMIC", group: "bullion", settlement: "delivery",
    lotsizeExpected: 1, lotsizeUnit: "kg", tickPaise: 100, freezeQtyExpected: 600,
    tradingUnit: { qty: 1, unit: "kg" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 600, unit: "kg" },
    pointValue: 1, tvPointValue: 1, tenderTradingDays: 3,
    cycle: "Feb, Apr, Jun, Aug.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/silver-micro-february-2027-contract-onwards3c1fc7fc-ffb9-4d05-8c9a-7a22ef9ef347.pdf", "covers every listed contract (Feb 2027 onwards)"),
      MASTER, TV,
    ],
    notes: [],
  }),
  COPPER: define({
    underlying: "COPPER", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 2500, lotsizeUnit: "kg", tickPaise: 5, freezeQtyExpected: 70_000,
    tradingUnit: { qty: 2500, unit: "kg" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 70, unit: "t" },
    pointValue: 2500, tvPointValue: 2500, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [
      spec("products/contract-specification/copper/copper-may-2026-contracts-onwards.pdf", "covers the Dec 2026 contract"),
      spec("about-us/copper-january-2027-contracts-onwardsdb1e51e8-1a16-490b-83b2-def10b9ee0e8.pdf"),
      MASTER, TV,
    ],
    notes: [],
  }),
  ZINC: define({
    underlying: "ZINC", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 5, lotsizeUnit: "t", tickPaise: 5, freezeQtyExpected: 100,
    tradingUnit: { qty: 5, unit: "t" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 100, unit: "t" },
    pointValue: 5000, tvPointValue: 5000, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [spec("about-us/zinc-november-2026-contracts-onwards9852a09b-dd77-4018-8299-ef0ad31cfe51.pdf"), MASTER, TV],
    notes: ["Angel's lotsize 5 is tonnes, quoted per kg: lotsize understates P&L 1000× (₹5,000 per ₹1 move per lot)."],
  }),
  ZINCMINI: define({
    underlying: "ZINCMINI", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 1, lotsizeUnit: "t", tickPaise: 5, freezeQtyExpected: 100,
    tradingUnit: { qty: 1, unit: "t" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 100, unit: "t" },
    pointValue: 1000, tvPointValue: 1000, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [spec("about-us/zinc-mini-november-2026-contracts-onwards7368c6ee-6394-44f2-a495-e128b7de82c1.pdf"), MASTER, TV],
    notes: [],
  }),
  ALUMINIUM: define({
    underlying: "ALUMINIUM", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 5, lotsizeUnit: "t", tickPaise: 5, freezeQtyExpected: 150,
    tradingUnit: { qty: 5, unit: "t" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 150, unit: "t" },
    pointValue: 5000, tvPointValue: 5000, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [spec("about-us/aluminium-august-2026-contracts-onwards.pdf"), MASTER, TV],
    notes: [],
  }),
  ALUMINI: define({
    underlying: "ALUMINI", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 1, lotsizeUnit: "t", tickPaise: 5, freezeQtyExpected: 150,
    tradingUnit: { qty: 1, unit: "t" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 150, unit: "t" },
    pointValue: 1000, tvPointValue: 1000, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [spec("about-us/aluminium-mini-august-2026-contracts-onwards.pdf"), MASTER, TV],
    notes: [],
  }),
  LEAD: define({
    underlying: "LEAD", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 5, lotsizeUnit: "t", tickPaise: 5, freezeQtyExpected: 100,
    tradingUnit: { qty: 5, unit: "t" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 100, unit: "t" },
    pointValue: 5000, tvPointValue: 5000, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/lead-november-2026-contracts-onwards6335e296-232f-455c-83d4-c205c105f78e.pdf"),
      spec("products/contract-specification/lead/lead-april-2026-contracts-onwards.pdf", "same values, cleaner text layer"),
      MASTER, TV,
    ],
    notes: ["Very thin on TradingView (77 contracts on 3 Dec 2026, research 02 §7): a poor marketable-limit candidate."],
  }),
  LEADMINI: define({
    underlying: "LEADMINI", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 1, lotsizeUnit: "t", tickPaise: 5, freezeQtyExpected: 100,
    tradingUnit: { qty: 1, unit: "t" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 100, unit: "t" },
    pointValue: 1000, tvPointValue: 1000, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `${LAST_CAL_DAY} ${THREE_DAY_TENDER}`,
    sources: [
      spec("about-us/lead-mini-november-2026-contracts-onwards9f79dcaf-efae-4a80-a5a5-3de9ae72d48a.pdf"),
      spec("products/contract-specification/lead-mini/lead-mini-april-2026-contracts-onwards.pdf", "same values, cleaner text layer"),
      MASTER, TV,
    ],
    notes: [],
  }),
  NICKEL: define({
    underlying: "NICKEL", group: "base_metal", settlement: "delivery",
    lotsizeExpected: 250, lotsizeUnit: "kg", tickPaise: 10, freezeQtyExpected: 24_000,
    tradingUnit: { qty: 250, unit: "kg" }, quotation: { qty: 1, unit: "kg" }, maxOrder: { qty: 24, unit: "t" },
    pointValue: 250, tvPointValue: 250, tenderTradingDays: 3,
    cycle: "Monthly.",
    expiryRule: `Third Wednesday of the expiry month; if a holiday, the preceding working day. ${THREE_DAY_TENDER}`,
    sources: [spec("products/contract-specification/nickel/nickel-may-2026-contracts-onwards.pdf"), MASTER, TV],
    notes: ["Very thin on TradingView (14 contracts on 3 Dec 2026, research 02 §7): a poor marketable-limit candidate."],
  }),
});

// Every listed underlying has exactly one entry, under its own name.
for (const u of MCX_UNDERLYINGS) {
  if (MCX_SPECS[u]?.underlying !== u) throw new Error(`MCX spec table: entry for ${u} is missing or misfiled`);
}
if (Object.keys(MCX_SPECS).length !== MCX_UNDERLYINGS.length) {
  throw new Error("MCX spec table: MCX_SPECS and MCX_UNDERLYINGS disagree");
}

/** True when `x` is an in-scope MCX commodity (exact, upper-case Angel `name`). */
export function isMcxUnderlying(x: string): x is McxUnderlying {
  return Object.prototype.hasOwnProperty.call(MCX_SPECS, x);
}

/**
 * The spec of an in-scope MCX commodity. THROWS McxError("unknown_commodity") for anything else —
 * including commodities Angel lists but this table leaves out (agri, GOLDTEN, MCX index futures),
 * lower-case names and `MCX:`-prefixed keys. Fail closed: no spec, no trade.
 */
export function mcxSpec(underlying: string): McxSpec {
  if (!isMcxUnderlying(underlying)) {
    throw new McxError(
      "unknown_commodity",
      `MCX: "${underlying}" is not in the reviewed MCX spec table (src/market/mcx/specs.ts); it cannot be traded`,
      { underlying },
    );
  }
  return MCX_SPECS[underlying];
}
