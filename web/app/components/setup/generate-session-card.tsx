// Generate the SmartAPI session (Batch 5.4). Proxies POST /api/session: derives
// the TOTP server-side, logs into Angel, persists the tokens, warms the feeds.
// On success it shows when the session was generated; on failure it surfaces the
// EXACT Angel error message (the core returns it in the 502 body).

import { KeyRound, CircleCheck, OctagonX } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export interface GenerateSessionCardProps {
  pending: boolean;
  status: "idle" | "success" | "error";
  message: string | null;
  /** Whether a session is currently valid (from status.sessionValid). */
  sessionValid: boolean;
  onGenerate: () => void;
}

export function GenerateSessionCard({
  pending,
  status,
  message,
  sessionValid,
  onGenerate,
}: GenerateSessionCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
          SmartAPI session
        </CardTitle>
        <CardDescription>
          Log into Angel One for today. The TOTP is derived from the server&apos;s configured
          secret — no credentials are entered here.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-muted-foreground">Current session</span>
          <Badge
            variant="outline"
            className={
              sessionValid
                ? "border-profit/40 font-medium text-profit"
                : "border-loss/40 font-medium text-loss"
            }
          >
            {sessionValid ? "Valid" : "Not set"}
          </Badge>
        </div>

        {status === "success" && message ? (
          <Alert>
            <CircleCheck />
            <AlertTitle>Session generated</AlertTitle>
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        ) : null}

        {status === "error" && message ? (
          <Alert variant="destructive">
            <OctagonX />
            <AlertTitle>Session failed</AlertTitle>
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex justify-end">
          <Button onClick={onGenerate} disabled={pending}>
            {pending ? <Spinner data-icon="inline-start" /> : null}
            Generate session
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
