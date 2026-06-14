// Symbol universe table (interactive — Batch 5). Shows each symbol's full
// per-symbol config (symbolsRepo.list → SymbolConfig) and per-row controls:
//   • Enable / Disable   → onToggleEnabled(symbol, nextEnabled)
//   • Edit               → onEdit(symbol)  (opens the edit dialog)
//   • Promote to Live /  → onChangeMode(symbol, targetMode) (opens the confirm
//     Switch to Paper       modal; the loud paper→live path routes real money)
//
// Presentational: the route owns the dialog/modal state + mutation hooks and
// passes these callbacks in.

import { ListChecks, Pencil } from "lucide-react";
import type { CoreSymbol } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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

function pct(n: number): string {
  return `${formatNumber(n)}%`;
}

export interface SymbolsTableProps {
  symbols: CoreSymbol[];
  onToggleEnabled: (symbol: string, enabled: boolean) => void;
  onEdit: (symbol: CoreSymbol) => void;
  onChangeMode: (symbol: string, targetMode: "paper" | "live") => void;
  /** The symbol currently being mutated (disables its row controls). */
  busySymbol?: string | null;
}

export function SymbolsTable({
  symbols,
  onToggleEnabled,
  onEdit,
  onChangeMode,
  busySymbol = null,
}: SymbolsTableProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Symbol universe</CardTitle>
        <CardDescription>
          Per-symbol trading config ({formatNumber(symbols.length)}). Toggle, edit, or
          flip a symbol's lane.
        </CardDescription>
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
        ) : (
          <div className="overflow-x-auto">
            <Table aria-label="Symbol universe">
              <TableHeader>
                <TableRow>
                  <TableHead>Symbol</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">SL%</TableHead>
                  <TableHead className="text-right">Target%</TableHead>
                  <TableHead className="text-right">Band −</TableHead>
                  <TableHead className="text-right">Band +</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {symbols.map((s) => {
                  const isPaper = s.paperMode === true;
                  const busy = busySymbol === s.symbol;
                  return (
                    <TableRow key={s.symbol}>
                      <TableCell className="font-medium">{s.symbol}</TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={cn(
                            "font-medium",
                            s.enabled
                              ? "border-profit/40 text-profit"
                              : "border-border text-muted-foreground",
                          )}
                        >
                          {s.enabled ? "On" : "Off"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <ModePill paperMode={s.paperMode} />
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{s.product}</Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(s.qty)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{pct(s.slPct)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(s.targetPct)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(s.bandLowerPct)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(s.bandUpperPct)}</TableCell>
                      <TableCell>
                        <div className="flex items-center justify-end gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => onToggleEnabled(s.symbol, !s.enabled)}
                          >
                            {s.enabled ? "Disable" : "Enable"}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => onEdit(s)}
                          >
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
