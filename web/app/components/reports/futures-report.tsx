// Reports → Futures (Wave 2 F6): closed futures trades by index and by contract, over the report
// filters (dates, lane). Rolls are F8: until automatic rollover exists every futures trade lives in
// one contract, so the roll view is a clearly-marked placeholder, never invented data.

import { CandlestickChart, Repeat } from "lucide-react";
import type { CoreFuturesReport } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { formatInr, formatNumber, pnlTone } from "@/lib/format";

function Pnl({ v }: { v: number }) {
  const tone = pnlTone(v);
  return <span className={cn("font-medium tabular-nums", tone === "profit" && "text-profit", tone === "loss" && "text-loss")}>{formatInr(v)}</span>;
}

function pts(n: number): string {
  return `${n > 0 ? "+" : ""}${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(n)}`;
}

function winRate(wins: number, trades: number): string {
  return trades > 0 ? `${Math.round((wins / trades) * 100)}%` : "—";
}

export function FuturesReport({ report }: { report: CoreFuturesReport }) {
  return (
    <div className="flex flex-col gap-6">
      {report.rows.length === 0 ? (
        <Card>
          <CardContent>
            <Empty className="border-0 py-10">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CandlestickChart className="size-5" />
                </EmptyMedia>
                <EmptyTitle>No closed futures trades</EmptyTitle>
                <EmptyDescription>Closed futures trades in the chosen dates appear here, by index and by contract.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {report.byUnderlying.map((u) => (
              <Card key={`${u.exchange ?? "NFO"}|${u.underlying}`} role="group" aria-label={`${u.underlying} futures`}>
                <CardHeader>
                  <CardDescription>{u.underlying} futures{u.exchange === "MCX" ? " (MCX)" : ""}</CardDescription>
                  <CardTitle className="text-2xl">
                    <Pnl v={u.grossPnl} />
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-sm text-muted-foreground">
                  {formatNumber(u.trades)} trades · {winRate(u.wins, u.trades)} won · {formatNumber(u.lots)} lots · {pts(u.pointsPnl)} pts
                </CardContent>
              </Card>
            ))}
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">By contract</CardTitle>
              <CardDescription>Before costs. Points are per unit, added over the trades.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <Table aria-label="Futures by contract">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Index / commodity</TableHead>
                      <TableHead>Market</TableHead>
                      <TableHead>Contract</TableHead>
                      <TableHead>Lane</TableHead>
                      <TableHead className="text-right">Trades</TableHead>
                      <TableHead className="text-right">Won</TableHead>
                      <TableHead className="text-right">Lots</TableHead>
                      <TableHead className="text-right">Points</TableHead>
                      <TableHead className="text-right">P&amp;L</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {report.rows.map((r) => (
                      <TableRow key={`${r.exchange ?? "NFO"}|${r.underlying}|${r.contract}|${r.mode}`}>
                        <TableCell className="font-medium">{r.underlying}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{r.exchange === "MCX" ? "MCX" : "NSE F&O"}</TableCell>
                        <TableCell className="font-mono text-xs">{r.contract}</TableCell>
                        <TableCell className={cn("text-xs font-semibold", r.mode === "live" ? "text-loss" : "text-profit")}>{r.mode.toUpperCase()}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatNumber(r.trades)}</TableCell>
                        <TableCell className="text-right tabular-nums">{winRate(r.wins, r.trades)}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatNumber(r.lots)}</TableCell>
                        <TableCell className="text-right tabular-nums">{pts(r.pointsPnl)}</TableCell>
                        <TableCell className="text-right">
                          <Pnl v={r.grossPnl} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </>
      )}

      <Card className="border-dashed bg-muted/30" role="note" aria-label="Rolled trades">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Repeat className="size-4 text-muted-foreground" aria-hidden="true" />
            Rolled trades
          </CardTitle>
          <CardDescription>
            Not available yet. Futures close the same day for now, so no trade moves from one month's contract to the
            next. When automatic rollover is built, a rolled trade will show here as one trade across its contracts,
            with the cost of each roll.
          </CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
