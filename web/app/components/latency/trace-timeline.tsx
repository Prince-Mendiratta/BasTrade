// One alert's timeline: every stage the core recorded, in order, with its offset
// from the alert's arrival, its own duration, and a simple waterfall bar. Below:
// the position the alert opened and the audit rows that share its trace id.

import { ArrowRight, CornerDownLeft } from "lucide-react";
import type { CoreTraceTimeline, JsonValue, PositionSide } from "@/server/core-data";
import { SideBadge } from "@/components/side-badge";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { formatInr, formatPnl, formatTs, pnlTone } from "@/lib/format";
import {
  formatOffsetUs,
  formatUs,
  reasonLabel,
  stageLabel,
  waterfall,
  type WaterfallRow,
} from "@/lib/latency";

const pctStyle = (n: number) => `${Number(n.toFixed(2))}%`;

/** A plain-words note for measured stages whose duration began before this point (L2). */
function stageNote(r: WaterfallRow): string | null {
  if (r.durUs === null) return null;
  if (r.stage === "tv.delivery") {
    return `Alert fired on TradingView ${formatUs(r.durUs)} before it reached the server.`;
  }
  if (r.stage === "ltp.tick_age") return `Price was ${formatUs(r.durUs)} old.`;
  if (r.clippedStart) return `Measured over ${formatUs(r.durUs)}, starting before this alert's first event.`;
  return null;
}

function attrText(v: JsonValue): string {
  if (v === null) return "null";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function Attrs({ attrs }: { attrs: Record<string, JsonValue> }) {
  const entries = Object.entries(attrs);
  if (entries.length === 0) return null;
  return (
    <dl className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
      {entries.map(([k, v]) => (
        <div key={k} className="flex min-w-0 gap-1">
          <dt>{k}</dt>
          <dd className="break-all text-foreground">{attrText(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

function num(v: JsonValue | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function str(v: JsonValue | undefined): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function PositionSummary({ position }: { position: Record<string, JsonValue> }) {
  const side: PositionSide = position.side === "SHORT" ? "SHORT" : "LONG";
  const pnl = num(position.pnl);
  const tone = pnlTone(pnl);
  const rows: Array<[string, React.ReactNode]> = [
    ["Side", <SideBadge key="side" side={side} />],
    ["Qty", num(position.qty) ?? "—"],
    ["Entry", formatInr(num(position.entry_price))],
    ["Stop-loss", formatInr(num(position.sl_price))],
    ["Target", formatInr(num(position.target_price))],
    ["Status", str(position.status) ?? "—"],
    ["Lane", str(position.mode) ?? "—"],
    ["Exit", str(position.exit_reason) ?? "—"],
    [
      "P&L",
      <span
        key="pnl"
        className={cn("font-medium", tone === "profit" && "text-profit", tone === "loss" && "text-loss")}
      >
        {formatPnl(pnl)}
      </span>,
    ],
  ];
  return (
    <section aria-label="Position" className="rounded-2xl border bg-card p-4">
      <h3 className="mb-3 text-sm font-semibold">
        Position {str(position.symbol) ? `· ${str(position.symbol)}` : ""}
      </h3>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
        {rows.map(([k, v]) => (
          <div key={k} className="flex flex-col gap-0.5">
            <dt className="text-xs text-muted-foreground">{k}</dt>
            <dd className="tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function TraceTimeline({ trace }: { trace: CoreTraceTimeline }) {
  const rows = waterfall(trace.events);
  const byIndex = trace.events;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <span>
          <span className="text-muted-foreground">Received </span>
          <span className="tabular-nums">{formatTs(trace.startedAt)}</span>
        </span>
        <span>
          <span className="text-muted-foreground">First → last event </span>
          <span className="font-medium tabular-nums">{formatUs(trace.totalUs)}</span>
        </span>
        <span className="text-muted-foreground">{trace.events.length} stages</span>
      </div>

      <ol aria-label="Timeline" className="flex flex-col divide-y rounded-2xl border bg-card">
        {rows.map((r, i) => {
          const e = byIndex[i]!;
          return (
            <li key={`${r.seq}-${i}`} className="flex flex-col gap-1.5 px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <div className="min-w-0">
                  <span className="text-sm font-medium">{stageLabel(r.stage)}</span>{" "}
                  <span className="font-mono text-[11px] text-muted-foreground">{r.stage}</span>
                </div>
                <div className="flex shrink-0 items-baseline gap-3 text-xs tabular-nums">
                  <span className="text-muted-foreground">{formatOffsetUs(r.sinceStartUs)}</span>
                  {r.durUs !== null ? (
                    <span className="font-medium" title="This stage's own duration">
                      {formatUs(r.durUs)}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="relative h-2 rounded-full bg-muted" aria-hidden="true">
                <div
                  data-testid="waterfall-bar"
                  className={cn(
                    "absolute inset-y-0 min-w-[3px] rounded-full bg-chart-2",
                    r.widthPct === 0 && "bg-foreground/60",
                    r.later && "bg-chart-3",
                  )}
                  style={{
                    left: pctStyle(r.later ? 100 : r.leftPct),
                    width: pctStyle(r.widthPct),
                    transform: r.widthPct === 0 ? "translateX(-50%)" : undefined,
                  }}
                />
              </div>
              {stageNote(r) ? (
                <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <CornerDownLeft className="size-3" aria-hidden="true" />
                  {stageNote(r)}
                </p>
              ) : null}
              {r.later ? (
                <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <ArrowRight className="size-3" aria-hidden="true" />
                  Later — off the scale of the chart above.
                </p>
              ) : null}
              {e.attrs ? <Attrs attrs={e.attrs} /> : null}
            </li>
          );
        })}
      </ol>

      {trace.position ? <PositionSummary position={trace.position} /> : null}

      {trace.audit.length > 0 ? (
        <section aria-label="Audit log" className="rounded-2xl border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">Audit log</h3>
          <ul className="flex flex-col gap-1.5 text-sm">
            {trace.audit.map((a, i) => (
              <li key={String(a.id ?? i)} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-muted-foreground">{str(a.type) ?? "event"}</span>
                {str(a.decision) ? <Badge variant="secondary">{str(a.decision)}</Badge> : null}
                {str(a.reason) ? (
                  <span className="text-muted-foreground">{reasonLabel(str(a.reason))}</span>
                ) : null}
                {str(a.ts) ? (
                  <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                    {formatTs(str(a.ts))}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
