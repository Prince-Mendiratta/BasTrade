import { createFileRoute } from "@tanstack/react-router";
import { Wrench } from "lucide-react";
import { PagePlaceholder } from "@/components/page-placeholder";

export const Route = createFileRoute("/_authed/setup")({
  component: SetupPage,
});

function SetupPage() {
  return (
    <PagePlaceholder
      icon={Wrench}
      title="Setup"
      description="Generate the SmartAPI session, confirm today's capital, and copy the TradingView webhook URL and alert payload."
    />
  );
}
