// Long / Short / All headline numbers for the Strategy report (the core's
// `bySide` roll-up). Each tile is a labelled group so a screen reader hears
// "Long trades: trades 4, win rate 75.0%, net P&L ₹300.00".

import { ArrowDownRight, ArrowUpRight, Sigma } from "lucide-react";
import type { CoreBySide, CoreSideSummary } from "@/server/core-data";
import { cn } from "@/lib/utils";
import { formatNumber, formatPnl, pnlTone } from "@/lib/format";

function winRate(s: CoreSideSummary): string {
  if (s.trades === 0) return "—";
  return `${(Math.round(s.winRate * 1000) / 10).toFixed(1)}%`;
}

function Tile({
  title,
  hint,
  icon: Icon,
  summary,
}: {
  title: string;
  hint: string;
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
  summary: CoreSideSummary;
}) {
  const tone = pnlTone(summary.netPnl);
  return (
    <section
      role="group"
      aria-label={title}
      className="flex flex-col gap-3 rounded-2xl border bg-card p-4 text-card-foreground"
    >
      <div className="flex items-center gap-2">
        <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
        <h3 className="text-sm font-semibold">{title}</h3>
        <span className="text-xs text-muted-foreground">{hint}</span>
      </div>
      <dl className="grid grid-cols-[auto_auto_minmax(0,1fr)] gap-x-4 gap-y-2">
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">Trades</dt>
          <dd className="text-lg font-semibold tabular-nums">{formatNumber(summary.trades)}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">Win rate</dt>
          <dd className="text-lg font-semibold tabular-nums">{winRate(summary)}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">Net P&amp;L</dt>
          <dd
            className={cn(
              "text-lg font-semibold tabular-nums break-words",
              tone === "profit" && "text-profit",
              tone === "loss" && "text-loss",
            )}
          >
            {formatPnl(summary.netPnl)}
          </dd>
        </div>
      </dl>
    </section>
  );
}

export function SideSplit({ bySide }: { bySide: CoreBySide }) {
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      <Tile title="Long trades" hint="BUY alerts" icon={ArrowUpRight} summary={bySide.long} />
      <Tile title="Short trades" hint="SELL alerts" icon={ArrowDownRight} summary={bySide.short} />
      <Tile title="All trades" hint="Long + short" icon={Sigma} summary={bySide.total} />
    </div>
  );
}
