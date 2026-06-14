import { createFileRoute } from "@tanstack/react-router";
import { PositionsView } from "@/components/positions/positions-view";
import { ActivityLog } from "@/components/positions/activity-log";
import { ScreenError, TableSkeleton } from "@/components/screen-state";
import { useLog, usePositions } from "@/lib/queries";

export const Route = createFileRoute("/_authed/positions")({
  component: PositionsPage,
});

function PositionsPage() {
  const positions = usePositions();
  const log = useLog();

  if (positions.isError) {
    return <ScreenError error={positions.error} onRetry={() => positions.refetch()} />;
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      {positions.data ? (
        <PositionsView active={positions.data.active} closed={positions.data.closed} />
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
