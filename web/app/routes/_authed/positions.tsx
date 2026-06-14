import { createFileRoute } from "@tanstack/react-router";
import { Briefcase } from "lucide-react";
import { PagePlaceholder } from "@/components/page-placeholder";

export const Route = createFileRoute("/_authed/positions")({
  component: PositionsPage,
});

function PositionsPage() {
  return (
    <PagePlaceholder
      icon={Briefcase}
      title="Positions"
      description="Open and closed trades with entry, exit, exit reason, P&L, strategy, and mode — plus the live activity log including skipped signals."
    />
  );
}
