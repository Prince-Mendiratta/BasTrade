// The Promote-to-Live / Switch-to-Paper confirm modal — the dashboard's most
// sensitive control. Confirming "Promote to LIVE" routes the symbol's NEXT entry
// signal to the REAL broker account, so it demands an explicit confirmation.
//
// It CARRIES the cross-lane day-lockout note (preserved verbatim from the current
// vanilla dashboard, src/dashboard/app.js): any stop-loss lockout the symbol
// accrued earlier today applies across BOTH modes for the rest of today. That is
// a fail-safe property of the core (orderManager lockoutRepo) and the operator
// must not be surprised by it when flipping lanes.
//
// Presentational: it takes the target mode, a confirm callback, an optional error
// (e.g. the core's open-position 409 block, surfaced WITHOUT closing the modal),
// and the pending flag. The confirm uses a plain Button (not AlertDialogAction)
// so a core rejection keeps the modal open with the reason shown.

import { ShieldAlert, FlaskConical } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/** The exact cross-lane lockout sentence preserved from the current UX. */
export const CROSS_LANE_LOCKOUT_NOTE =
  "Any stop-loss lockouts for this symbol from earlier today continue to apply across both modes for the rest of today.";

export function ModeChangeModal({
  open,
  symbol,
  targetMode,
  pending,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  symbol: string;
  targetMode: "paper" | "live";
  pending: boolean;
  error: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const isLive = targetMode === "live";
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia
            className={cn(isLive ? "bg-loss/10 text-loss" : "bg-muted text-muted-foreground")}
          >
            {isLive ? <ShieldAlert /> : <FlaskConical />}
          </AlertDialogMedia>
          <AlertDialogTitle>{isLive ? "Promote to LIVE" : "Switch to PAPER"}</AlertDialogTitle>
          <AlertDialogDescription>
            {isLive ? (
              <>
                Switching <span className="font-medium text-foreground">{symbol}</span> to LIVE
                will route the next entry signal to your REAL broker account. Proceed?
              </>
            ) : (
              <>
                Switching <span className="font-medium text-foreground">{symbol}</span> back to
                PAPER. The next entry signal will be simulated only.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {/* The cross-lane lockout note — preserved verbatim, always shown. */}
        <p className="rounded-md border border-dashed bg-muted/40 p-3 text-xs text-muted-foreground">
          {CROSS_LANE_LOCKOUT_NOTE}
        </p>

        {error ? (
          <Alert variant="destructive">
            <ShieldAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          {/* Plain Button (not AlertDialogAction) so a core rejection keeps the
              modal open with the reason; the caller closes it on success. */}
          <Button
            variant={isLive ? "destructive" : "default"}
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? <Spinner data-icon="inline-start" /> : null}
            {isLive ? "Promote to Live" : "Switch to Paper"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
