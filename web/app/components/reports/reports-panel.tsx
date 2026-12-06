// Reports (strategy, system, futures) with filters and CSV export. Rendered as the Reports tab on Trades.

import { useState } from "react";
import { AlertCircle } from "lucide-react";
import type { ReportFilters } from "@/server/core-data";
import { getReportCsv } from "@/server/core-fns";
import {
  useFuturesReport,
  useStrategyReport,
  useSystemReport,
  useSymbols,
} from "@/lib/queries";
import { FuturesReport } from "@/components/reports/futures-report";
import { downloadCsv, reportCsvName } from "@/lib/csv-download";
import { ReportFilterBar } from "@/components/reports/report-filter-bar";
import { StrategyTable } from "@/components/reports/strategy-table";
import { SystemReport } from "@/components/reports/system-report";
import { SideSplit } from "@/components/reports/side-split";
import {
  EquityCurveChart,
  PnlByGroupChart,
  WinRateChart,
  DrawdownChart,
} from "@/components/reports/report-charts";
import { ScreenError, TableSkeleton } from "@/components/screen-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** Trades → Reports (Simple-UX: the old Reports page, now a tab on Trades). */
export function ReportsPanel() {
  // Empty by default → the core applies its own default range (last 7 days).
  const [filters, setFilters] = useState<ReportFilters>({});
  const [csvError, setCsvError] = useState<string | null>(null);

  const symbols = useSymbols();
  const strategy = useStrategyReport(filters);
  const system = useSystemReport(filters);

  async function handleDownload(kind: "system" | "strategy") {
    setCsvError(null);
    try {
      const csv = await getReportCsv({ data: { kind, filters } });
      downloadCsv(csv, reportCsvName(kind, filters));
    } catch {
      setCsvError("Could not export the CSV. Please try again.");
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Filters</CardTitle>
        </CardHeader>
        <CardContent>
          <ReportFilterBar
            value={filters}
            symbols={(symbols.data ?? []).map((s) => s.symbol)}
            onChange={setFilters}
          />
        </CardContent>
      </Card>

      {csvError ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Export failed</AlertTitle>
          <AlertDescription>{csvError}</AlertDescription>
        </Alert>
      ) : null}

      <Tabs defaultValue="strategy" className="gap-6">
        <TabsList>
          <TabsTrigger value="strategy">Strategy</TabsTrigger>
          <TabsTrigger value="system">System</TabsTrigger>
          <TabsTrigger value="futures">Futures</TabsTrigger>
        </TabsList>

        <TabsContent value="strategy" className="flex flex-col gap-6">
          {strategy.isError ? (
            <ScreenError error={strategy.error} onRetry={() => strategy.refetch()} />
          ) : strategy.data ? (
            <>
              <SideSplit bySide={strategy.data.bySide} />
              <StrategyTable
                rows={strategy.data.rows}
                onDownloadCsv={() => handleDownload("strategy")}
              />
              <div className="grid gap-6 lg:grid-cols-2">
                <EquityCurveChart rows={strategy.data.rows} />
                <PnlByGroupChart rows={strategy.data.rows} />
                <WinRateChart rows={strategy.data.rows} />
                <DrawdownChart rows={strategy.data.rows} />
              </div>
            </>
          ) : (
            <TableSkeleton rows={5} />
          )}
        </TabsContent>

        <TabsContent value="system">
          {system.isError ? (
            <ScreenError error={system.error} onRetry={() => system.refetch()} />
          ) : system.data ? (
            <SystemReport report={system.data} onDownloadCsv={() => handleDownload("system")} />
          ) : (
            <TableSkeleton rows={5} />
          )}
        </TabsContent>
        <TabsContent value="futures">
          <FuturesTab filters={filters} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** Mounted only when the Futures tab is open, so the query runs only then. */
function FuturesTab({ filters }: { filters: ReportFilters }) {
  const futures = useFuturesReport(filters);
  if (futures.isError) return <ScreenError error={futures.error} onRetry={() => futures.refetch()} />;
  if (!futures.data) return <TableSkeleton rows={4} />;
  return <FuturesReport report={futures.data} />;
}
