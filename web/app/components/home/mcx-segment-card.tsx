// MCX M8 — the evening segment card (Today page): open until / square-off / last entry, the day's notes,
// and today's MCX lockouts. Moved out of the old Home dashboard (Simple-UX).

import { Factory, Lock } from "lucide-react";
import type { CoreStatus } from "@/server/core-data";
import { lockoutLabel } from "@/lib/futures";
import { mcxDayNotes, mcxStatusLine } from "@/lib/mcx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** MCX M8 — the evening segment: open until / square-off / last entry, the day's notes, MCX lockouts. */
export function McxSegmentCard({ status }: { status: CoreStatus }) {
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
