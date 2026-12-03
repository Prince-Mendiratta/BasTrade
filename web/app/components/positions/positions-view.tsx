// Open + closed trades tables for the Positions screen. Presentational: takes the
// fetched arrays. Renders ONLY the fields the core actually sends:
//   • active  ← OpenPosition (symbol, side, qty, entryPrice, slPrice, targetPrice, product, openedAt)
//   • closed  ← ClosedPosition (symbol, side, qty, product, entryPrice, exitReason, pnl, closedAt)
// v2: a SHORT's stop sits above its entry and its target below; P&L is the core's
// signed number for either side (a short that falls to target is a profit).
// Wave 2 F6: the core also sends the lane, the contract, lots, the margin held, the LTP-based
// P&L (₹ and index points) and a protection state (src/server/futuresView.ts). An older core
// sends none of them: those cells show "—".

import { symbolDisplay } from "@/lib/mcx";
import { Briefcase, Inbox, Lock, Hand } from "lucide-react";
import type { CoreActivePosition, CoreClosedPosition } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { SideBadge } from "@/components/side-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ProtectionBadge } from "@/components/positions/protection-badge";
import { lockoutLabel, PROTECTION_LABELS, PROTECTION_REASONS, protectionIsUrgent, urgentAction } from "@/lib/futures";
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
  gap_stop: "Gap past stop",
  gap_target: "Gap past target",
  expiry: "Expiry",
  roll: "Rolled",
  manual: "Manual",
  protect_failed: "Protect failed",
  unfilled: "Unfilled",
  // Trading rules v3.
  signal_exit: "EXIT alert",
  reversal: "Reversed",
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

/** The symbol cell: name, product / FUT badge, the contract and the lane. */
function SymbolCell({ p }: { p: CoreActivePosition | CoreClosedPosition }) {
  const fut = p.kind === "FUT";
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2">
        <span className="font-medium">{symbolDisplay(p.symbol).label}</span>
        <Badge variant="secondary">{fut ? "FUT" : p.product}</Badge>
        {p.mode ? (
          <span className={cn("text-[11px] font-semibold", p.mode === "live" ? "text-loss" : "text-profit")}>
            {p.mode.toUpperCase()}
          </span>
        ) : null}
      </div>
      {fut && p.contract ? <span className="font-mono text-xs text-muted-foreground">{p.contract}</span> : null}
    </div>
  );
}

/** Size: shares, or lots (and units) for a future. */
function SizeCell({ p }: { p: CoreActivePosition | CoreClosedPosition }) {
  if (p.kind === "FUT" && p.lots !== null) {
    return (
      <span className="flex flex-col items-end">
        <span>
          {formatNumber(p.lots)} lot{p.lots === 1 ? "" : "s"}
        </span>
        <span className="text-xs text-muted-foreground">{formatNumber(p.qty)} units</span>
      </span>
    );
  }
  return <>{formatNumber(p.qty)}</>;
}

