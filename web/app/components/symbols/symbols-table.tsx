// Symbol universe table (READ-ONLY in Batch 3 — mutations land in Batch 5). Shows
// each symbol's full per-symbol config exactly as the core returns it
// (symbolsRepo.list → SymbolConfig). No toggle/edit/promote/remove controls yet.

import { ListChecks } from "lucide-react";
import type { CoreSymbol } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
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

export function SymbolsTable({ symbols }: { symbols: CoreSymbol[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Symbol universe</CardTitle>
        <CardDescription>
          Per-symbol trading config ({formatNumber(symbols.length)}). Read-only —
          editing arrives in a later release.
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
                </TableRow>
              </TableHeader>
              <TableBody>
                {symbols.map((s) => (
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
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
