// Open + closed trades tables for the Positions screen. Presentational: takes the
// fetched arrays. Renders ONLY the fields the core actually sends:
//   • active  ← OpenPosition (symbol, side, qty, entryPrice, slPrice, targetPrice, product, openedAt)
//   • closed  ← ClosedPosition (symbol, side, qty, product, entryPrice, exitReason, pnl, closedAt)
// v2: a SHORT's stop sits above its entry and its target below; P&L is the core's
// signed number for either side (a short that falls to target is a profit).
// The core's OpenPosition / ClosedPosition shapes do NOT carry mode or strategyId
// (they are stripped in src/store/repositories.ts), so those columns are not shown.

import { Briefcase, Inbox } from "lucide-react";
import type { CoreActivePosition, CoreClosedPosition } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { SideBadge } from "@/components/side-badge";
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
import { formatInr, formatNumber, formatPnl, formatTs, pnlTone } from "@/lib/format";

/** Humanise the core's snake_case exit reasons for display. */
const EXIT_LABELS: Record<string, string> = {
  stop_loss: "Stop loss",
  target: "Target",
  eod: "EOD square-off",
  manual: "Manual",
  protect_failed: "Protect failed",
  unfilled: "Unfilled",
};

function exitLabel(reason: string | null): string {
  if (!reason) return "—";
  return EXIT_LABELS[reason] ?? reason;
}

function ExitReasonBadge({ reason }: { reason: string | null }) {
  if (!reason) return <span className="text-muted-foreground">—</span>;
  const isLoss = reason === "stop_loss" || reason === "protect_failed";
  const isWin = reason === "target";
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-medium",
        isWin && "border-profit/40 text-profit",
        isLoss && "border-loss/40 text-loss",
      )}
    >
      {exitLabel(reason)}
    </Badge>
  );
}

function PnlCell({ pnl }: { pnl: number | null }) {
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

function TableEmpty({ icon: Icon, title, description }: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description: string;
}) {
  return (
    <Empty className="border-0 py-10">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon className="size-5" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export function PositionsView({
  active,
  closed,
}: {
  active: CoreActivePosition[];
  closed: CoreClosedPosition[];
}) {
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Open positions</CardTitle>
          <CardDescription>
            Live + pending positions ({formatNumber(active.length)})
          </CardDescription>
        </CardHeader>
        <CardContent>
          {active.length === 0 ? (
            <TableEmpty
              icon={Briefcase}
              title="No open positions"
              description="Open and pending trades appear here as signals fire."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table aria-label="Open positions">
                <TableHeader>
                  <TableRow>
                    <TableHead>Symbol</TableHead>
                    <TableHead>Side</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead className="text-right">Entry</TableHead>
                    <TableHead className="text-right">Stop</TableHead>
                    <TableHead className="text-right">Target</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead>Opened</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {active.map((p) => (
                    <TableRow key={p.symbol}>
                      <TableCell className="font-medium">{p.symbol}</TableCell>
                      <TableCell>
                        <SideBadge side={p.side} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(p.qty)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatInr(p.entryPrice)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatInr(p.slPrice)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatInr(p.targetPrice)}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{p.product}</Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">
                        {formatTs(p.openedAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Closed trades</CardTitle>
          <CardDescription>
            Most recent exits ({formatNumber(closed.length)})
          </CardDescription>
        </CardHeader>
        <CardContent>
          {closed.length === 0 ? (
            <TableEmpty
              icon={Inbox}
              title="No closed trades"
              description="Exited trades (target, stop-loss, EOD) appear here."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table aria-label="Closed trades">
                <TableHeader>
                  <TableRow>
                    <TableHead>Symbol</TableHead>
                    <TableHead>Side</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead className="text-right">Entry</TableHead>
                    <TableHead>Exit reason</TableHead>
                    <TableHead className="text-right">P&amp;L</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead>Closed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {closed.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="font-medium">{p.symbol}</TableCell>
                      <TableCell>
                        <SideBadge side={p.side} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(p.qty)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatInr(p.entryPrice)}
                      </TableCell>
                      <TableCell>
                        <ExitReasonBadge reason={p.exitReason} />
                      </TableCell>
                      <TableCell className="text-right">
                        <PnlCell pnl={p.pnl} />
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{p.product}</Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">
                        {formatTs(p.closedAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
