// The symbol editor's live ₹ hints for an index future (Wave 2 F6). Reads the core's quote for the
// contract a new entry would trade today (lot size, live price, Angel's margin per lot) and shows
// what the trader's lots and exits mean in rupees. Angel's margin comes from the core's cache; when
// it has none yet, the figure is an ESTIMATE and says so.
//
// MCX M8 — a commodity future: the quote is the MCX contract (exchange MCX, the TradingView ticker), and
// every ₹ figure uses the contract's ₹ per point (pointValue): GOLDM moves ₹10 per point per lot, not
// ₹100. While MCX is not loaded in the core (until it is switched on), the figures come from the
// commodity table and an approximate price the trader types.

import { Info } from "lucide-react";
import { useFuturesQuote } from "@/lib/queries";
import { futuresHints, DEFAULT_MARGIN_ESTIMATE_PCT } from "@/lib/futures";
import { formatInr, formatNumber } from "@/lib/format";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { CoreMcxSpec } from "@/server/core-data";

export interface FuturesHintsProps {
  underlying: string;
  rollDays: number;
  lots: number;
  exitMode: "pct" | "points";
  slPct: number;
  targetPct: number;
  slPoints: number;
  targetPoints: number;
  /** The trader's reference price when the feed has no live price (controlled by the dialog). */
  refPrice: string;
  onRefPriceChange: (v: string) => void;
  /** MCX M8 — a commodity future: its TradingView ticker (without "MCX:") and the commodity's row. */
  mcx?: { ticker: string; spec: CoreMcxSpec | null };
}

function Row({ label, value, sub, strong }: { label: string; value: string; sub?: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <dt className="shrink-0 text-sm text-muted-foreground">{label}</dt>
      <dd className={cn("text-right tabular-nums", strong ? "text-base font-semibold" : "text-sm font-medium")}>
        <span className="block">{value}</span>
        {sub ? <span className="block text-xs font-normal text-muted-foreground">{sub}</span> : null}
      </dd>
    </div>
  );
}

function ageText(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return mins <= 1 ? "just now" : `${mins} min ago`;
}

