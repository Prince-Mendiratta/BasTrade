// A section-level "the core didn't answer" state with a retry. Used instead of a
// full-screen error so one failed read doesn't blank the whole Latency screen.

import { CloudOff } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { coreErrorMessage } from "@/lib/latency";

export function CoreUnavailable({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <Alert>
      <CloudOff />
      <AlertTitle>No data from the core</AlertTitle>
      <AlertDescription>
        <p>{coreErrorMessage(error)}</p>
        {onRetry ? (
          <Button variant="outline" size="sm" className="mt-2" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
