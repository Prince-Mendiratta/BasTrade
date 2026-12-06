// Trades (Simple-UX): positions (open + recent closed) with today's P&L, every alert with what was done
// with it, the reports, and the raw system log — one page, four tabs. /positions and /reports redirect here.

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PositionsView } from "@/components/positions/positions-view";
import { ActivityLog } from "@/components/positions/activity-log";
import { AlertsTable } from "@/components/trades/alerts-table";
import { ReportsPanel } from "@/components/reports/reports-panel";
import { ScreenError, TableSkeleton } from "@/components/screen-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useInbox, useLog, usePositions, useStatus } from "@/lib/queries";
import { formatPnl, pnlTone } from "@/lib/format";
import { cn } from "@/lib/utils";

export const TRADES_TABS = ["open", "alerts", "reports", "log"] as const;
export type TradesTab = (typeof TRADES_TABS)[number];

export const Route = createFileRoute("/_authed/trades")({
  validateSearch: (search: Record<string, unknown>): { tab?: TradesTab } => {
    const t = search.tab;
    return typeof t === "string" && (TRADES_TABS as readonly string[]).includes(t) ? { tab: t as TradesTab } : {};
  },
  component: TradesPage,
});

function TradesPage() {
  const { tab = "open" } = Route.useSearch();
  const navigate = useNavigate({ from: "/trades" });
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <Tabs
        value={tab}
        onValueChange={(v) => {
          if ((TRADES_TABS as readonly string[]).includes(v)) void navigate({ search: { tab: v as TradesTab }, replace: true });
        }}
        className="gap-6"
      >
        <TabsList>
          <TabsTrigger value="open">Positions</TabsTrigger>
          <TabsTrigger value="alerts">Alerts</TabsTrigger>
          <TabsTrigger value="reports">Reports</TabsTrigger>
          <TabsTrigger value="log">System log</TabsTrigger>
        </TabsList>
        <TabsContent value="open" className="flex flex-col gap-6">
          {tab === "open" ? <PositionsTab /> : null}
        </TabsContent>
        <TabsContent value="alerts">{tab === "alerts" ? <AlertsTab /> : null}</TabsContent>
        <TabsContent value="reports">{tab === "reports" ? <ReportsPanel /> : null}</TabsContent>
        <TabsContent value="log">{tab === "log" ? <LogTab /> : null}</TabsContent>
      </Tabs>
    </div>
  );
}

const TONE = { profit: "text-profit", loss: "text-loss", flat: "text-foreground" } as const;

function PositionsTab() {
  const positions = usePositions();
  // F6 — the day lockouts (incl. "FUT:<index>") and the futures margin held / budget.
  const status = useStatus();
  if (positions.isError) return <ScreenError error={positions.error} onRetry={() => positions.refetch()} />;
  return (
    <>
      {status.data ? (
        <section aria-label="Today's P&L" className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-card px-4 py-3">
            <span className="text-xs text-muted-foreground">Paper P&amp;L today</span>
            <span className={cn("text-2xl font-semibold tabular-nums", TONE[pnlTone(status.data.paperRealizedPnl)])}>{formatPnl(status.data.paperRealizedPnl)}</span>
          </div>
          <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-card px-4 py-3">
            <span className="text-xs text-muted-foreground">Live P&amp;L today</span>
            <span className={cn("text-2xl font-semibold tabular-nums", TONE[pnlTone(status.data.realizedPnl)])}>{formatPnl(status.data.realizedPnl)}</span>
          </div>
        </section>
      ) : null}
      {positions.data ? (
        <PositionsView
          active={positions.data.active}
          closed={positions.data.closed}
          lockouts={status.data?.stoppedOutToday ?? []}
          futMargin={status.data?.futMarginUsed ? { used: status.data.futMarginUsed, budget: status.data.futMarginBudget } : null}
        />
      ) : (
        <TableSkeleton rows={4} />
      )}
    </>
  );
}

function AlertsTab() {
  const inbox = useInbox(200);
  if (inbox.isError) return <ScreenError error={inbox.error} onRetry={() => inbox.refetch()} />;
  return inbox.data ? <AlertsTable rows={inbox.data} /> : <TableSkeleton rows={6} />;
}

function LogTab() {
  const log = useLog();
  if (log.isError) return <ScreenError error={log.error} onRetry={() => log.refetch()} />;
  return log.data ? <ActivityLog entries={log.data} /> : <TableSkeleton rows={5} />;
}
