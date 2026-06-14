import { createFileRoute } from "@tanstack/react-router";
import { LayoutDashboard } from "lucide-react";
import { PagePlaceholder } from "@/components/page-placeholder";

export const Route = createFileRoute("/_authed/")({
  component: HomePage,
});

function HomePage() {
  return (
    <PagePlaceholder
      icon={LayoutDashboard}
      title="Home"
      description="Today's P&L, deployed capital, open positions, mode banner, and the kill-switch state will live here — fed live from the trading core."
    />
  );
}