export function FuturesHints(p: FuturesHintsProps) {
  const quote = useFuturesQuote(p.underlying, p.rollDays, p.mcx ? { ticker: p.mcx.ticker } : undefined);

  if (!p.underlying) {
    return <p className="text-sm text-muted-foreground">Choose {p.mcx ? "a commodity" : "an index"} to see the contract and the ₹ figures.</p>;
  }
  if (quote.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-5 w-3/4" />
      </div>
    );
  }
  if (quote.isError || !quote.data) {
    return <p className="text-sm text-muted-foreground">The contract details could not be loaded. The ₹ figures will show once the core answers.</p>;
  }
  const q = quote.data;
  if (!q.ok && p.mcx && p.mcx.spec && q.error !== "contract_unresolved") {
    return <McxSpecHints {...p} spec={p.mcx.spec} />;
  }
  if (!q.ok) {
    return (
      <p role="alert" className="text-sm text-loss">
        {q.error === "contract_unresolved"
          ? p.mcx
            ? `No ${p.underlying} contract can take a new trade today (each month is past its roll day or blocked by Angel). Check the ticker.`
            : `No ${p.underlying} futures contract is listed today. Check the index name.`
          : "The core cannot look up futures contracts right now."}
      </p>
    );
  }
  const isMcx = q.exchange === "MCX";
  // ₹ per point per unit of quantity, and one lot in quantity (an older core sends neither: NFO's 1 / lotSize).
  const pointValue = q.pointValue === undefined ? 1 : q.pointValue;
  const qtyPerLot = q.qtyPerLot ?? q.contract.lotSize;

  const ref = Number(p.refPrice);
  const price = q.ltp ?? (Number.isFinite(ref) && ref > 0 ? ref : 0);
  const hints = futuresHints({
    lotSize: qtyPerLot,
    pointValue: pointValue ?? Number.NaN,
    lots: p.lots,
    price,
    exitMode: p.exitMode,
    slPct: p.slPct,
    targetPct: p.targetPct,
    slPoints: p.slPoints,
    targetPoints: p.targetPoints,
    marginPerLot: q.margin?.perLot ?? null,
    fallbackPct: q.fallbackPct,
  });
  const expiry = q.contract.expiry
    ? new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(q.contract.expiry))
    : "—";

  return (
    <section aria-label="What this means in rupees" className="flex flex-col gap-3">
      <dl className="divide-y divide-border/60">
        <Row label="Contract" value={q.contract.tradingsymbol} sub={`Expires ${expiry}`} />
        <Row
          label="Lot size"
          value={isMcx && p.mcx?.spec ? `${formatNumber(p.mcx.spec.lotSize)} ${p.mcx.spec.lotUnit}` : `${formatNumber(q.contract.lotSize)} units`}
          sub={
            Number.isInteger(p.lots) && p.lots > 0
              ? isMcx && p.mcx?.spec
                ? `${formatNumber(p.lots)} lot${p.lots === 1 ? "" : "s"} = ${formatNumber(p.lots * p.mcx.spec.lotSize)} ${p.mcx.spec.lotUnit}`
                : `${formatNumber(p.lots)} lot${p.lots === 1 ? "" : "s"} = ${formatNumber(p.lots * q.contract.lotSize)} units`
              : undefined
          }
        />
        {isMcx ? (
          <Row
            label="₹ per 1-point move"
            value={pointValue !== null && qtyPerLot ? `${formatInr(pointValue * qtyPerLot)} per lot` : "Unknown"}
            sub={p.mcx?.spec ? `Price is ₹ per ${p.mcx.spec.quotation}` : undefined}
          />
        ) : null}
        {q.ltp !== null ? <Row label="Live price" value={formatInr(q.ltp)} /> : null}
      </dl>
      {isMcx && pointValue === null ? (
        <p role="alert" className="text-sm text-loss">
          The ₹ value of a price move is not known for this contract, so no ₹ figure is shown and it does not trade. Tell Prince.
        </p>
      ) : null}

      {q.ltp === null ? (
        <div className="flex flex-col gap-1.5 rounded-xl bg-muted/50 p-3">
          <label htmlFor="fut-ref-price" className="text-sm font-medium">
            Approximate price
          </label>
          <Input
            id="fut-ref-price"
            type="number"
            inputMode="decimal"
            min={0}
            placeholder="e.g. 25700"
            value={p.refPrice}
            onChange={(e) => p.onRefPriceChange(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            No live price for this contract yet (it streams once the symbol is enabled). Type roughly where {isMcx ? "the contract trades" : "the index is"} to see the ₹ figures.
          </p>
        </div>
      ) : null}

      {hints ? (
        <dl className="divide-y divide-border/60">
          <Row label="Contract value" value={formatInr(hints.notional)} sub={`${formatInr(hints.notionalPerLot)} per lot`} />
          {hints.margin !== null ? (
            <Row
              label={hints.marginIsEstimate ? "Margin (estimate)" : "Margin needed"}
              value={`${hints.marginIsEstimate ? "≈ " : ""}${formatInr(hints.margin)}`}
              sub={hints.marginPerLot !== null ? `${hints.marginIsEstimate ? "≈ " : ""}${formatInr(hints.marginPerLot)} per lot` : undefined}
            />
          ) : (
            <Row label="Margin" value="No figure yet" sub="Futures skip until Angel's figure arrives." />
          )}
          <Row
            label="If the stop-loss is hit"
            value={`− ${formatInr(hints.stop)}`}
            sub={`− ${formatInr(hints.stopPerLot)} per lot · ${formatNumber(hints.stopPoints)} points`}
            strong
          />
          <Row
            label="If the target is hit"
            value={`+ ${formatInr(hints.target)}`}
            sub={`+ ${formatInr(hints.targetPerLot)} per lot · ${formatNumber(hints.targetPoints)} points`}
          />
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">Enter the lots{q.ltp === null ? " and an approximate price" : ""} to see the ₹ figures.</p>
      )}

      <p className="flex gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>
          {q.margin && q.margin.source === "angel"
            ? `Margin from Angel, updated ${ageText(q.margin.asOf)}.`
            : q.fallbackPct === null
              ? "No margin figure from Angel yet: futures trades skip until it arrives (it is fetched once the symbol is enabled and logged in)."
              : `Estimate: ${q.fallbackPct ?? DEFAULT_MARGIN_ESTIMATE_PCT}% of the contract value. Angel's own figure shows once the symbol is enabled and logged in. Live trades always use Angel's figure.`}{" "}
          {isMcx ? "Before costs (brokerage, MCX charges and taxes)." : "Before costs (about ₹1,000 per lot for a round trip)."}
        </span>
      </p>
    </section>
  );
}

/**
 * MCX M8 — the ₹ figures from the commodity table while the core has not loaded MCX contracts (MCX is
 * switched off, or not live yet): the lot and ₹ per point are MCX's; the price is the trader's guess.
 */
function McxSpecHints(p: FuturesHintsProps & { spec: CoreMcxSpec }) {
  const ref = Number(p.refPrice);
  const price = Number.isFinite(ref) && ref > 0 ? ref : 0;
  const hints = futuresHints({
    lotSize: p.spec.lotSize,
    pointValue: p.spec.pointValue,
    lots: p.lots,
    price,
    exitMode: p.exitMode,
    slPct: p.slPct,
    targetPct: p.targetPct,
    slPoints: p.slPoints,
    targetPoints: p.targetPoints,
    marginPerLot: null,
    fallbackPct: null,
  });
  return (
    <section aria-label="What this means in rupees" className="flex flex-col gap-3">
      <dl className="divide-y divide-border/60">
        <Row label="Contract" value="Chosen once MCX is on" sub="The core picks the month when MCX contracts are loaded." />
        <Row
          label="Lot size"
          value={`${formatNumber(p.spec.lotSize)} ${p.spec.lotUnit}`}
          sub={Number.isInteger(p.lots) && p.lots > 0 ? `${formatNumber(p.lots)} lot${p.lots === 1 ? "" : "s"} = ${formatNumber(p.lots * p.spec.lotSize)} ${p.spec.lotUnit}` : undefined}
        />
        <Row label="₹ per 1-point move" value={`${formatInr(p.spec.pointValuePerLot)} per lot`} sub={`Price is ₹ per ${p.spec.quotation}`} />
      </dl>
      <div className="flex flex-col gap-1.5 rounded-xl bg-muted/50 p-3">
        <label htmlFor="fut-ref-price" className="text-sm font-medium">
          Approximate price
        </label>
        <Input id="fut-ref-price" type="number" inputMode="decimal" min={0} placeholder="e.g. 6000" value={p.refPrice} onChange={(e) => p.onRefPriceChange(e.target.value)} />
        <p className="text-xs text-muted-foreground">MCX prices are not streaming yet. Type roughly where the contract trades to see the ₹ figures.</p>
      </div>
      {hints ? (
        <dl className="divide-y divide-border/60">
          <Row label="Contract value" value={formatInr(hints.notional)} sub={`${formatInr(hints.notionalPerLot)} per lot`} />
          <Row label="If the stop-loss is hit" value={`− ${formatInr(hints.stop)}`} sub={`− ${formatInr(hints.stopPerLot)} per lot · ${formatNumber(hints.stopPoints)} points`} strong />
          <Row label="If the target is hit" value={`+ ${formatInr(hints.target)}`} sub={`+ ${formatInr(hints.targetPerLot)} per lot · ${formatNumber(hints.targetPoints)} points`} />
        </dl>
      ) : p.exitMode === "points" && Number.isFinite(p.slPoints) && p.slPoints > 0 && Number.isInteger(p.lots) && p.lots > 0 ? (
        <dl className="divide-y divide-border/60">
          <Row
            label="If the stop-loss is hit"
            value={`− ${formatInr(p.slPoints * p.spec.pointValuePerLot * p.lots)}`}
            sub={`− ${formatInr(p.slPoints * p.spec.pointValuePerLot)} per lot · ${formatNumber(p.slPoints)} points`}
            strong
          />
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">Enter the lots and an approximate price to see the ₹ figures.</p>
      )}
      <p className="flex gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>Margin is Angel&apos;s figure once MCX is on. Before costs (brokerage, MCX charges and taxes).</span>
      </p>
    </section>
  );
}
