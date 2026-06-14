import { createFileRoute } from "@tanstack/react-router";
import { BarChart3 } from "lucide-react";
import { PagePlaceholder } from "@/components/page-placeholder";

export const Route = createFileRoute("/_authed/reports")({
  component: ReportsPage,
});

function ReportsPage() {
  return (
    <PagePlaceholder
      icon={BarChart3}
      title="Reports"
      description="Strategy and system reports with the equity curve, P&L by group, win-rate, and drawdown charts, plus CSV export."
    />
  );
}
