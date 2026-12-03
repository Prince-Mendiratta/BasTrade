// Home (operator overview). Presentational only: it takes already-fetched data
// (the route wires useStatus + useSettings), so it renders synchronously and is
// trivially testable. Shows the global PAPER/LIVE mode banner, today's paper +
// live P&L SEPARATELY, deployed capital, open-position count, and the kill-switch
// state. All colour comes from semantic tokens so it reads well in both themes.
//
// MCX M8: deployed capital reads the core's `deployedCapitalUnknown` flag (an open MCX position with no
// ₹ per point: "Unknown", never "—" or ₹0), and an MCX card shows the evening segment — "MCX open until
// 23:55; square-off 23:00; last entry 22:30", the day's notes and today's MCX lockouts.

import {
  Activity,
  CircleDollarSign,
  Factory,
  Layers,
  Lock,
  ShieldCheck,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import type { CoreStatus } from "@/server/core-data";
import { lockoutLabel } from "@/lib/futures";
import { mcxDayNotes, mcxStatusLine } from "@/lib/mcx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { formatInr, formatLatency, formatNumber, formatPnl, pnlTone } from "@/lib/format";

const TONE_TEXT: Record<"profit" | "loss" | "flat", string> = {
  profit: "text-profit",
  loss: "text-loss",
  flat: "text-foreground",
};

/** Large mode callout for the Home screen, driven by settings.globalPaperMode. */
function ModeCallout({ globalPaperMode }: { globalPaperMode: boolean }) {
  const isLive = !globalPaperMode;
  return (
    <div
      role="status"
      aria-label={`Trading mode: ${isLive ? "live" : "paper"}`}
      className={cn(
        "flex flex-col gap-1 rounded-2xl border p-5 sm:flex-row sm:items-center sm:justify-between",
        isLive ? "border-loss/30 bg-loss/10" : "border-profit/30 bg-profit/10",
      )}
    >
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className={cn("size-3 shrink-0 rounded-full", isLive ? "bg-loss" : "bg-profit")}
        />
        <div className="flex flex-col">
          <span
            className={cn(
              "text-lg font-semibold tracking-tight",
              isLive ? "text-loss" : "text-profit",
            )}
          >
            {isLive ? "LIVE mode armed" : "PAPER mode global"}
          </span>
          <span className="text-sm text-muted-foreground">
            {isLive
              ? "Any symbol not flagged paper will trade real money."
              : "No real orders are placed — every order is simulated."}
          </span>
        </div>
      </div>
      <Badge
        variant="outline"
        className={cn(
          "self-start font-semibold sm:self-auto",
          isLive ? "border-loss/40 text-loss" : "border-profit/40 text-profit",
        )}
      >
        {isLive ? "LIVE" : "PAPER"}
      </Badge>
    </div>
  );
}

function PnlCard({
  lane,
  value,
  capital,
  note,
  testId,
}: {
  lane: "Paper" | "Live";
  /** Realised P&L for the lane, or null when the core's status endpoint does not expose it. */
  value: number | null;
  capital: number;
  note?: string;
  testId: string;
}) {
  const tone = pnlTone(value);
  return (
    <Card data-testid={testId}>
      <CardHeader>
        <CardDescription className="flex items-center gap-2">
          <Activity className="size-4 text-muted-foreground" aria-hidden="true" />
          {lane} P&amp;L · today
        </CardDescription>
        <CardTitle className={cn("text-2xl tabular-nums", TONE_TEXT[tone])}>
          {formatPnl(value)}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-xs text-muted-foreground">
          {note ?? (
            <>
              {lane} capital cap:{" "}
              <span className="tabular-nums">{formatInr(capital)}</span>
            </>
          )}
        </p>
      </CardContent>
    </Card>
  );
}

function StatCard({
  label,
  value,
  icon: Icon,
  hint,
  tone,
  testId,
}: {
  label: string;
  value: React.ReactNode;
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  hint?: string;
  tone?: string;
  testId?: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardDescription className="flex items-center gap-2">
          <Icon className="size-4 text-muted-foreground" aria-hidden={true} />
          {label}
        </CardDescription>
        <CardTitle
          data-testid={testId}
          className={cn("text-2xl tabular-nums", tone)}
        >
          {value}
        </CardTitle>
      </CardHeader>
      {hint ? (
        <CardContent>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </CardContent>
      ) : null}
    </Card>
  );
}

export function HomeDashboard({
  status,
  globalPaperMode,
  orderTypes,
  children,
}: {
  status: CoreStatus;
  globalPaperMode: boolean;
  /** The equity order types in force ("Order types: LIMIT + stop-limit"); null / absent = not known. */
  orderTypes?: { line: string; fallback: boolean } | null;
  /** F6 — extra sections at the end (the route adds the System health panel). */
  children?: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <ModeCallout globalPaperMode={globalPaperMode} />

      {status.halted ? (
        <div className="flex items-center gap-2 rounded-xl border border-loss/30 bg-loss/10 px-4 py-3 text-sm font-medium text-loss">
          <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
          Trading halted — today&apos;s max-loss cap was breached.
        </div>
      ) : null}

      {/* Paper / live P&L, shown SEPARATELY. The core's /api/status only exposes the
          LIVE lane's realised P&L; paper-lane realised P&L lives on the Reports
          endpoint, so the paper card shows its capital cap and points to Reports
          rather than inventing a value the status endpoint does not send. */}
      <div className="grid gap-4 sm:grid-cols-2">
        <PnlCard
          lane="Live"
          value={status.realizedPnl}
          capital={status.totalCapital}
          testId="pnl-live"
        />
        <PnlCard
          lane="Paper"
          value={null}
          capital={status.paperTotalCapital}
          note="Paper realised P&L is reported under Reports. Capital cap shown below."
          testId="pnl-paper"
        />
      </div>

      <p className="-mt-2 text-xs text-muted-foreground">
        Paper capital cap:{" "}
        <span className="tabular-nums">{formatInr(status.paperTotalCapital)}</span>
      </p>

      {/* Operational stats. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Deployed capital"
          value={status.deployedCapitalUnknown ? "Unknown" : formatInr(status.deployedCapital)}
          icon={CircleDollarSign}
          hint={
            status.deployedCapitalUnknown
              ? "Live lane: an open MCX position has no ₹ value per point, so new live entries are refused. Tell Prince."
              : "Live lane, today"
          }
          tone={status.deployedCapitalUnknown ? "text-loss" : undefined}
          testId="deployed-capital"
        />
        <StatCard
          label="Open positions"
          value={formatNumber(status.openPositions)}
          icon={Layers}
          hint={`${formatNumber(status.tradesCount)} trades today`}
          testId="open-positions"
        />
        <StatCard
          label="Kill switch"
          value={
            <span className={status.killSwitch ? "text-profit" : "text-loss"}>
              {status.killSwitch ? "ARMED" : "DISARMED"}
            </span>
          }
          icon={status.killSwitch ? ShieldCheck : ShieldAlert}
          hint={status.killSwitch ? "Trading allowed" : "Trading blocked"}
          testId="kill-switch"
        />
        <StatCard
          label="Webhook latency"
          value={
            <span>
              {formatLatency(status.latencyP50)}
              <span className="ml-1 text-sm text-muted-foreground">p50</span>
            </span>
          }
          icon={Activity}
          hint={`p95 ${formatLatency(status.latencyP95)}`}
          testId="latency"
        />
      </div>

      {/* Session / capital / market readiness strip. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Readiness</CardTitle>
          <CardDescription>
            {status.date} · {status.nowIst} IST
          </CardDescription>
          {orderTypes ? (
            <p data-testid="order-types" className={cn("text-sm", orderTypes.fallback ? "font-medium text-loss" : "text-muted-foreground")}>
              {orderTypes.line}
            </p>
          ) : null}
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-3">
          <ReadinessRow
            label="Angel session"
            ok={status.sessionValid}
            okText="Valid"
            badText="Not set"
          />
          <ReadinessRow
            label="Capital confirmed"
            ok={status.capitalConfirmed}
            okText="Yes"
            badText="No"
          />
          <ReadinessRow
            label="NSE market window"
            ok={status.marketOpen}
            okText="Open"
            badText="Closed"
          />
        </CardContent>
      </Card>
      {status.mcx ? <McxSegmentCard status={status} /> : null}
      {children}
    </div>
  );
}

function ReadinessRow({
  label,
  ok,
  okText,
  badText,
}: {
  label: string;
  ok: boolean;
  okText: string;
  badText: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2">
      <span className="text-sm text-muted-foreground">{label}</span>
      <Badge
        variant="outline"
        className={cn(
          "font-medium",
          ok ? "border-profit/40 text-profit" : "border-loss/40 text-loss",
        )}
      >
        {ok ? okText : badText}
      </Badge>
    </div>
  );
}

/** MCX M8 — the evening segment: open until / square-off / last entry, the day's notes, MCX lockouts. */
function McxSegmentCard({ status }: { status: CoreStatus }) {
  const mcx = status.mcx!;
  const line = mcxStatusLine(mcx);
  const notes = mcx.today ? mcxDayNotes(mcx.today) : [];
  const lockouts = (status.stoppedOutToday ?? []).map(lockoutLabel).filter((l) => l.isMcx);
  return (
    <Card role="region" aria-label="MCX">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Factory className="size-4 text-muted-foreground" aria-hidden="true" />
          MCX (commodities)
          <Badge
            variant="outline"
            className={cn("ml-1 font-semibold", mcx.enabled ? "border-profit/40 text-profit" : "text-muted-foreground")}
          >
            {mcx.enabled ? "ON" : "OFF"}
          </Badge>
        </CardTitle>
        <CardDescription>Evening session state. Every MCX trade is intraday: closed the same evening.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div data-testid="mcx-status">
          <p
            className={cn(
              "text-lg font-semibold tracking-tight",
              line.tone === "ok" && "text-profit",
              line.tone === "muted" && "text-muted-foreground",
            )}
          >
            {line.headline}
          </p>
          <p className="text-sm text-muted-foreground">{line.detail}</p>
        </div>
        {notes.length > 0 ? (
          <ul className="list-disc pl-5 text-xs text-muted-foreground">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
        {lockouts.length > 0 ? (
          <section aria-label="MCX locked for today" className="flex flex-col gap-1.5">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Lock className="size-4 text-muted-foreground" aria-hidden="true" />
              Locked after a stop-loss
            </h3>
            <ul className="flex flex-col gap-1 text-sm">
              {lockouts.map((l) => (
                <li key={l.name} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{l.name}</span>
                  <span className="text-xs text-muted-foreground">{l.detail}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </CardContent>
    </Card>
  );
}
