import { createFileRoute } from "@tanstack/react-router";
import { PositionsView } from "@/components/positions/positions-view";
import { ActivityLog } from "@/components/positions/activity-log";
import { ScreenError, TableSkeleton } from "@/components/screen-state";
import { useLog, usePositions, useStatus } from "@/lib/queries";

export const Route = createFileRoute("/_authed/positions")({
  component: PositionsPage,
});

function PositionsPage() {
  const positions = usePositions();
  const log = useLog();
  // F6 — the day lockouts (incl. "FUT:<index>") and the futures margin held / budget.
  const status = useStatus();

  if (positions.isError) {
    return <ScreenError error={positions.error} onRetry={() => positions.refetch()} />;
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      {positions.data ? (
        <PositionsView
          active={positions.data.active}
          closed={positions.data.closed}
          lockouts={status.data?.stoppedOutToday ?? []}
          futMargin={
            status.data?.futMarginUsed
              ? { used: status.data.futMarginUsed, budget: status.data.futMarginBudget }
              : null
          }
        />
      ) : (
        <TableSkeleton rows={4} />
      )}

      {log.isError ? (
        <ScreenError error={log.error} onRetry={() => log.refetch()} />
      ) : log.data ? (
        <ActivityLog entries={log.data} />
      ) : (
        <TableSkeleton rows={5} />
      )}
    </div>
  );
}
