// Home → System health (Wave 2 F6): is Angel logged in today (or manual-only / not logged in), is
// each enabled symbol's price arriving (feed health by symbol — a future by its active contract),
// and how fresh Angel's margin figures are. From /api/metrics health.{session, feeds, margins}.

import { Activity, KeyRound, Landmark } from "lucide-react";
import type { CoreSystemHealth } from "@/server/core-data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { formatInr, formatTs } from "@/lib/format";
import { symbolDisplay } from "@/lib/mcx";

type Tone = "ok" | "warn" | "urgent" | "muted";

function Pill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        "w-fit font-medium",
        tone === "ok" && "border-profit/40 text-profit",
        tone === "warn" && "border-transparent bg-warning text-warning-foreground",
        tone === "urgent" && "border-transparent bg-loss text-white",
        tone === "muted" && "text-muted-foreground",
      )}
    >
      {children}
    </Badge>
  );
}

/** The session in the trader's words. */
export function sessionView(s: NonNullable<CoreSystemHealth["session"]>): { label: string; detail: string; tone: Tone } {
  if (s.state === "valid") {
    return s.manualOnly
      ? { label: "Logged in today (manual only)", detail: "Angel rejected the saved login details, so automatic re-login is off for today. Fix them before tomorrow.", tone: "warn" }
      : { label: "Logged in today", detail: s.generatedAt ? `Since ${formatTs(s.generatedAt)}.` : "", tone: "ok" };
  }
  if (s.state === "minting") return { label: "Logging in…", detail: "An Angel login is in progress.", tone: "muted" };
  if (s.manualOnly) {
    return { label: "Manual login needed", detail: "Angel rejected the login details; automatic logins stopped for today. Fix the MPIN / TOTP, then Generate Session on Setup.", tone: "urgent" };
  }
  return {
    label: "Not logged in today",
    detail: s.autoMint ? "No live orders until a session exists. The system retries; or Generate Session on Setup." : "Generate the session on Setup before 09:15.",
    tone: "urgent",
  };
}

/** A socket state in plain words. */
function connText(state: string): string {
  if (state === "open") return "connected";
  if (state === "poller") return "checked every few seconds";
  if (state === "none" || state === "closed") return "not connected";
  return state;
}

function ageText(ms: number | null): string {
  if (ms === null) return "no price yet";
  if (ms < 1_000) return "just now";
  if (ms < 60_000) return `${Math.round(ms / 1_000)} s ago`;
  return `${Math.round(ms / 60_000)} min ago`;
}

export function HealthPanel({ health, error }: { health: CoreSystemHealth | undefined; error?: boolean }) {
  if (error || !health) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">System health</CardTitle>
          <CardDescription>{error ? "Health details are unavailable from the core right now." : "Loading…"}</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const session = health.session ? sessionView(health.session) : null;
  const feeds = health.feeds;
  const symbols = feeds ? Object.entries(feeds.bySymbol).sort(([a], [b]) => a.localeCompare(b)) : [];
  const margins = health.margins;
  return (
    <Card role="region" aria-label="System health">
      <CardHeader>
        <CardTitle className="text-base">System health</CardTitle>
        <CardDescription>Angel login, live prices and margin figures. Refreshes every 15 seconds.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6 lg:grid-cols-3">
        <section aria-label="Angel session" className="flex flex-col gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
            Angel session
          </h3>
          {session ? (
            <>
              <Pill tone={session.tone}>{session.label}</Pill>
              {session.detail ? <p className="text-xs text-muted-foreground">{session.detail}</p> : null}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">Not reported by this core.</p>
          )}
        </section>

        <section aria-label="Live prices" className="flex flex-col gap-2 lg:col-span-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Activity className="size-4 text-muted-foreground" aria-hidden="true" />
            Live prices
            {feeds ? (
              <span className="text-xs font-normal text-muted-foreground">
                prices {connText(feeds.ltpState)} · fills {connText(feeds.orderUpdatesState)}
              </span>
            ) : null}
          </h3>
          {!feeds ? (
            <p className="text-sm text-muted-foreground">Not reported by this core.</p>
          ) : symbols.length === 0 ? (
            <p className="text-sm text-muted-foreground">No enabled symbols.</p>
          ) : (
            <Table aria-label="Price feed by symbol">
              <TableHeader>
                <TableRow>
                  <TableHead>Symbol</TableHead>
                  <TableHead>Feed</TableHead>
                  <TableHead>Last price</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {symbols.map(([sym, h]) => (
                  <TableRow key={sym}>
                    <TableCell className="font-medium">
                      {symbolDisplay(sym).name}
                      {symbolDisplay(sym).exchange ? (
                        <Badge variant="outline" className="ml-2 align-middle text-[10px] font-medium">
                          MCX
                        </Badge>
                      ) : null}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{h.label ?? "—"}</TableCell>
                    <TableCell className="tabular-nums">{ageText(h.tickAgeMs)}</TableCell>
                    <TableCell>
                      {h.label === null ? (
                        <Pill tone="urgent">No contract today</Pill>
                      ) : h.stale ? (
                        <Pill tone="warn">Stale</Pill>
                      ) : h.tickAgeMs === null ? (
                        <Pill tone="muted">Waiting</Pill>
                      ) : (
                        <Pill tone="ok">OK</Pill>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </section>

        <section aria-label="Margin figures" className="flex flex-col gap-2 lg:col-span-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Landmark className="size-4 text-muted-foreground" aria-hidden="true" />
            Futures margin figures
            {margins ? <span className="text-xs font-normal text-muted-foreground">used if under {Math.round(margins.maxAgeS / 60)} min old</span> : null}
          </h3>
          {!margins ? (
            <p className="text-sm text-muted-foreground">Not reported by this core.</p>
          ) : margins.contracts.length === 0 ? (
            <p className="text-sm text-muted-foreground">No futures symbols enabled.</p>
          ) : (
            <ul className="flex flex-col gap-1.5 text-sm">
              {margins.contracts.map((c) => (
                <li key={c.contract} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-mono text-xs">{c.contract}</span>
                  {c.exchange === "MCX" ? (
                    <Badge variant="outline" className="text-[10px] font-medium">
                      MCX
                    </Badge>
                  ) : null}
                  {c.perLot !== null ? <span className="tabular-nums">{formatInr(c.perLot)} per lot</span> : null}
                  {c.perLot === null ? (
                    <Pill tone="warn">No figure from Angel yet</Pill>
                  ) : c.fresh ? (
                    <Pill tone="ok">Fresh · {ageText((c.ageS ?? 0) * 1_000)}</Pill>
                  ) : (
                    <Pill tone="warn">Old · {ageText((c.ageS ?? 0) * 1_000)}</Pill>
                  )}
                </li>
              ))}
              {margins.contracts.some((c) => !c.fresh) ? (
                <li className="text-xs text-muted-foreground">
                  Live futures trades are skipped while the figure is missing or old.
                  {margins.fallbackPct !== null ? ` Paper trades use an estimate of ${margins.fallbackPct}% of the contract value.` : ""}
                </li>
              ) : null}
            </ul>
          )}
        </section>
      </CardContent>
    </Card>
  );
}
