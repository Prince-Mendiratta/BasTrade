// Simple-UX — the Today page (presentational; the route fetches and wires the actions).
//
// One glance: a big status line ("Ready: paper trading NIFTY1!" or "Not ready: <the one thing>") with
// the button that fixes it, and ONE primary button, "Start the day" (the Angel login + today's live
// capital from the saved values; paper confirms itself). Below: a compact health strip, today's P&L,
// the open positions and the latest alerts in plain words. The full health details fold away.

import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { CircleCheck, CircleAlert, OctagonX, Play, ShieldCheck } from "lucide-react";
import type { CoreActivePosition, CoreInboxRow, CoreStatus, CoreSystemHealth } from "@/server/core-data";
import type { Readiness, StartDayPlan } from "@/lib/today";
import { alertOutcome, sessionReady } from "@/lib/today";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { SideBadge } from "@/components/side-badge";
import { ProtectionBadge } from "@/components/positions/protection-badge";
import { symbolDisplay } from "@/lib/mcx";
import { cn } from "@/lib/utils";
import { formatInr, formatNumber, formatPnl, pnlTone } from "@/lib/format";

export interface TodayViewProps {
  readiness: Readiness;
  plan: StartDayPlan;
  status: CoreStatus;
  /** Global paper mode (the mode chip). */
  globalPaperMode: boolean;
  startDay: { pending: boolean; error: string | null; message: string | null; onStart: () => void };
  arm: { pending: boolean; onArm: () => void };
  health: CoreSystemHealth | undefined;
  positions: CoreActivePosition[] | undefined;
  alerts: CoreInboxRow[] | undefined;
  /** The share order types in force; shown only when the MARKET fallback is on (null = not known). */
  orderTypes?: { line: string; fallback: boolean } | null;
  /** Extra sections at the end (MCX card, health details). */
  children?: ReactNode;
}

const TONE_TEXT = { profit: "text-profit", loss: "text-loss", flat: "text-foreground" } as const;

export function TodayView(p: TodayViewProps) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <StatusPanel {...p} />
      <HealthStrip status={p.status} health={p.health} globalPaperMode={p.globalPaperMode} />
      <MoneyStrip status={p.status} />
      <div className="grid gap-6 lg:grid-cols-2">
        <OpenPositions positions={p.positions} />
        <LatestAlerts alerts={p.alerts} />
      </div>
      {p.children}
    </div>
  );
}

