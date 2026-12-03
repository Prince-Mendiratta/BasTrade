import { createFileRoute } from "@tanstack/react-router";
import { HomeDashboard } from "@/components/home/home-dashboard";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { useOrderSettings, useSettings, useStatus, useSystemHealth } from "@/lib/queries";
import { orderTypesLine } from "@/lib/order-types";
import { HealthPanel } from "@/components/home/health-panel";

export const Route = createFileRoute("/_authed/")({
  component: HomePage,
});

function HomePage() {
  const status = useStatus();
  const settings = useSettings();
  // F6 — session, price feed per symbol, margin-cache freshness.
  const health = useSystemHealth();
  // The equity order types in force (the trader's fallback lever: Settings → Share order types).
  const orders = useOrderSettings();

  if (status.isError) {
    return <ScreenError error={status.error} onRetry={() => status.refetch()} />;
  }
  if (!status.data) {
    return <ScreenSkeleton rows={4} />;
  }

  return (
    <HomeDashboard
      status={status.data}
      // The global mode lives on settings; default to PAPER (the fail-safe) until
      // settings resolve so we never flash a misleading "LIVE" banner.
      globalPaperMode={settings.data?.globalPaperMode ?? true}
      orderTypes={
        orders.data ? { line: orderTypesLine(orders.data)!, fallback: orders.data.effective.orderPolicy === "market_slm" } : null
      }
    >
      <HealthPanel health={health.data} error={health.isError} />
    </HomeDashboard>
  );
}
