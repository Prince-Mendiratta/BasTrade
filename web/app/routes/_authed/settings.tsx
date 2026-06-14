import { createFileRoute } from "@tanstack/react-router";
import { SettingsView } from "@/components/settings/settings-view";
import { ScreenError, ScreenSkeleton } from "@/components/screen-state";
import { useSettings } from "@/lib/queries";

export const Route = createFileRoute("/_authed/settings")({
  component: SettingsPage,
});

function SettingsPage() {
  const settings = useSettings();

  if (settings.isError) {
    return <ScreenError error={settings.error} onRetry={() => settings.refetch()} />;
  }

  return (
    <div className="mx-auto max-w-6xl">
      {settings.data ? <SettingsView settings={settings.data} /> : <ScreenSkeleton rows={4} />}
    </div>
  );
}
