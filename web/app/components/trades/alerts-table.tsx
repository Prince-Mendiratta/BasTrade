// Trades → Alerts (Simple-UX): every TradingView alert (the core's alert inbox, newest first) with what
// was done with it, in plain words (lib/today.ts alertOutcome → lib/trader-labels.ts).

import { BellRing } from "lucide-react";
import type { CoreInboxRow } from "@/server/core-data";
import { alertOutcome } from "@/lib/today";
import { OutcomeBadge } from "@/components/today/today-view";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { describeReason } from "@/lib/trader-labels";
import { symbolDisplay } from "@/lib/mcx";
import { formatInr, formatNumber, formatTs } from "@/lib/format";

export function AlertsTable({ rows }: { rows: CoreInboxRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Alerts</CardTitle>
        <CardDescription>Every alert TradingView sent, newest first, and what was done with it ({formatNumber(rows.length)}).</CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Empty className="border-0 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BellRing className="size-5" />
              </EmptyMedia>
              <EmptyTitle>No alerts yet</EmptyTitle>
              <EmptyDescription>Alerts from TradingView appear here. Set them up in Settings → Trading.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table aria-label="Alerts">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-40">Time</TableHead>
                  <TableHead>Symbol</TableHead>
                  <TableHead>Signal</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>Why</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const o = alertOutcome(r);
                  const code = r.decision === "SKIP" || r.state === "failed" || r.state === "stale" ? r.reason : r.decision === null ? r.heldReason : null;
                  const action = code ? describeReason(code)?.action : null;
                  return (
                    <TableRow key={r.id}>
                      <TableCell className="text-muted-foreground tabular-nums">{formatTs(r.receivedAt)}</TableCell>
                      <TableCell className="font-medium">
                        {symbolDisplay(r.symbol).label}
                        {r.strategyId ? <span className="ml-2 text-xs text-muted-foreground">{r.strategyId}</span> : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary" className="font-semibold">
                          {r.action}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{r.price !== null ? formatInr(r.price) : "—"}</TableCell>
                      <TableCell>
                        <OutcomeBadge row={r} />
                      </TableCell>
                      <TableCell className="max-w-md whitespace-normal">
                        {o.why ? <span className="text-sm">{o.why}</span> : <span className="text-muted-foreground">—</span>}
                        {action ? <span className="block text-xs text-muted-foreground">{action}</span> : null}
                        {code ? <span className="block font-mono text-[11px] text-muted-foreground/80">{code}</span> : null}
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
