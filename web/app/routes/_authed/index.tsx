import { createFileRoute } from "@tanstack/react-router";
import { HomeDashboard } from "@/components/home/home-dashboard";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { useSettings, useStatus, useSystemHealth } from "@/lib/queries";
import { HealthPanel } from "@/components/home/health-panel";

export const Route = createFileRoute("/_authed/")({
  component: HomePage,
});

function HomePage() {
  const status = useStatus();
  const settings = useSettings();
  // F6 — session, price feed per symbol, margin-cache freshness.
  const health = useSystemHealth();

  if (status.isError) {
    return <ScreenError error={status.error} onRetry={() => status.refetch()} />;
  }
  if (!status.data) {
    return <ScreenSkeleton rows={4} />;
  }

  return (
    <div className="flex flex-col gap-6">
      <HomeDashboard
        status={status.data}
        // The global mode lives on settings; default to PAPER (the fail-safe) until
        // settings resolve so we never flash a misleading "LIVE" banner.
        globalPaperMode={settings.data?.globalPaperMode ?? true}
      />
      <div className="mx-auto w-full max-w-6xl">
        <HealthPanel health={health.data} error={health.isError} />
      </div>
    </div>
  );
}
