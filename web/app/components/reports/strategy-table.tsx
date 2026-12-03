// The Strategy report table: one row per (symbol × strategy × mode × side) group, with
// trades, win-rate, gross/net P&L, and max drawdown — plus a CSV download button.
// Presentational: takes the rows and a download callback. 1:1 with the core's
// StrategySummaryRow (src/store/repositories.ts).

import { Download, Inbox, Info } from "lucide-react";
import type { CoreStrategyRow } from "@/server/core-data";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SideBadge } from "@/components/side-badge";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { formatInr, formatNumber, formatPnl, pnlTone } from "@/lib/format";
import { reportTotals, spansBothLanes, BLEND_CAVEAT } from "@/lib/report-charts";
import { exchangeLabel } from "@/lib/report-exchange";
import { symbolDisplay } from "@/lib/mcx";

function PnlCell({ pnl }: { pnl: number }) {
  const tone = pnlTone(pnl);
  return (
    <span
      className={cn(
        "tabular-nums font-medium",
        tone === "profit" && "text-profit",
        tone === "loss" && "text-loss",
      )}
    >
      {formatPnl(pnl)}
    </span>
  );
}

function pct(winRate: number): string {
  return `${(Math.round(winRate * 1000) / 10).toFixed(1)}%`;
}

export function StrategyTable({
  rows,
  onDownloadCsv,
}: {
  rows: CoreStrategyRow[];
  onDownloadCsv: () => void;
}) {
  const totals = reportTotals(rows);
  const blended = spansBothLanes(rows);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Strategy report</CardTitle>
        <CardDescription>
          Per-group performance ({formatNumber(rows.length)} groups)
        </CardDescription>
        <CardAction>
          <Button
            variant="outline"
            size="sm"
            onClick={onDownloadCsv}
            disabled={rows.length === 0}
          >
            <Download data-icon="inline-start" />
            Download CSV
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Empty className="border-0 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox className="size-5" />
              </EmptyMedia>
              <EmptyTitle>No trades in this range</EmptyTitle>
              <EmptyDescription>
                Adjust the date range or filters to see per-group performance.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table aria-label="Strategy report">
              <TableHeader>
                <TableRow>
                  <TableHead>Symbol</TableHead>
                  <TableHead>Market</TableHead>
                  <TableHead>Strategy</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>Side</TableHead>
                  <TableHead className="text-right">Trades</TableHead>
                  <TableHead className="text-right">Win-rate</TableHead>
                  <TableHead className="text-right">Gross P&amp;L</TableHead>
                  <TableHead className="text-right">Net P&amp;L</TableHead>
                  <TableHead className="text-right">Max DD</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={`${r.symbol}|${r.strategyId ?? "default"}|${r.mode}|${r.side}`}>
                    <TableCell className="font-medium">{symbolDisplay(r.symbol).name}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{exchangeLabel(r.exchange ?? (r.symbol.startsWith("MCX:") ? "MCX" : "NSE"))}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {r.strategyId ?? "default"}
                    </TableCell>
                    <TableCell>
                      {/* Neutral lane chip — NOT the profit/loss tokens, which
                          would overload P&L semantics (red on a 'live' row reads
                          like an error). paper = filled secondary, live = outline. */}
                      <Badge
                        variant={r.mode === "paper" ? "secondary" : "outline"}
                        className="font-medium uppercase"
                      >
                        {r.mode}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <SideBadge side={r.side} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(r.trades)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{pct(r.winRate)}</TableCell>
                    <TableCell className="text-right">
                      <PnlCell pnl={r.grossPnl} />
                    </TableCell>
                    <TableCell className="text-right">
                      <PnlCell pnl={r.netPnl} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-loss">
                      {formatInr(Math.abs(r.maxDrawdown))}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell colSpan={4} className="font-medium">
                    Total
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatNumber(totals.trades)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {totals.winRatePct.toFixed(1)}%
                  </TableCell>
                  <TableCell className="text-right">
                    <PnlCell pnl={totals.grossPnl} />
                  </TableCell>
                  <TableCell className="text-right">
                    <PnlCell pnl={totals.netPnl} />
                  </TableCell>
                  <TableCell />
                </TableRow>
              </TableFooter>
            </Table>
          </div>
        )}
        {/* Blend caveat: when rows span BOTH lanes the Total row and blended
            win-rate mix simulated (paper) + real (live) P&L. */}
        {blended ? (
          <p className="mt-3 flex items-start gap-1.5 text-xs text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{BLEND_CAVEAT}</span>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
