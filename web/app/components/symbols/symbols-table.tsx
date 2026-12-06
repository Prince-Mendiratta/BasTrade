// Symbol universe table (interactive — Batch 5). Shows each symbol's full
// per-symbol config (symbolsRepo.list → SymbolConfig) and per-row controls:
//   • Enable / Disable   → onToggleEnabled(symbol, nextEnabled)
//   • Edit               → onEdit(symbol)  (opens the edit dialog)
//   • Promote to Live /  → onChangeMode(symbol, targetMode) (opens the confirm
//     Switch to Paper       modal; the loud paper→live path routes real money)
//   • Long / Short       → onChangeSides(symbol, { allowLong } | { allowShort })
//     switches (v2)          BUY alerts open longs, SELL alerts open shorts. Shorts
//                            are intraday (MIS) only, so the Short switch is
//                            disabled — with the reason — on a CNC symbol.
//
// Presentational: the route owns the dialog/modal state + mutation hooks and
// passes these callbacks in.

import { isMcxKey, symbolDisplay } from "@/lib/mcx";
import { ListChecks, Pencil, Plus } from "lucide-react";
import type { CoreSymbol } from "@/server/core-data";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { formatNumber } from "@/lib/format";
import { useIsMobile } from "@/lib/use-is-mobile";

/** A coloured PAPER / LIVE pill matching the existing dashboard's mode column. */
function ModePill({ paperMode }: { paperMode?: boolean }) {
  const isPaper = paperMode === true;
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-semibold",
        isPaper ? "border-profit/40 text-profit" : "border-loss/40 text-loss",
      )}
    >
      {isPaper ? "PAPER" : "LIVE"}
    </Badge>
  );
}

function StatusPill({ enabled }: { enabled: boolean }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-medium",
        enabled ? "border-profit/40 text-profit" : "border-border text-muted-foreground",
      )}
    >
      {enabled ? "On" : "Off"}
    </Badge>
  );
}

function RowActions({
  symbol: s,
  isPaper,
  busy,
  onToggleEnabled,
  onEdit,
  onChangeMode,
  className,
}: {
  symbol: CoreSymbol;
  isPaper: boolean;
  busy: boolean;
  onToggleEnabled: (symbol: string, enabled: boolean) => void;
  onEdit: (symbol: CoreSymbol) => void;
  onChangeMode: (symbol: string, targetMode: "paper" | "live") => void;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)}>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => onToggleEnabled(s.symbol, !s.enabled)}>
        {s.enabled ? "Disable" : "Enable"}
      </Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => onEdit(s)}>
        <Pencil data-icon="inline-start" />
        Edit
      </Button>
      <Button
        variant={isPaper ? "default" : "outline"}
        size="sm"
        disabled={busy}
        onClick={() => onChangeMode(s.symbol, isPaper ? "live" : "paper")}
      >
        {isPaper ? "Promote to Live" : "Switch to Paper"}
      </Button>
    </div>
  );
}

/** The reason the Short switch is off-limits on a delivery (CNC) symbol. */
export const SHORT_MIS_ONLY = "Shorts are intraday (MIS) only";

