// The four Reports charts, drawn from the strategy report rows via the pure
// transforms in @/lib/report-charts. Each is presentational (takes rows) so it
// renders synchronously in tests and on the server.
//
// Accessibility: every chart is wrapped in a role="img" figure with an aria-label
// summarising its insight (screen readers get the gist without the SVG), and the
// strategy table on the same screen is the data-table alternative. recharts'
// accessibilityLayer adds keyboard navigation over the series.
//
// Theming: colours come from the --color-chart-* tokens (defined per theme in
// app.css), passed through the shadcn ChartConfig, so light/dark are handled by
// the CSS variables — no manual dark: overrides.

import { LineChart as LineChartIcon, Info } from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts";
import type { CoreStrategyRow } from "@/server/core-data";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  pnlByGroupSeries,
  winRateSeries,
  drawdownSeries,
  equityCurveSeries,
  spansBothLanes,
  BLEND_CAVEAT,
} from "@/lib/report-charts";
import { formatInr, compactInr } from "@/lib/format";

/** Shared card shell with title, accessible figure role, and an empty state. */
function ChartCard({
  title,
  description,
  ariaLabel,
  hasData,
  caveat,
  children,
}: {
  title: string;
  description: string;
  ariaLabel: string;
  hasData: boolean;
  /** Optional grey caveat note rendered under the chart (e.g. blended lanes). */
  caveat?: string;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        {hasData ? (
          <div role="img" aria-label={ariaLabel}>
            {children}
          </div>
        ) : (
          <Empty className="border-0 py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <LineChartIcon className="size-5" />
              </EmptyMedia>
              <EmptyTitle>No data for this range</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
        {hasData && caveat ? (
          <p className="mt-3 flex items-start gap-1.5 text-xs text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{caveat}</span>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

const PNL_CONFIG = {
  value: { label: "Net P&L", color: "var(--color-chart-1)" },
} satisfies ChartConfig;

const WINRATE_CONFIG = {
  value: { label: "Win-rate %", color: "var(--color-chart-2)" },
} satisfies ChartConfig;

const DRAWDOWN_CONFIG = {
  value: { label: "Max drawdown", color: "var(--color-chart-5)" },
} satisfies ChartConfig;

const EQUITY_CONFIG = {
  equity: { label: "Equity", color: "var(--color-chart-1)" },
} satisfies ChartConfig;

export function EquityCurveChart({ rows }: { rows: CoreStrategyRow[] }) {
  const data = equityCurveSeries(rows);
  const last = data.at(-1)?.equity ?? 0;
  return (
    <ChartCard
      title="Cumulative P&L by group"
      description="Running net P&L across groups — not time-ordered"
      ariaLabel={`Cumulative P&L by group (not time-ordered). Ends at ${formatInr(last)} across ${data.length} groups.`}
      hasData={data.length > 0}
      caveat={spansBothLanes(rows) ? BLEND_CAVEAT : undefined}
    >
      <ChartContainer config={EQUITY_CONFIG} className="aspect-[16/7] w-full">
        <AreaChart accessibilityLayer data={data} margin={{ left: 4, right: 12, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} hide={data.length > 8} />
          <YAxis tickLine={false} axisLine={false} width={56} tickFormatter={compactInr} />
          <ReferenceLine y={0} stroke="var(--color-border)" />
          <ChartTooltip
            content={<ChartTooltipContent formatter={(v) => formatInr(Number(v))} />}
          />
          <Area
            dataKey="equity"
            type="monotone"
            stroke="var(--color-equity)"
            fill="var(--color-equity)"
            fillOpacity={0.15}
            strokeWidth={2}
          />
        </AreaChart>
      </ChartContainer>
    </ChartCard>
  );
}

export function PnlByGroupChart({ rows }: { rows: CoreStrategyRow[] }) {
  const data = pnlByGroupSeries(rows);
  return (
    <ChartCard
      title="P&L by group"
      description="Net P&L per symbol · strategy · mode"
      ariaLabel={`Net P&L by group across ${data.length} groups.`}
      hasData={data.length > 0}
    >
      <ChartContainer config={PNL_CONFIG} className="aspect-[16/7] w-full">
        <BarChart accessibilityLayer data={data} margin={{ left: 4, right: 12, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="short" tickLine={false} axisLine={false} tickMargin={8} hide={data.length > 8} />
          <YAxis tickLine={false} axisLine={false} width={56} tickFormatter={compactInr} />
          <ReferenceLine y={0} stroke="var(--color-border)" />
          <ChartTooltip
            content={
              <ChartTooltipContent
                labelKey="label"
                formatter={(v) => formatInr(Number(v))}
              />
            }
          />
          <Bar dataKey="value" radius={4}>
            {data.map((d, i) => (
              <Cell
                key={i}
                fill={d.tone === "loss" ? "var(--color-loss)" : "var(--color-profit)"}
              />
            ))}
          </Bar>
        </BarChart>
      </ChartContainer>
    </ChartCard>
  );
}

export function WinRateChart({ rows }: { rows: CoreStrategyRow[] }) {
  const data = winRateSeries(rows);
  return (
    <ChartCard
      title="Win-rate"
      description="Winning trades as a percentage, per group"
      ariaLabel={`Win-rate percentage across ${data.length} groups.`}
      hasData={data.length > 0}
    >
      <ChartContainer config={WINRATE_CONFIG} className="aspect-[16/7] w-full">
        <BarChart accessibilityLayer data={data} margin={{ left: 4, right: 12, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="short" tickLine={false} axisLine={false} tickMargin={8} hide={data.length > 8} />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={40}
            domain={[0, 100]}
            tickFormatter={(v) => `${v}%`}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent labelKey="label" formatter={(v) => `${v}%`} />
            }
          />
          <Bar dataKey="value" fill="var(--color-value)" radius={4} />
        </BarChart>
      </ChartContainer>
    </ChartCard>
  );
}

export function DrawdownChart({ rows }: { rows: CoreStrategyRow[] }) {
  const data = drawdownSeries(rows);
  return (
    <ChartCard
      title="Max drawdown"
      description="Largest peak-to-trough decline per group (₹)"
      ariaLabel={`Maximum drawdown in rupees across ${data.length} groups.`}
      hasData={data.length > 0}
    >
      <ChartContainer config={DRAWDOWN_CONFIG} className="aspect-[16/7] w-full">
        <BarChart accessibilityLayer data={data} margin={{ left: 4, right: 12, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="short" tickLine={false} axisLine={false} tickMargin={8} hide={data.length > 8} />
          <YAxis tickLine={false} axisLine={false} width={56} tickFormatter={compactInr} />
          <ChartTooltip
            content={
              <ChartTooltipContent
                labelKey="label"
                formatter={(v) => formatInr(Number(v))}
              />
            }
          />
          <Bar dataKey="value" fill="var(--color-value)" radius={4} />
        </BarChart>
      </ChartContainer>
    </ChartCard>
  );
}