function StatusPanel({ readiness: r, plan, startDay, arm, orderTypes }: TodayViewProps) {
  const fix = r.action && r.action.kind !== "start-day" ? r.action : null;
  return (
    <section
      aria-label="Today"
      className={cn(
        "flex flex-col gap-4 rounded-2xl border p-5 sm:p-6",
        r.ready ? "border-profit/30 bg-profit/10" : "border-warning/50 bg-warning/10",
      )}
    >
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          {r.ready ? (
            <CircleCheck className="mt-1 size-6 shrink-0 text-profit" aria-hidden="true" />
          ) : (
            <CircleAlert className="mt-1 size-6 shrink-0 text-warning-foreground dark:text-warning" aria-hidden="true" />
          )}
          <div className="flex min-w-0 flex-col gap-1">
            <p role="status" data-testid="today-status" className="text-xl font-semibold tracking-tight text-balance sm:text-2xl">
              {r.headline}
            </p>
            <p className="text-sm text-muted-foreground">{r.detail}</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {fix?.kind === "arm" ? (
            <Button variant="outline" onClick={arm.onArm} disabled={arm.pending}>
              {arm.pending ? <Spinner data-icon="inline-start" /> : <ShieldCheck data-icon="inline-start" />}
              {fix.label}
            </Button>
          ) : fix?.kind === "link" ? (
            <Button variant="outline" asChild>
              <Link to={fix.to} hash={fix.hash}>
                {fix.label}
              </Link>
            </Button>
          ) : null}
          <Button size="lg" onClick={startDay.onStart} disabled={startDay.pending || plan.done}>
            {startDay.pending ? <Spinner data-icon="inline-start" /> : plan.done ? <CircleCheck data-icon="inline-start" /> : <Play data-icon="inline-start" />}
            {plan.done ? "Day started" : "Start the day"}
          </Button>
        </div>
      </div>
      {!plan.done ? (
        <p className="text-xs text-muted-foreground">
          Start the day {plan.session ? "logs in to Angel One" : ""}
          {plan.session && plan.capital ? " and " : ""}
          {plan.capital ? `confirms today's live capital: ${formatInr(plan.capital.amount)}` : ""}
          {plan.capital?.futMarginBudget !== undefined ? `, futures margin budget ${formatInr(plan.capital.futMarginBudget)}` : ""}
          {!plan.session && !plan.capital ? "has nothing left to do" : ""}. Paper capital is confirmed automatically.
        </p>
      ) : null}
      {plan.blocked ? <p className="text-sm font-medium">{plan.blocked}</p> : null}
      {orderTypes?.fallback ? (
        <p data-testid="order-types" className="text-sm font-medium text-loss">
          {orderTypes.line}. Switch back in Settings → Advanced → Share order types.
        </p>
      ) : null}
      {startDay.message ? <p className="text-sm font-medium text-profit">{startDay.message}</p> : null}
      {startDay.error ? (
        <Alert variant="destructive">
          <OctagonX />
          <AlertTitle>Could not start the day</AlertTitle>
          <AlertDescription>{startDay.error}</AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}

type ChipTone = "ok" | "warn" | "bad" | "muted";

function Chip({ label, value, tone, testId }: { label: string; value: string; tone: ChipTone; testId?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-card px-4 py-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        data-testid={testId}
        className={cn(
          "flex items-center gap-2 text-sm font-semibold",
          tone === "ok" && "text-profit",
          tone === "warn" && "text-warning-foreground dark:text-warning",
          tone === "bad" && "text-loss",
          tone === "muted" && "text-muted-foreground",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-2 rounded-full",
            tone === "ok" && "bg-profit",
            tone === "warn" && "bg-warning",
            tone === "bad" && "bg-loss",
            tone === "muted" && "bg-muted-foreground/50",
          )}
        />
        {value}
      </span>
    </div>
  );
}

/** Feed state in a word: every enabled symbol priced and fresh = OK. */
function feedChip(health: CoreSystemHealth | undefined): { value: string; tone: ChipTone } {
  const feeds = health?.feeds;
  if (!feeds) return { value: "Unknown", tone: "muted" };
  const rows = Object.values(feeds.bySymbol);
  if (feeds.ltpState !== "open" && feeds.ltpState !== "poller") return { value: "Not connected", tone: "bad" };
  if (rows.length === 0) return { value: "Connected", tone: "ok" };
  const stale = rows.filter((r) => r.label === null || r.stale).length;
  const waiting = rows.filter((r) => r.label !== null && !r.stale && r.tickAgeMs === null).length;
  if (stale > 0) return { value: `${stale} stale`, tone: "warn" };
  if (waiting === rows.length) return { value: "Waiting for prices", tone: "muted" };
  return { value: "OK", tone: "ok" };
}

function HealthStrip({ status, health, globalPaperMode }: { status: CoreStatus; health: CoreSystemHealth | undefined; globalPaperMode: boolean }) {
  const feed = feedChip(health);
  return (
    <section aria-label="Health" className="grid grid-cols-2 gap-3 md:grid-cols-5">
      <Chip label="Angel login" value={sessionReady(status) ? "Logged in today" : "Not logged in today"} tone={sessionReady(status) ? "ok" : "bad"} testId="chip-session" />
      <Chip label="Prices" value={feed.value} tone={feed.tone} testId="chip-feed" />
      <Chip label="Trading" value={status.killSwitch ? "On" : "Paused"} tone={status.killSwitch ? "ok" : "bad"} testId="chip-kill" />
      <Chip label="Mode" value={globalPaperMode ? "Paper" : "Live"} tone={globalPaperMode ? "ok" : "warn"} testId="chip-mode" />
      <Chip label={`Market · ${status.nowIst} IST`} value={status.marketOpen ? "Open" : "Closed"} tone={status.marketOpen ? "ok" : "muted"} testId="chip-market" />
    </section>
  );
}

function Stat({ label, value, tone, hint, testId }: { label: string; value: string; tone?: string; hint?: string; testId?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-border/60 bg-card px-4 py-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span data-testid={testId} className={cn("text-2xl font-semibold tabular-nums", tone)}>
        {value}
      </span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/** "1 trade" / "3 trades". */
function trades(n: number): string {
  return n === 1 ? "1 trade" : `${formatNumber(n)} trades`;
}

function MoneyStrip({ status }: { status: CoreStatus }) {
  const paperTone = TONE_TEXT[pnlTone(status.paperRealizedPnl)];
  const liveTone = TONE_TEXT[pnlTone(status.realizedPnl)];
  return (
    <section aria-label="Today's money" className="grid gap-3 sm:grid-cols-3">
      <Stat
        label="Paper P&L today"
        value={formatPnl(status.paperRealizedPnl)}
        tone={paperTone}
        hint={status.paperTradesCount !== null ? `${trades(status.paperTradesCount)} · capital ${formatInr(status.paperTotalCapital)}` : `Capital ${formatInr(status.paperTotalCapital)}`}
        testId="pnl-paper"
      />
      <Stat
        label="Live P&L today"
        value={formatPnl(status.realizedPnl)}
        tone={liveTone}
        hint={`${trades(status.tradesCount)} · capital ${formatInr(status.totalCapital)}`}
        testId="pnl-live"
      />
      <Stat
        label="Open positions"
        value={formatNumber(status.openPositions)}
        hint={
          status.deployedCapitalUnknown
            ? "Live capital in use: Unknown (an MCX position has no ₹ value per point). New live entries are refused. Tell Prince."
            : `Live capital in use: ${formatInr(status.deployedCapital)}`
        }
        tone={status.deployedCapitalUnknown ? "text-loss" : undefined}
        testId="open-positions"
      />
    </section>
  );
}

function OpenPositions({ positions }: { positions: CoreActivePosition[] | undefined }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Open positions</CardTitle>
        <CardAction>
          <Button variant="link" size="sm" asChild className="h-auto p-0">
            <Link to="/trades">See all trades</Link>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        {!positions ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : positions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No open positions. New trades appear here as alerts are traded.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60" aria-label="Open positions">
            {positions.map((p) => (
              <li key={p.id ?? `${p.symbol}-${p.openedAt}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="font-medium">{symbolDisplay(p.symbol).label}</span>
                  <SideBadge side={p.side} />
                  {p.mode ? (
                    <Badge variant="outline" className="text-[10px] font-medium uppercase">
                      {p.mode}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <span className="text-muted-foreground tabular-nums">
                    {p.lots !== null ? `${formatNumber(p.lots)} lot${p.lots === 1 ? "" : "s"}` : `${formatNumber(p.qty)} qty`} @ {formatInr(p.entryPrice)}
                  </span>
                  <span className={cn("font-semibold tabular-nums", TONE_TEXT[pnlTone(p.pnlRupees)])}>{formatPnl(p.pnlRupees)}</span>
                  {p.protection ? <ProtectionBadge protection={p.protection} openedAt={p.openedAt} /> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function timeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
}

export function OutcomeBadge({ row }: { row: CoreInboxRow }) {
  const o = alertOutcome(row);
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-medium",
        o.tone === "placed" && "border-profit/40 text-profit",
        o.tone === "skipped" && "border-warning/50 text-warning-foreground dark:text-warning",
        o.tone === "failed" && "border-loss/40 text-loss",
        o.tone === "waiting" && "text-muted-foreground",
      )}
    >
      {o.label}
    </Badge>
  );
}

function LatestAlerts({ alerts }: { alerts: CoreInboxRow[] | undefined }) {
  const rows = (alerts ?? []).slice(0, 8);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Latest alerts</CardTitle>
        <CardAction>
          <Button variant="link" size="sm" asChild className="h-auto p-0">
            <Link to="/trades" search={{ tab: "alerts" }}>
              See every alert
            </Link>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        {!alerts ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No alerts yet. Each TradingView alert shows here with what was done with it.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60" aria-label="Latest alerts">
            {rows.map((a) => {
              const o = alertOutcome(a);
              return (
                <li key={a.id} className="flex flex-col gap-0.5 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm">
                      <span className="text-muted-foreground tabular-nums">{timeOf(a.receivedAt)}</span>
                      <span className="font-medium">{symbolDisplay(a.symbol).label}</span>
                      <span className="text-xs font-semibold uppercase">{a.action}</span>
                    </span>
                    <OutcomeBadge row={a} />
                  </div>
                  {o.why ? <span className="text-xs text-muted-foreground">{o.why}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
