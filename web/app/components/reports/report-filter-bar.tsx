// Filter controls for the Reports screen. Presentational + controlled: it takes
// the current filters and emits a merged update on every change. Honours the
// core's parsed filters (from / to / mode / symbol / strategyId / side; MCX M8: exchange).

import type { ReportFilters } from "@/server/core-data";
import { FieldGroup, Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { REPORT_EXCHANGE_OPTIONS } from "@/lib/report-exchange";
import { symbolDisplay } from "@/lib/mcx";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const ALL = "__all__";

export function ReportFilterBar({
  value,
  symbols,
  onChange,
}: {
  value: ReportFilters;
  symbols: string[];
  onChange: (next: ReportFilters) => void;
}) {
  /** Merge a partial change onto the current filters, dropping cleared keys. */
  function patch(next: Partial<ReportFilters>) {
    const merged: ReportFilters = { ...value, ...next };
    // Drop empty-string / undefined keys so they aren't sent as blank params.
    (Object.keys(merged) as (keyof ReportFilters)[]).forEach((k) => {
      if (!merged[k]) delete merged[k];
    });
    onChange(merged);
  }

  return (
    <FieldGroup className="gap-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field>
          <FieldLabel htmlFor="report-from">From</FieldLabel>
          <Input
            id="report-from"
            type="date"
            value={value.from ?? ""}
            onChange={(e) => patch({ from: e.target.value })}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor="report-to">To</FieldLabel>
          <Input
            id="report-to"
            type="date"
            value={value.to ?? ""}
            onChange={(e) => patch({ to: e.target.value })}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor="report-symbol">Symbol</FieldLabel>
          <Select
            value={value.symbol ?? ALL}
            onValueChange={(v) => patch({ symbol: v === ALL ? undefined : v })}
          >
            <SelectTrigger id="report-symbol" className="w-full">
              <SelectValue placeholder="All symbols" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value={ALL}>All symbols</SelectItem>
                {symbols.map((s) => (
                  <SelectItem key={s} value={s}>
                    {symbolDisplay(s).label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>

        <Field>
          <FieldLabel>Market</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            value={value.exchange ?? ALL}
            onValueChange={(v) =>
              patch({ exchange: REPORT_EXCHANGE_OPTIONS.some((o) => o.value === v) ? (v as ReportFilters["exchange"]) : undefined })
            }
            aria-label="Filter by market"
            className="flex-wrap"
          >
            <ToggleGroupItem value={ALL} aria-label="All markets">
              All
            </ToggleGroupItem>
            {REPORT_EXCHANGE_OPTIONS.map((o) => (
              <ToggleGroupItem key={o.value} value={o.value}>
                {o.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>

        <Field>
          <FieldLabel htmlFor="report-strategy">Strategy</FieldLabel>
          <Input
            id="report-strategy"
            placeholder="Any strategy"
            value={value.strategyId ?? ""}
            onChange={(e) => patch({ strategyId: e.target.value })}
          />
        </Field>

        <Field>
          <FieldLabel>Mode</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            value={value.mode ?? ALL}
            onValueChange={(v) =>
              patch({ mode: v === "paper" || v === "live" ? v : undefined })
            }
            aria-label="Filter by lane"
          >
            <ToggleGroupItem value={ALL} aria-label="All lanes">
              All
            </ToggleGroupItem>
            <ToggleGroupItem value="paper">Paper</ToggleGroupItem>
            <ToggleGroupItem value="live">Live</ToggleGroupItem>
          </ToggleGroup>
        </Field>

        <Field>
          <FieldLabel>Side</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            value={value.side ?? ALL}
            onValueChange={(v) =>
              patch({ side: v === "LONG" || v === "SHORT" ? v : undefined })
            }
            aria-label="Filter by side"
          >
            <ToggleGroupItem value={ALL} aria-label="All sides">
              All
            </ToggleGroupItem>
            <ToggleGroupItem value="LONG">Long</ToggleGroupItem>
            <ToggleGroupItem value="SHORT">Short</ToggleGroupItem>
          </ToggleGroup>
        </Field>
      </div>
    </FieldGroup>
  );
}