function SideSwitches({
  symbol,
  disabled,
  onChange,
}: {
  symbol: CoreSymbol;
  disabled: boolean;
  onChange: (sides: { allowLong?: boolean; allowShort?: boolean }) => void;
}) {
  const id = `sides-${symbol.symbol.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const cnc = symbol.product !== "MIS";
  return (
    <div className="flex w-24 flex-col gap-1.5">
      <label className="flex items-center gap-2 text-sm">
        <Switch
          size="sm"
          checked={symbol.allowLong}
          disabled={disabled}
          aria-label={`Allow long (BUY) for ${symbol.symbol}`}
          onCheckedChange={(v) => onChange({ allowLong: v })}
        />
        <span aria-hidden="true">Long</span>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <Switch
          size="sm"
          // A CNC symbol can never have shorts on — show the effective state.
          checked={symbol.allowShort && !cnc}
          disabled={disabled || cnc}
          aria-label={`Allow short (SELL) for ${symbol.symbol}`}
          aria-describedby={cnc ? `${id}-short-why` : undefined}
          onCheckedChange={(v) => onChange({ allowShort: v })}
        />
        <span aria-hidden="true" className={cn(cnc && "text-muted-foreground")}>
          Short
        </span>
      </label>
      {cnc ? (
        <p id={`${id}-short-why`} className="text-xs leading-snug whitespace-normal text-muted-foreground">
          {SHORT_MIS_ONLY}
        </p>
      ) : null}
    </div>
  );
}

function pct(n: number): string {
  return `${formatNumber(n)}%`;
}

/** Size: shares (EQ) or lots of an index (FUT). */
function sizeText(s: CoreSymbol): string {
  if (s.kind === "FUT") return `${formatNumber(s.lots ?? 0)} lot${s.lots === 1 ? "" : "s"}`;
  return formatNumber(s.qty);
}

/** Stop / target: % or index points (FUT points mode); v3: the stop in points, target or "no target". */
function exitsText(s: CoreSymbol): string {
  if (s.signalMode === "v3_long_short_exit") {
    const stop = `${formatNumber(s.slPoints ?? 30)} pts`;
    return s.targetMode === "fixed" ? `${stop} / ${formatNumber(s.targetPoints ?? 0)} pts` : `${stop} / no target`;
  }
  if (s.kind === "FUT" && s.exitMode === "points") return `${formatNumber(s.slPoints ?? 0)} / ${formatNumber(s.targetPoints ?? 0)} pts`;
  return `${pct(s.slPct)} / ${pct(s.targetPct)}`;
}

const BAND_REF_SHORT: Record<string, string> = { spot: "spot", chart_contract: "near-month", traded: "traded" };

/** MCX M8 — an MCX symbol's name cell: its ticker (the key without "MCX:"). */
function nameOf(s: CoreSymbol): string {
  return symbolDisplay(s.symbol).name;
}

/** The name cell's badges: product (EQ), or the index + "Future" (FUT). */
function KindBadges({ s }: { s: CoreSymbol }) {
  if (s.kind === "FUT") {
    const mcx = isMcxKey(s.symbol);
    return (
      <>
        <Badge variant="secondary" title={mcx ? "Commodity future (MCX), intraday" : "Index future, intraday"}>
          {s.underlying ?? "?"} {mcx ? "MCX" : "FUT"}
        </Badge>
        {s.bandRef ? (
          <span className="text-xs text-muted-foreground" title="Band reference">
            band: {BAND_REF_SHORT[s.bandRef] ?? s.bandRef}
          </span>
        ) : (
          <span className="text-xs font-medium text-loss">band not set</span>
        )}
      </>
    );
  }
  return (
    <Badge variant="secondary" title="Product">
      {s.product}
    </Badge>
  );
}

export interface SymbolsTableProps {
  symbols: CoreSymbol[];
  onToggleEnabled: (symbol: string, enabled: boolean) => void;
  onEdit: (symbol: CoreSymbol) => void;
  onChangeMode: (symbol: string, targetMode: "paper" | "live") => void;
  /** F6 — open the "Add a symbol" dialog. Omitted → no Add button. */
  onAdd?: () => void;
  /** Flip one per-side switch. Omitted → the switches are read-only. */
  onChangeSides?: (
    symbol: CoreSymbol,
    sides: { allowLong?: boolean; allowShort?: boolean },
  ) => void;
  /** The symbol currently being mutated (disables its row controls). */
  busySymbol?: string | null;
}

export function SymbolsTable({
  symbols,
  onToggleEnabled,
  onEdit,
  onChangeMode,
  onAdd,
  onChangeSides,
  busySymbol = null,
}: SymbolsTableProps) {
  const isMobile = useIsMobile();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Your symbols</CardTitle>
        <CardDescription>
          Alerts are traded only for these ({formatNumber(symbols.length)}). New symbols start on paper; promote one to live when you are ready.
        </CardDescription>
        {onAdd ? (
          <CardAction>
            <Button size="sm" onClick={onAdd}>
              <Plus data-icon="inline-start" />
              Add symbol
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent>
        {symbols.length === 0 ? (
          <Empty className="border-0 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ListChecks className="size-5" />
              </EmptyMedia>
              <EmptyTitle>No symbols configured</EmptyTitle>
              <EmptyDescription>
                The tradable symbol universe will appear here once configured.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : isMobile ? (
          // L3 — at phone width: one stacked card per symbol, every control reachable.
          <ul aria-label="Symbol universe" className="flex flex-col gap-3">
            {symbols.map((s) => {
              const isPaper = s.paperMode === true;
              const busy = busySymbol === s.symbol;
              return (
                <li key={s.symbol} className="flex flex-col gap-3 rounded-2xl border p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{nameOf(s)}</span>
                    <KindBadges s={s} />
                    <StatusPill enabled={s.enabled} />
                    <ModePill paperMode={s.paperMode} />
                  </div>
                  <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
                    <SideSwitches
                      symbol={s}
                      disabled={busy || !onChangeSides}
                      onChange={(sides) => onChangeSides?.(s, sides)}
                    />
                    <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 text-sm">
                      <dt className="text-muted-foreground">{s.kind === "FUT" ? "Lots" : "Qty"}</dt>
                      <dd className="tabular-nums">{sizeText(s)}</dd>
                      <dt className="text-muted-foreground">Stop / Target</dt>
                      <dd className="tabular-nums">{exitsText(s)}</dd>
                      <dt className="text-muted-foreground">Band − / +</dt>
                      <dd className="tabular-nums">
                        {pct(s.bandLowerPct)} / {pct(s.bandUpperPct)}
                      </dd>
                    </dl>
                  </div>
                  <RowActions
                    symbol={s}
                    isPaper={isPaper}
                    busy={busy}
                    onToggleEnabled={onToggleEnabled}
                    onEdit={onEdit}
                    onChangeMode={onChangeMode}
                    className="justify-start"
                  />
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="overflow-x-auto">
            <Table aria-label="Symbol universe">
              <TableHeader>
                <TableRow>
                  <TableHead>Symbol</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>Sides</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead className="text-right">Stop / Target</TableHead>
                  <TableHead className="text-right">Band − / +</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {symbols.map((s) => {
                  const isPaper = s.paperMode === true;
                  const busy = busySymbol === s.symbol;
                  return (
                    <TableRow key={s.symbol}>
                      <TableCell>
                        {/* Product sits with the name: it decides whether shorts are possible. */}
                        <div className="flex items-center gap-2">
                          <span className="font-medium">{nameOf(s)}</span>
                          <KindBadges s={s} />
                        </div>
                      </TableCell>
                      <TableCell>
                        <StatusPill enabled={s.enabled} />
                      </TableCell>
                      <TableCell>
                        <ModePill paperMode={s.paperMode} />
                      </TableCell>
                      <TableCell>
                        <SideSwitches
                          symbol={s}
                          disabled={busy || !onChangeSides}
                          onChange={(sides) => onChangeSides?.(s, sides)}
                        />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{sizeText(s)}</TableCell>
                      <TableCell className="text-right tabular-nums">{exitsText(s)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {pct(s.bandLowerPct)} / {pct(s.bandUpperPct)}
                      </TableCell>
                      <TableCell>
                        <RowActions
                          symbol={s}
                          isPaper={isPaper}
                          busy={busy}
                          onToggleEnabled={onToggleEnabled}
                          onEdit={onEdit}
                          onChangeMode={onChangeMode}
                          className="justify-end"
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
