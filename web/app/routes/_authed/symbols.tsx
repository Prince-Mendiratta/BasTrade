import { createFileRoute } from "@tanstack/react-router";
import { ListChecks } from "lucide-react";
import { PagePlaceholder } from "@/components/page-placeholder";

export const Route = createFileRoute("/_authed/symbols")({
  component: SymbolsPage,
});

function SymbolsPage() {
  return (
    <PagePlaceholder
      icon={ListChecks}
      title="Symbols"
      description="The tradable symbol universe — per-symbol quantity, SL%, target%, price-band guard, mode, and promote-to-live controls."
    />
  );
}
