import { createFileRoute } from "@tanstack/react-router";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import { ScreenError, TableSkeleton } from "@/components/screen-state";
import { useSymbols } from "@/lib/queries";

export const Route = createFileRoute("/_authed/symbols")({
  component: SymbolsPage,
});

function SymbolsPage() {
  const symbols = useSymbols();

  if (symbols.isError) {
    return <ScreenError error={symbols.error} onRetry={() => symbols.refetch()} />;
  }

  return (
    <div className="mx-auto max-w-6xl">
      {symbols.data ? <SymbolsTable symbols={symbols.data} /> : <TableSkeleton rows={5} />}
    </div>
  );
}