function points(n: number | null): string | null {
  if (n === null) return null;
  const sign = n > 0 ? "+" : "";
  return `${sign}${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(n)} pts`;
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
  lockouts = [],
  futMargin = null,
  nowMs = Date.now(),
}: {
  active: CoreActivePosition[];
  closed: CoreClosedPosition[];
  /** Today's day-lockout keys (status.stoppedOutToday): symbols, and "FUT:<index>" for futures. */
  lockouts?: string[];
  /** Futures margin held per lane and today's budget (null = no futures data from the core). */
  futMargin?: { used: { paper: number; live: number }; budget: number | null } | null;
  /** The clock for "no stop for more than ~30 s" (tests pin it). */
  nowMs?: number;
}) {
  // Urgent: act by hand, or no stop for > ~30 s. A stop being put back right now is a softer note.
  const needsYou = active.filter((p) => p.protection !== null && protectionIsUrgent(p.protection, nowMs, p.openedAt));
  const rearming = active.filter((p) => p.protection?.state === "unprotected" && !protectionIsUrgent(p.protection, nowMs, p.openedAt));
  const hasFut = active.some((p) => p.kind === "FUT");
  return (
    <div className="flex flex-col gap-6">
      {needsYou.length > 0 ? (
        <Alert variant="destructive" role="alert">
          <Hand aria-hidden="true" />
          <AlertTitle>
            {needsYou.length === 1 ? "1 position needs you" : `${needsYou.length} positions need you`}
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-5">
              {needsYou.map((p) => (
                <li key={p.id ?? p.symbol}>
                  <span className="font-semibold">{symbolDisplay(p.symbol).label}</span>
                  {p.contract ? ` (${p.contract})` : ""}
                  {p.mode ? ` · ${p.mode === "live" ? "LIVE" : "paper"}` : ""}: {PROTECTION_LABELS[p.protection!.state].label}.{" "}
                  {PROTECTION_REASONS[p.protection!.reason] ?? PROTECTION_LABELS[p.protection!.state].help}{" "}
                  <span className="font-medium">{urgentAction(p.protection!.state, p.mode)}</span>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {rearming.length > 0 ? (
        <Alert role="status" className="border-warning/50 bg-warning/10">
          <AlertTitle>Putting a stop back</AlertTitle>
          <AlertDescription>
            {rearming.map((p) => p.symbol).join(", ")}: no working stop for a moment; the system is placing it again. This
            turns red if it lasts more than 30 seconds.
          </AlertDescription>
        </Alert>
      ) : null}

      {lockouts.length > 0 || (futMargin && (hasFut || futMargin.budget !== null)) ? (
        <div className="grid gap-4 md:grid-cols-2">
          {lockouts.length > 0 ? (
            <Card role="region" aria-label="Locked for today">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Lock className="size-4 text-muted-foreground" aria-hidden="true" />
                  Locked for today (stop-loss hit)
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="flex flex-col gap-1.5 text-sm">
                  {lockouts.map((k) => {
                    const l = lockoutLabel(k);
                    return (
                      <li key={k} className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-medium">{l.name}</span>
                        <span className="text-xs text-muted-foreground">{l.detail}</span>
                      </li>
                    );
                  })}
                </ul>
              </CardContent>
            </Card>
          ) : null}
          {futMargin && (hasFut || futMargin.budget !== null) ? (
            <Card role="region" aria-label="Futures margin">
              <CardHeader>
                <CardTitle className="text-sm">Futures margin held</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-1 text-sm">
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">Paper</span>
                  <span className="tabular-nums">{formatInr(futMargin.used.paper)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">Live</span>
                  <span className="tabular-nums">{formatInr(futMargin.used.live)}</span>
                </div>
                <div className="flex justify-between gap-3 border-t border-border/60 pt-1">
                  <span className="text-muted-foreground">Today's budget</span>
                  <span className="tabular-nums">{futMargin.budget !== null ? formatInr(futMargin.budget) : "Not confirmed"}</span>
                </div>
              </CardContent>
            </Card>
          ) : null}
        </div>
      ) : null}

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
                    <TableHead className="sticky left-0 z-10 bg-card">Symbol</TableHead>
                    <TableHead>Side</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead className="text-right">Entry</TableHead>
                    <TableHead className="text-right">Stop / Target</TableHead>
                    <TableHead className="text-right">Now</TableHead>
                    <TableHead className="text-right">P&amp;L</TableHead>
                    <TableHead>Protection</TableHead>
                    <TableHead className="text-right">Margin held</TableHead>
                    <TableHead>Opened</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {active.map((p, i) => {
                    const pending = p.status === "pending";
                    return (
                      <TableRow key={p.id ?? `${p.symbol}-${i}`}>
                        <TableCell className="sticky left-0 z-10 bg-card">
                          <SymbolCell p={p} />
                        </TableCell>
                        <TableCell>
                          <SideBadge side={p.side} />
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          <SizeCell p={p} />
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {pending ? <span className="text-muted-foreground">≈ {formatInr(p.entryPrice)}</span> : formatInr(p.entryPrice)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {pending ? (
                            "—"
                          ) : (
                            <span className="flex flex-col items-end">
                              <span title="Stop-loss">{formatInr(p.slPrice)}</span>
                              <span className="text-xs text-muted-foreground" title="Target">
                                {formatInr(p.targetPrice)}
                              </span>
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{formatInr(p.ltp)}</TableCell>
                        <TableCell className="text-right">
                          {p.pnlRupees !== null ? (
                            <span className="flex flex-col items-end">
                              <PnlCell pnl={p.pnlRupees} />
                              {p.kind === "FUT" ? (
                                <span className="text-xs text-muted-foreground tabular-nums">{points(p.pnlPoints)}</span>
                              ) : null}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <ProtectionBadge protection={p.protection} id={`prot-${p.id ?? i}`} nowMs={nowMs} openedAt={p.openedAt} />
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {p.kind === "FUT" ? formatInr(p.capitalCharge) : <span className="text-muted-foreground">—</span>}
                        </TableCell>
                        <TableCell className="whitespace-normal text-xs text-muted-foreground tabular-nums">{formatTs(p.openedAt)}</TableCell>
                      </TableRow>
                    );
                  })}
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
                    <TableHead className="sticky left-0 z-10 bg-card">Symbol</TableHead>
                    <TableHead>Side</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead className="text-right">Entry</TableHead>
                    <TableHead>Exit reason</TableHead>
                    <TableHead className="text-right">P&amp;L</TableHead>
                    <TableHead>Closed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {closed.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="sticky left-0 z-10 bg-card">
                        <SymbolCell p={p} />
                      </TableCell>
                      <TableCell>
                        <SideBadge side={p.side} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        <SizeCell p={p} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatInr(p.entryPrice)}
                      </TableCell>
                      <TableCell>
                        <ExitReasonBadge reason={p.exitReason} />
                      </TableCell>
                      <TableCell className="text-right">
                        <span className="flex flex-col items-end">
                          <PnlCell pnl={p.pnl} />
                          {p.kind === "FUT" && p.pnlPoints !== null ? (
                            <span className="text-xs text-muted-foreground tabular-nums">{points(p.pnlPoints)}</span>
                          ) : null}
                        </span>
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
